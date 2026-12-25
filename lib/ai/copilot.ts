import { embedText, cosineSimilarity } from './embeddings';
import { hybridRetrieve, type RetrievedDoc } from './retriever';
import { canUseTool, memoryKinds, redactSensitiveText, deterministicAnswer, evidenceEnvelope, validateGeneratedAnswer, toolPolicySnapshot, PROMPT_VERSION } from './governance';
import { emitAiTrace } from './trace';
import { getModelInfo } from './generator';
import { routeLexicalIntent, type CopilotIntent } from './intent';
import { withDeadline } from './runtime';
import { recordOperation } from '@/lib/observability/telemetry';
import { composeGroundedAnswer } from './xai';
import {
  toolOrdersOverview,
  toolRevenueSeries,
  toolTopProducts,
  toolLowStock,
  toolCustomerProfile,
  toolInventoryValue,
  toolDealerNetwork,
  toolSchemeEligibility,
  toolCouponLookup,
  toolSchemeAnalytics,
  toolReferenceCatalog,
  type ToolResult,
  type ToolContext,
} from './tools';

/**
 * Phrase-matched tools answer first. Embeddings run only when no phrase matches.
 * Numbers stay on tool facts. xAI may rephrase those facts when XAI_API_KEY is set.
 */

type Intent = CopilotIntent;

const INTENT_EXEMPLARS: Record<Exclude<Intent, 'general'>, string[]> = {
  orders_overview: [
    'how many orders today', 'order status summary', 'pending fulfilled canceled orders',
    'recent order volume', 'show me order counts', 'how are orders looking this week',
  ],
  revenue_trend: [
    'sales trend', 'revenue this month', 'week over week sales change', 'units sold last 30 days',
    'is demand growing', 'sales going up or down', 'daily sales numbers',
  ],
  top_products: [
    'best selling products', 'top products by units', 'which products sell most',
    'fastest moving skus', 'product performance ranking', 'what is trending',
  ],
  low_stock: [
    'low stock items', 'products below alert level', 'what needs restocking',
    'inventory running out', 'stock alerts', 'reorder recommendations',
  ],
  customer_lookup: [
    'find customer', 'customer order history for',
    'lookup account by email', 'orders placed by',
  ],
  inventory_value: [
    'total inventory value', 'how much stock worth', 'warehouse value',
    'total units in stock', 'sku count', 'capital tied in inventory',
  ],
  dealer_network: [
    'dealer network performance and account health', 'which dealers are high risk or over credit limit',
    'territory sales performance', 'credit exposure and overdue accounts',
    'dealer returns and service levels', 'which country territory is strongest',
  ],
  scheme_lookup: [
    'eligible for loyalty discount', 'qualify for free setup', 'at-risk winback coupon',
    'my promotion code', 'scheme redemption rate', 'regular cadence customers',
    'slipping customers', 'dormant tenured', 'holdout lift', 'promotion ROI',
    'coupon by code', 'which promotion am I eligible for',
  ],
  attention: [
    'what needs attention today', 'morning brief', 'exception queue', 'what should we do today',
  ],
  reference_catalog: [
    'open food facts catalog', 'public product master', 'barcode lookup', 'mandi price', 'shelf price',
  ],
};

interface RouterCache {
  exemplarVectors: Map<Intent, number[][]> | null;
}

declare global {
  var __flowpilotRouter: RouterCache | undefined;
}
const routerCache: RouterCache = global.__flowpilotRouter ?? (global.__flowpilotRouter = { exemplarVectors: null });

const THRESHOLDS: Record<Intent, number> = {
  orders_overview: 0.42,
  revenue_trend: 0.42,
  top_products: 0.42,
  low_stock: 0.42,
  customer_lookup: 0.42,
  inventory_value: 0.42,
  dealer_network: 0.45,
  scheme_lookup: 0.55,
  attention: 0.45,
  reference_catalog: 0.45,
  general: 0.42,
};

