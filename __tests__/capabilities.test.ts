/** @jest-environment node */
import {
  CAPABILITIES,
  assertCapabilityForRole,
  getCapability,
  isCapabilityId,
  type CapabilityId,
} from '../lib/authorization';

const ids = Object.keys(CAPABILITIES) as CapabilityId[];

describe('enterprise capability matrix', () => {
  test('every declared capability has an access level and a purpose', () => {
    expect(ids.length).toBeGreaterThan(20);
    for (const id of ids) {
      const capability = CAPABILITIES[id];
      expect(capability.access).toMatch(/^(public|tenant|service|admin)$/);
      expect(capability.description.length).toBeGreaterThan(10);
      if (capability.access === 'service' || capability.access === 'admin') {
        expect(capability.permission).toBe('admin:operate');
      }
    }
  });

  test('unknown capabilities fail closed', () => {
    expect(isCapabilityId('tenant.orders.drop')).toBe(false);
    expect(getCapability('tenant.orders.drop')).toBeUndefined();
    expect(assertCapabilityForRole('admin', 'tenant.orders.drop')).toEqual({
      allowed: false,
      reason: 'Unknown capability',
    });
  });

  test('public capabilities are reachable without a role', () => {
    expect(assertCapabilityForRole(undefined, 'public.trackOrder').allowed).toBe(true);
    expect(assertCapabilityForRole(undefined, 'public.gmailWebhook').allowed).toBe(true);
    expect(assertCapabilityForRole(undefined, 'public.shopifyWebhook').allowed).toBe(true);
  });

  test('viewer cannot reach any workspace capability', () => {
    for (const id of ids.filter((candidate) => CAPABILITIES[candidate].access === 'tenant')) {
      expect(assertCapabilityForRole('viewer', id).allowed).toBe(false);
    }
  });

  test('service and admin capabilities require the administrator role', () => {
    for (const id of ids.filter((candidate) => ['service', 'admin'].includes(CAPABILITIES[candidate].access))) {
      expect(assertCapabilityForRole('operator', id).allowed).toBe(false);
      expect(assertCapabilityForRole('finance', id).allowed).toBe(false);
      expect(assertCapabilityForRole('admin', id).allowed).toBe(true);
    }
  });

  test('permissions are enforced independently of the workspace check', () => {
    expect(assertCapabilityForRole('operator', 'tenant.orders.write').allowed).toBe(true);
    expect(assertCapabilityForRole('operator', 'tenant.inventory.write').allowed).toBe(false);
    expect(assertCapabilityForRole('warehouse', 'tenant.inventory.write').allowed).toBe(true);
    expect(assertCapabilityForRole('warehouse', 'tenant.pricing.write').allowed).toBe(false);
    expect(assertCapabilityForRole('finance', 'tenant.pricing.write').allowed).toBe(true);
    expect(assertCapabilityForRole('commercial', 'tenant.promotions.approve').allowed).toBe(false);
    expect(assertCapabilityForRole('finance', 'tenant.promotions.approve').allowed).toBe(true);
  });

  test('org-prefixed Clerk roles normalize before evaluation', () => {
    expect(assertCapabilityForRole('org:warehouse', 'tenant.inventory.write').allowed).toBe(true);
    expect(assertCapabilityForRole('  Org:Viewer ', 'tenant.orders.write').allowed).toBe(false);
  });
});
