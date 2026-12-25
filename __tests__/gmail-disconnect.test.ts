/** @jest-environment node */
import { NextRequest } from 'next/server';
import { POST } from '../app/api/gmail/disconnect/route';
import { requireCapability, AuthorizationError } from '@/lib/auth';
import { deleteGoogleCredential } from '@/lib/integrations/google-credentials';

jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));
jest.mock('@/lib/integrations/google-credentials', () => ({
  deleteGoogleCredential: jest.fn(),
}));

const request = () => new NextRequest('https://app.example/api/gmail/disconnect', { method: 'POST' });

beforeEach(() => {
  jest.clearAllMocks();
  (requireCapability as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'admin-1', role: 'admin' });
});

test('admin disconnect deletes only the workspace credential', async () => {
  (deleteGoogleCredential as jest.Mock).mockResolvedValue(true);
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(deleteGoogleCredential).toHaveBeenCalledWith('org_a');
});

test('disconnect denies non-admins before touching credentials', async () => {
  (requireCapability as jest.Mock).mockRejectedValue(new AuthorizationError('Forbidden', 403));
  const response = await POST(request());
  expect(response.status).toBe(403);
  expect(deleteGoogleCredential).not.toHaveBeenCalled();
});

test('disconnect reports 404 when no connection exists', async () => {
  (deleteGoogleCredential as jest.Mock).mockResolvedValue(false);
  expect((await POST(request())).status).toBe(404);
});