async function routeIntent(queryEmbedding: number[]): Promise<Intent> {
  if (!routerCache.exemplarVectors) {
    const map = new Map<Intent, number[][]>();
    for (const [intent, examples] of Object.entries(INTENT_EXEMPLARS)) {
      const vectors = await Promise.all(examples.map(embedText));
      map.set(intent as Intent, vectors);
    }
    routerCache.exemplarVectors = map;
  }

  let best: Intent = 'general';
  let bestScore = THRESHOLDS.general;
  for (const [intent, vectors] of routerCache.exemplarVectors) {
    const threshold = THRESHOLDS[intent as Intent] ?? 0.42;
    const max = Math.max(...vectors.map((v) => cosineSimilarity(queryEmbedding, v)));
    if (max > threshold && max > bestScore) {
      bestScore = max;
      best = intent;
    }
  }
  return best;
}

const TOOL_BY_INTENT: Partial<Record<Intent, (context: ToolContext) => Promise<ToolResult>>> = {
  orders_overview: (context) => toolOrdersOverview(context, 30),
  revenue_trend: (context) => toolRevenueSeries(context, 30),
  top_products: (context) => toolTopProducts(context, 30),
  low_stock: (context) => toolLowStock(context),
  inventory_value: (context) => toolInventoryValue(context),
  dealer_network: (context) => toolDealerNetwork(context),
  scheme_lookup: (context) => toolSchemeAnalytics(context),
  reference_catalog: (context) => toolReferenceCatalog(context),
};

export interface CopilotContext {
  sources: RetrievedDoc[];
  facts: ToolResult[];
  intent: Intent;
  promptVersion?: string;
  generationMode?: 'deterministic-facts' | 'grounded-xai' | 'guarded-model' | 'no-evidence';
  validation?: { rejected: boolean; reasons: string[]; citations: string[] };
  routeTier?: 'lexical' | 'embedding' | 'fallback';
}

export async function buildContext(query: string, toolContext: ToolContext): Promise<CopilotContext> {
  if (!toolContext.orgId) throw new Error('Workspace is required for AI tools');
  const lexical = routeLexicalIntent(query);
  let intent: Intent = lexical ?? 'general';
  let routeTier: CopilotContext['routeTier'] = lexical ? 'lexical' : 'fallback';
  let sources: RetrievedDoc[] = [];
  if (!lexical) {
    try {
      const queryVec = await withDeadline(embedText(redactSensitiveText(query)), toolContext.signal, 4_000);
      intent = await routeIntent(queryVec);
      routeTier = 'embedding';
      if (intent !== 'scheme_lookup') {
        sources = await withDeadline(hybridRetrieve(redactSensitiveText(query), {
          limit: 6, orgId: toolContext.orgId, kinds: memoryKinds(toolContext.role),
        }), toolContext.signal, 8_000);
      }
    } catch {
      intent = 'general';
      routeTier = 'fallback';
      sources = [];
    }
  }
  const run = async (tool: string, apply: () => Promise<ToolResult>): Promise<ToolResult> => {
    if (!canUseTool(toolContext.role, tool)) return {
      tool, status: 'denied', summary: 'Your role does not permit this data tool.', facts: {},
    };
    try {
      const result = await withDeadline(apply(), toolContext.signal, 8000);
      return { ...result, status: result.status ?? 'available', generatedAt: new Date().toISOString() };
    } catch {
      return { tool, status: 'unavailable', summary: 'Requested data could not be verified because the tool is unavailable.', facts: {} };
    }
  };
  const primaryTool = intent === 'scheme_lookup' ? 'scheme_analytics' : intent === 'revenue_trend' ? 'revenue_series' : intent;
  const toolResult = primaryTool && TOOL_BY_INTENT[intent]
    ? await run(primaryTool, () => TOOL_BY_INTENT[intent]!(toolContext))
    : null;

  const facts: ToolResult[] = [];
  if (intent === 'attention') {
    const [orders, stock, revenue] = await Promise.all([
      run('orders_overview', () => toolOrdersOverview(toolContext, 7)),
      run('low_stock', () => toolLowStock(toolContext)),
      run('revenue_series', () => toolRevenueSeries(toolContext, 7)),
    ]);
    facts.push(orders, stock, revenue);
  } else if (intent === 'scheme_lookup') {
    const codeMatch = query.match(/\b([A-Z0-9]{3,}-[A-Z0-9]{4,})\b/i);
    if (codeMatch) {
      facts.push(await run('coupon_lookup', () => toolCouponLookup(toolContext, codeMatch[1].trim())));
    }
    const emailMatch = query.match(/[\w.+-]+@[\w-]+\.[\w.]+/);
    if (emailMatch) {
      facts.push(await run('scheme_eligibility', () => toolSchemeEligibility(toolContext, emailMatch[0].trim())));
    } else if (/\b(eligible|loyal|promotion|coupon|winback|holdout)\b/i.test(query) && !codeMatch) {
      // try to extract trailing name-ish term
      const m = query.match(/(?:for|of|by)\s+([A-Z][\w\s]{2,30})/i);
      if (m) facts.push(await run('scheme_eligibility', () => toolSchemeEligibility(toolContext, m[1].trim())));
    }
  } else {
    if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(query) || /\b(customer|dealer|account)\b/i.test(query)) {
      const m = query.match(/([\w.+-]+@[\w-]+\.[\w.]+)/) ?? query.match(/(?:about|for|of|by)\s+([A-Z][\w\s]{2,30})/i);
      if (m) {
        facts.push(await run('customer_profile', () => toolCustomerProfile(toolContext, m[1].trim())));
      } else if (intent === 'customer_lookup') {
        facts.push(await run('customer_profile', () => toolCustomerProfile(toolContext, query.replace(/[^\w\s]/g, '').split(/\s+/).slice(-3).join(' ') || 'a')));
      }
    }
  }
  if (toolResult) facts.push(toolResult);

  return { sources, facts: facts.filter(Boolean), intent, promptVersion: PROMPT_VERSION, routeTier };
}

