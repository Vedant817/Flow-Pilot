/** @jest-environment node */

jest.mock('@clerk/nextjs/server', () => ({
  clerkMiddleware: (handler: unknown) => handler,
  createRouteMatcher: (patterns: string[]) => (request: { nextUrl: { pathname: string } }) =>
    patterns.some(pattern => new RegExp(`^${pattern}$`).test(request.nextUrl.pathname)),
}));

import proxy from '../proxy';

type Auth = (() => Promise<{ userId: string | null }>) & { protect: jest.Mock };
const handler = proxy as unknown as (
  auth: Auth, request: { nextUrl: { pathname: string } }
) => Promise<Response | undefined>;

test.each(['/api/admin/outbox/process', '/api/admin/backfill', '/api/admin/schemes/expire'])(
  '%s can reach its handler-level maintenance authentication without a browser session',
  async pathname => {
    const auth = Object.assign(jest.fn(async () => ({ userId: null })), { protect: jest.fn() });
    // The proxy now returns an explicit NextResponse.next() passthrough
    // (carrying correlation headers) instead of undefined.
    const response = await handler(auth, { nextUrl: { pathname } });
    expect(response).toBeDefined();
    expect(response?.status).toBe(200);
    expect(auth).not.toHaveBeenCalled();
    expect(auth.protect).not.toHaveBeenCalled();
  }
);

test('Shopify webhooks reach the handler without a browser session', async () => {
  const auth = Object.assign(jest.fn(async () => ({ userId: null })), { protect: jest.fn() });
  const response = await handler(auth, { nextUrl: { pathname: '/api/webhooks/shopify' } });
  expect(response).toBeDefined();
  expect(response?.status).toBe(200);
  expect(auth).not.toHaveBeenCalled();
  expect(auth.protect).not.toHaveBeenCalled();
});

test.each(['/api/orders', '/api/email-drafts', '/api/admin/schemes/issue/job-1'])(
  '%s still requires an authenticated interactive session',
  async pathname => {
    const auth = Object.assign(jest.fn(async () => ({ userId: null })), { protect: jest.fn() });
    const response = await handler(auth, { nextUrl: { pathname } });
    expect(response?.status).toBe(401);
  }
);

test('cross-origin mutations are refused before session auth', async () => {
  const auth = Object.assign(jest.fn(async () => ({ userId: 'user-1' })), { protect: jest.fn() });
  const response = await handler(auth, {
    nextUrl: { pathname: '/api/orders', host: 'app.example.test' },
    method: 'POST',
    headers: new Headers({ origin: 'https://evil.example.test' }),
  } as never);
  expect(response?.status).toBe(403);
  expect(auth).not.toHaveBeenCalled();
});

test('same-origin mutations proceed to session auth', async () => {
  const auth = Object.assign(jest.fn(async () => ({ userId: 'user-1' })), { protect: jest.fn() });
  const response = await handler(auth, {
    nextUrl: { pathname: '/api/orders', host: 'app.example.test' },
    method: 'POST',
    headers: new Headers({ origin: 'https://app.example.test' }),
  } as never);
  expect(response?.status).toBe(200);
  expect(auth).toHaveBeenCalled();
});
