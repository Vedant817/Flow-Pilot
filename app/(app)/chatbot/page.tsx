'use client';

import { FormEvent, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ArrowUp,
  Bot,
  BrainCircuit,
  Database,
  LoaderCircle,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';

interface Source {
  kind: string;
  title: string;
  snippet: string;
  score: number;
}

interface Fact {
  tool: string;
  summary: string;
}

interface CatalogState {
  canSync: boolean;
  products: Array<{ name?: string; barcode?: string; brand?: string }>;
  rate: { rate?: number; rateDate?: string } | null;
  attributions: { openFoodFacts: string; frankfurter: string };
  note: string;
}

interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  sources?: Source[];
  facts?: Fact[];
  intent?: string;
  generationMode?: string;
}

const PICTURE_FOR_INTENT: Record<string, string> = {
  attention: '/show-me?question=orders_by_status&picture=pie&days=7',
  top_products: '/show-me?question=top_products&picture=bars&days=30',
  low_stock: '/show-me?question=running_low&picture=bars&number=both&days=30',
  revenue_trend: '/show-me?question=orders_each_day&picture=line&number=booked&days=30',
  orders_overview: '/show-me?question=orders_by_status&picture=pie&days=30',
};

const QUICK_ASKS = [
  'What needs attention today?',
  'Which products are trending?',
  'What needs restocking?',
  'Is demand growing or shrinking?',
  'Explain our deadstock risk',
];

function parseSseBlock(block: string): { event: string; data: unknown } | null {
  const event = block.match(/^event:\s*(.+)$/m)?.[1];
  const raw = block.match(/^data:\s*(.+)$/m)?.[1];
  if (!event || !raw) return null;
  try {
    return { event, data: JSON.parse(raw) };
  } catch {
    return null;
  }
}