export async function* streamCopilotResponse(
  query: string,
  _history: { role: 'user' | 'assistant'; content: string }[],
  toolContext: ToolContext
): AsyncGenerator<{ type: 'meta'; payload: CopilotContext } | { type: 'token'; payload: string }> {
  const startedAt = Date.now();
  const ctx = await buildContext(query, toolContext);
  let text: string;
  if (ctx.facts.length) {
    const raw = await composeGroundedAnswer(
      evidenceEnvelope(ctx),
      redactSensitiveText(query),
      toolContext.signal,
    ).catch(() => null);
    if (raw) {
      const checked = validateGeneratedAnswer(raw, ctx);
      ctx.validation = { rejected: checked.rejected, reasons: checked.reasons, citations: checked.citations };
      ctx.generationMode = checked.rejected ? 'deterministic-facts' : 'grounded-xai';
      text = checked.text;
    } else {
      ctx.generationMode = 'deterministic-facts';
      text = deterministicAnswer(ctx);
    }
  } else {
    ctx.generationMode = 'no-evidence';
    text = deterministicAnswer(ctx);
  }
  await emitAiTrace({
    orgId: toolContext.orgId,
    intent: ctx.intent,
    routeTier: ctx.routeTier,
    toolIds: ctx.facts.map((fact) => fact.tool),
    toolPolicy: toolPolicySnapshot(toolContext.role, ctx.facts.map((fact) => fact.tool)),
    sourceIds: ctx.sources.map((source) => String(source._id)),
    generationMode: ctx.generationMode,
    validationRejected: ctx.validation?.rejected,
    validationReasons: ctx.validation?.reasons,
    promptVersion: ctx.promptVersion,
    modelRevision: getModelInfo().revision,
    totalMs: Date.now() - startedAt,
    fallback: ctx.generationMode === 'deterministic-facts' && ctx.facts.length ? 'deterministic_facts' : undefined,
    failureClass: ctx.validation?.rejected ? (ctx.validation.reasons[0] ?? 'validation_rejected') : undefined,
  }).catch(() => undefined);
  recordOperation('ai.copilot', Date.now() - startedAt, ctx.validation?.rejected ? 'error' : 'ok');
  yield { type: 'meta', payload: ctx };
  for (let index = 0; index < text.length; index += 80) yield { type: 'token', payload: text.slice(index, index + 80) };
}

export async function getCopilotResponse(
  query: string,
  history: { role: 'user' | 'assistant'; content: string }[],
  toolContext: ToolContext
): Promise<{ response: string; context: CopilotContext }> {
  let response = '';
  let context: CopilotContext | null = null;

  for await (const event of streamCopilotResponse(query, history, toolContext)) {
    if (event.type === 'token') response += event.payload;
    else context = event.payload;
  }

  return { response: response.trim(), context: context! };
}
