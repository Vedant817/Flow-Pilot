import { auth } from '@clerk/nextjs/server';
import { NextRequest } from 'next/server';
import { timingSafeEqual } from 'crypto';
import {
  getCapability,
  hasPermission,
  normalizeRole,
  type AppRole,
  type Permission,
} from './authorization';
import { withSpan } from './observability/telemetry';

export interface AuthContext {
  userId: string | null;
  email?: string;
  role: AppRole;
  orgId?: string;
}

export class AuthorizationError extends Error {
  constructor(message: string, public readonly status: 401 | 403) {
    super(message);
    this.name = 'AuthorizationError';
  }
}

export async function getAuthContext(): Promise<AuthContext> {
  try {
    const authState = await auth();
    const userId = authState.userId ?? null;
    // Clerk sessionClaims structure varies by version
    const claims = (authState.sessionClaims ?? {}) as Record<string, unknown>;
    const emailClaim = claims.email ?? claims.email_address;
    const email = typeof emailClaim === 'string' ? emailClaim : undefined;
    // publicMetadata.role or orgRole
    const publicMetaClaim = claims.publicMetadata ?? claims.public_metadata;
    const publicMeta = typeof publicMetaClaim === 'object' && publicMetaClaim !== null
      ? publicMetaClaim as Record<string, unknown>
      : {};
    const roleClaim = publicMeta.role ?? claims.orgRole ?? claims.org_role ?? authState.orgRole;
    const role = normalizeRole(typeof roleClaim === 'string' ? roleClaim : undefined);
    // Interactive access requires Clerk's verified active organization.
    // DEFAULT_ORG_ID is reserved for authenticated maintenance service access.
    const orgId = authState.orgId ?? undefined;
    return { userId, email, role, orgId };
  } catch {
    return { userId: null, role: 'viewer' };
  }
}

export class HttpError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function requireAuth(): Promise<AuthContext> {
  return requireWorkspace();
}

export async function requireRole(_req: NextRequest, roles: string[]): Promise<AuthContext & { orgId: string; userId: string }> {
  const ctx = await requireWorkspace();
  const normalizedRoles = roles.map((role) => normalizeRole(role));
  if (normalizedRoles.length > 0 && !normalizedRoles.includes(ctx.role)) {
    throw new AuthorizationError('Forbidden', 403);
  }
  return ctx;
}

export async function requireWorkspace(): Promise<AuthContext & { orgId: string; userId: string }> {
  const ctx = await getAuthContext();
  if (!ctx.userId) {
    throw new AuthorizationError('Unauthorized', 401);
  }
  if (!ctx.orgId) {
    throw new AuthorizationError('No workspace is assigned to this session', 403);
  }
  return { ...ctx, orgId: ctx.orgId, userId: ctx.userId };
}

export async function requirePermission(
  permission: Permission
): Promise<AuthContext & { orgId: string; userId: string }> {
  const ctx = await requireWorkspace();
  if (!hasPermission(ctx.role, permission)) {
    throw new AuthorizationError(`Missing permission: ${permission}`, 403);
  }
  return ctx;
}

export async function requireMaintenanceAccess(
  req: NextRequest
): Promise<AuthContext & { orgId: string; userId: string }> {
  if (isAdminSecretValid(req)) {
    const orgId = process.env.DEFAULT_ORG_ID?.trim();
    if (!orgId) {
      throw new AuthorizationError('DEFAULT_ORG_ID is required for service access', 403);
    }
    return {
      userId: 'service:maintenance',
      email: 'maintenance@system',
      role: 'admin',
      orgId,
    };
  }
  return requirePermission('admin:operate');
}

export function isAdminSecretValid(req: NextRequest): boolean {
  const secret = process.env.ADMIN_SECRET;
  if (!secret) return false;
  const provided = req.headers.get('x-admin-secret') || '';
  const expectedBytes = Buffer.from(secret);
  const providedBytes = Buffer.from(provided);
  if (providedBytes.length !== expectedBytes.length) return false;
  return timingSafeEqual(providedBytes, expectedBytes);
}

/**
 * Single enforcement point for a declared capability. Denials happen before
 * callers connect to the database or reach an external service.
 */
export async function requireCapability(
  capabilityId: string,
  req?: NextRequest
): Promise<AuthContext & { orgId: string; userId: string }> {
  const capability = getCapability(capabilityId);
  if (!capability) {
    throw new AuthorizationError('Unknown capability', 403);
  }

  return withSpan('auth.requireCapability', { capability: capabilityId }, async () => {
  switch (capability.access) {
    case 'public': {
      const ctx = await getAuthContext();
      return { ...ctx, orgId: ctx.orgId ?? '', userId: ctx.userId ?? 'anonymous' };
    }
    case 'service': {
      if (!req) {
        throw new AuthorizationError('Service capability requires a request context', 403);
      }
      return requireMaintenanceAccess(req);
    }
    case 'admin': {
      const ctx = await requirePermission(capability.permission ?? 'admin:operate');
      if (ctx.role !== 'admin') {
        throw new AuthorizationError('Administrator role required', 403);
      }
      return ctx;
    }
    case 'tenant': {
      const ctx = await requireWorkspace();
      if (capability.permission && !hasPermission(ctx.role, capability.permission)) {
        throw new AuthorizationError(`Missing permission: ${capability.permission}`, 403);
      }
      return ctx;
    }
  }
  });
}

export function deriveEmail(authEmail: string | undefined, bodyEmail: string | undefined): string {
  // Prefer Clerk session email when present (prevents spoof)
  if (authEmail && authEmail.includes('@')) return authEmail.toLowerCase().trim();
  if (bodyEmail && bodyEmail.includes('@')) return bodyEmail.toLowerCase().trim();
  return (bodyEmail || authEmail || '').toLowerCase().trim();
}

export function normalizeEmail(email: string): string {
  return email.toLowerCase().trim();
}

export function normalizeNameKey(name: string): string {
  return name.toLowerCase().trim().replace(/\s+/g, ' ');
}
