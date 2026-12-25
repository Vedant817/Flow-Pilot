/** @jest-environment node */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

/**
 * Authorization audit gate (P0 #5): every API route must enforce an auth
 * guard in-handler. The only public surfaces are signature-verified webhooks
 * and opaque-token public tracking — everything else must call a capability,
 * workspace, permission, maintenance or session guard before touching data.
 */
const GUARD = /requireCapability|requireWorkspace|requirePermission|requireMaintenanceAccess|getAuthContext|isAdminSecretValid|verifyShopifyWebhookHmac|verifyStripeSignature|isAuthorizedWebhook|signatureValid/;

/** Public by design: opaque tracking token (hashed, rate-limited) in-handler. */
const PUBLIC_ALLOWLIST = new Set(['app/api/track-order/[token]/route.ts']);

function routeFiles(dir: string, root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...routeFiles(full, root));
    else if (entry === 'route.ts') out.push(relative(root, full).replace(/\\/g, '/'));
  }
  return out;
}

describe('route authorization audit', () => {
  const root = process.cwd();
  const files = routeFiles(join(root, 'app/api'), root).sort();

  test('discovers the full route surface', () => {
    expect(files.length).toBeGreaterThan(50);
  });

  test('every route enforces a guard or is explicitly public', () => {
    const unguarded = files.filter((file) => {
      if (PUBLIC_ALLOWLIST.has(file)) return false;
      const source = readFileSync(join(root, file), 'utf8');
      return !GUARD.test(source);
    });
    expect(unguarded).toEqual([]);
  });

  test('public tracking stays token-hashed and rate-limited in-handler', () => {
    const source = readFileSync(join(root, 'app/api/track-order/[token]/route.ts'), 'utf8');
    expect(source).toContain('hashTrackingToken');
    expect(source).toContain('rateLimitAsync');
  });

  test('demo network routes require the network capability', () => {
    for (const file of ['app/api/network/dealers/route.ts', 'app/api/network/overview/route.ts']) {
      const source = readFileSync(join(root, file), 'utf8');
      expect(source).toContain("requireCapability('tenant.network.read')");
    }
  });

  test('high-risk mutations use capability enforcement', () => {
    const expectations: Array<[string, string]> = [
      ['app/api/orders/route.ts', 'tenant.orders.write'],
      ['app/api/inventory/route.ts', 'tenant.inventory.write'],
      ['app/api/inventory/update-price/route.ts', 'tenant.pricing.write'],
      ['app/api/analytics-overview/route.ts', 'tenant.analytics.read'],
      ['app/api/chatbot/route.ts', 'tenant.copilot.use'],
      ['app/api/coupons/validate/route.ts', 'tenant.coupons.read'],
    ];
    for (const [file, capability] of expectations) {
      const source = readFileSync(join(root, file), 'utf8');
      expect(source).toContain(`requireCapability('${capability}')`);
    }
  });
});