export default function CopilotPage() {
  const searchParams = useSearchParams();
  const [messages, setMessages] = useState<Message[]>([]);
  const [query, setQuery] = useState('');
  const [conversationId, setConversationId] = useState<string>();
  const [streaming, setStreaming] = useState(false);
  const [booting, setBooting] = useState(false);
  const [catalog, setCatalog] = useState<CatalogState | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const endRef = useRef<HTMLDivElement>(null);
  const initialQueryRef = useRef<string | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streaming]);

  async function loadCatalog() {
    const response = await fetch('/api/reference/catalog');
    if (!response.ok) return;
    setCatalog(await response.json() as CatalogState);
  }

  useEffect(() => {
    void loadCatalog();
  }, []);

  async function syncCatalog() {
    setSyncing(true);
    setCatalogError('');
    try {
      const response = await fetch('/api/reference/catalog', { method: 'POST' });
      const body = await response.json() as { error?: string };
      if (!response.ok) throw new Error(body.error || 'Reference sync failed');
      await loadCatalog();
    } catch (error) {
      setCatalogError(error instanceof Error ? error.message : 'Reference sync failed');
    } finally {
      setSyncing(false);
    }
  }

  async function ask(text: string) {
    const clean = text.trim();
    if (!clean || streaming) return;

    const userMessage: Message = {
      id: crypto.randomUUID(),
      role: 'user',
      content: clean,
    };
    const assistantId = crypto.randomUUID();

    setMessages((current) => [
      ...current,
      userMessage,
      { id: assistantId, role: 'assistant', content: '' },
    ]);
    setQuery('');
    setStreaming(true);
    setBooting(true);

    try {
      const response = await fetch('/api/chatbot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: clean, conversationId }),
      });

      if (!response.ok || !response.body) {
        throw new Error('Copilot request failed');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() ?? '';

        for (const block of blocks) {
          const parsed = parseSseBlock(block);
          if (!parsed) continue;

          if (parsed.event === 'sources') {
            setBooting(false);
            const data = parsed.data as {
              sources: Source[];
              intent: string;
              facts?: Fact[];
              generationMode?: string;
            };
            setMessages((current) =>
              current.map((message) =>
                message.id === assistantId
                  ? {
                      ...message,
                      sources: data.sources,
                      facts: data.facts,
                      intent: data.intent,
                      generationMode: data.generationMode,
                    }
                  : message
              )
            );
          }

          if (parsed.event === 'token') {
            setBooting(false);
            const token = String(parsed.data);
            setMessages((current) =>
              current.map((message) =>
                message.id === assistantId
                  ? { ...message, content: message.content + token }
                  : message
              )
            );
          }

          if (parsed.event === 'done') {
            setConversationId((parsed.data as { conversationId: string }).conversationId);
          }

          if (parsed.event === 'error') {
            throw new Error((parsed.data as { message: string }).message);
          }
        }

        if (done) break;
      }
    } catch (error) {
      setMessages((current) =>
        current.map((message) =>
          message.id === assistantId
            ? {
                ...message,
                content:
                  error instanceof Error
                    ? error.message
                    : 'Copilot could not complete this request.',
              }
            : message
        )
      );
    } finally {
      setBooting(false);
      setStreaming(false);
    }
  }

  useEffect(() => {
    const initial = searchParams.get('q');
    if (initial && initialQueryRef.current !== initial) {
      initialQueryRef.current = initial;
      void ask(initial);
    }
    // The URL-triggered question should run only when q changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  function submit(event: FormEvent) {
    event.preventDefault();
    void ask(query);
  }

  async function deleteConversation() {
    if (!conversationId) return;
    if (!window.confirm('Delete this conversation permanently? This cannot be undone.')) return;
    try {
      const response = await fetch(`/api/chatbot?conversationId=${encodeURIComponent(conversationId)}`, { method: 'DELETE' });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error((body as { error?: string }).error || 'Conversation could not be deleted.');
      }
      setConversationId(undefined);
      setMessages([]);
    } catch (failure) {
      window.alert(failure instanceof Error ? failure.message : 'Conversation could not be deleted.');
    }
  }

  return (
    <div className="flex min-h-full flex-col bg-background">
      <div className="border-b border-border px-6 py-4">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <BrainCircuit size={18} className="text-primary" />
              <h2 className="text-sm font-semibold">Operations Copilot</h2>
              <span className="rounded-full border border-emerald-500/20 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                FACTS
              </span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Workspace orders, stock, and schemes. xAI only rephrases those facts when a key is configured.
            </p>
          </div>
          <div className="hidden items-center gap-4 text-[11px] text-muted-foreground md:flex">
            <span className="flex items-center gap-1.5"><ShieldCheck size={13} /> Numbers stay on cited facts</span>
            <span className="flex items-center gap-1.5"><Database size={13} /> Workspace tools</span>
            {conversationId && (
              <button type="button" onClick={() => void deleteConversation()} className="text-rose-300 hover:underline">
                Delete conversation
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col px-4 py-6 sm:px-6">
        {messages.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center py-16 text-center">
            <div className="mb-5 flex h-14 w-14 items-center justify-center rounded-xl border border-primary/20 bg-primary/10 text-primary">
              <Sparkles size={24} />
            </div>
            <h1 className="text-xl font-semibold tracking-tight">What is blocked, short, or quiet?</h1>
            <p className="mt-2 max-w-lg text-sm leading-6 text-muted-foreground">
              Morning brief for a packaged-foods order desk. Answers cite workspace orders,
              stock, and booked value. Booked value is not cash.
            </p>
            <div className="mt-7 grid w-full max-w-2xl gap-2 sm:grid-cols-2">
              {QUICK_ASKS.map((prompt) => (
                <button
                  key={prompt}
                  onClick={() => void ask(prompt)}
                  className="rounded-lg border border-border bg-card px-4 py-3 text-left text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex-1 space-y-6 pb-6">
            {messages.map((message) => (
              <div
                key={message.id}
                className={`flex gap-3 ${message.role === 'user' ? 'justify-end' : 'justify-start'}`}
              >
                {message.role === 'assistant' && (
                  <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-primary/20 bg-primary/10 text-primary">
                    <Bot size={14} />
                  </div>
                )}
                <div className={`max-w-[82%] ${message.role === 'user' ? 'rounded-lg bg-primary px-4 py-3 text-primary-foreground' : ''}`}>
                  {message.role === 'assistant' && message.intent && (
                    <p className="mb-2 text-[10px] font-medium uppercase tracking-[0.1em] text-muted-foreground">
                      {message.intent.replaceAll('_', ' ')}
                      {message.generationMode ? ` · ${message.generationMode.replaceAll('-', ' ')}` : ''}
                    </p>
                  )}
                  <div className={`prose prose-sm max-w-none leading-6 ${message.role === 'user' ? 'prose-invert text-sm' : 'prose-invert text-sm text-foreground'} ${streaming && message.id === messages.at(-1)?.id ? 'fp-caret' : ''}`}>
                    {booting && message.id === messages.at(-1)?.id ? (
                      <span className="flex items-center gap-2 text-muted-foreground">
                        <LoaderCircle size={14} className="animate-spin" /> Checking workspace data…
                      </span>
                    ) : (
                      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
                        img: () => null,
                        a: ({ children }) => <span>{children}</span>,
                      }}>{message.content}</ReactMarkdown>
                    )}
                  </div>
                  {message.facts && message.facts.length > 0 && (
                    <div className="mt-3 space-y-1">
                      {message.facts.slice(0, 4).map((fact, index) => (
                        <p key={`${fact.tool}-${index}`} className="text-[11px] leading-5 text-muted-foreground">
                          F{index + 1} · {fact.summary}
                        </p>
                      ))}
                    </div>
                  )}
                  {message.role === 'assistant' && message.intent && PICTURE_FOR_INTENT[message.intent] && (
                    <a href={PICTURE_FOR_INTENT[message.intent]} className="mt-2 inline-block text-[11px] text-primary underline">
                      See this as a picture
                    </a>
                  )}
                  {message.sources && message.sources.length > 0 && (
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {message.sources.slice(0, 5).map((source, index) => (
                        <span
                          key={`${source.title}-${index}`}
                          title={source.snippet}
                          className="rounded border border-border bg-card px-2 py-1 text-[10px] text-muted-foreground"
                        >
                          S{index + 1} · {source.title}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ))}
            <div ref={endRef} />
          </div>
        )}

        {catalog && (
          <div className="mb-3 rounded-lg border border-border bg-card px-3 py-2 text-[11px] text-muted-foreground">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p>
                Public reference: {catalog.products.length} product names
                {catalog.rate?.rate ? `, USD/INR ${catalog.rate.rate} on ${catalog.rate.rateDate}` : ''}. {catalog.note}
              </p>
              {catalog.canSync && (
                <button
                  type="button"
                  onClick={() => void syncCatalog()}
                  disabled={syncing}
                  className="rounded-md border border-border px-2 py-1 text-[11px] text-foreground disabled:opacity-40"
                >
                  {syncing ? 'Syncing…' : 'Sync public reference'}
                </button>
              )}
            </div>
            <p className="mt-1">{catalog.attributions.openFoodFacts} {catalog.attributions.frankfurter}</p>
            {catalogError && <p className="mt-1 text-red-600">{catalogError}</p>}
          </div>
        )}

        <form onSubmit={submit} className="sticky bottom-0 border-t border-border bg-background/90 pb-4 pt-4 backdrop-blur-md">
          <div className="rounded-xl border border-border bg-card p-2 shadow-xl shadow-black/20 focus-within:border-primary/50">
            <textarea
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  void ask(query);
                }
              }}
              rows={2}
              placeholder="Ask about orders, inventory, customers, risk or DMS strategy…"
              className="w-full resize-none bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground"
            />
            <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
                <span>Cited workspace facts</span>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="submit"
                  disabled={!query.trim() || streaming}
                  className="flex h-8 w-8 items-center justify-center rounded-md bg-primary text-primary-foreground disabled:opacity-40"
                  aria-label="Send message"
                >
                  {streaming ? <LoaderCircle size={14} className="animate-spin" /> : <ArrowUp size={15} />}
                </button>
              </div>
            </div>
          </div>
          <p className="mt-2 text-center text-[10px] text-muted-foreground">
            Cited facts are the answer when phrasing is unavailable. Verify replenishment before you buy.
          </p>
        </form>
      </div>
    </div>
  );
}
