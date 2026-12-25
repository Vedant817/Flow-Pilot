/** @jest-environment node */
jest.unmock('mongodb');
import { NextRequest } from 'next/server';
import { POST } from '../app/api/schemes/[id]/reject/route';
import { PromotionScheme } from '@/models/PromotionScheme';
import { PromotionAudit } from '@/models/PromotionAudit';
import { requireCapability, AuthorizationError } from '@/lib/auth';

jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn(async () => ({})) }));
jest.mock('@/models/PromotionScheme', () => ({ PromotionScheme: { findOne: jest.fn() } }));
jest.mock('@/models/PromotionAudit', () => ({ PromotionAudit: { create: jest.fn() } }));
jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));

const params = { params: Promise.resolve({ id: 'scheme-1' }) };
const request = (body: unknown) => new NextRequest('https://app.example/api/schemes/scheme-1/reject', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

function schemeDoc(overrides: Record<string, any> = {}): any {
  return {
    _id: 'scheme-1', orgId: 'org_a', status: 'pending_approval', version: 2,
    createdBy: 'creator-1', save: jest.fn(),
    toObject() { return { _id: this._id, status: this.status, rejectionReason: this.rejectionReason }; },
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  (requireCapability as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'approver-1', role: 'finance' });
});

test('second approver rejects with a recorded reason and audit', async () => {
  const scheme = schemeDoc();
  (PromotionScheme.findOne as jest.Mock).mockResolvedValue(scheme);
  const response = await POST(request({ reason: 'Margin math is wrong' }), params);
  expect(response.status).toBe(200);
  expect(scheme.status).toBe('draft');
  expect(scheme.rejectionReason).toBe('Margin math is wrong');
  expect(scheme.save).toHaveBeenCalled();
  expect(PromotionAudit.create).toHaveBeenCalledWith(expect.objectContaining({
    action: 'reject',
    after: expect.objectContaining({ status: 'draft', reason: 'Margin math is wrong' }),
  }));
});

test('creator cannot reject their own submission (two-person rule)', async () => {
  (requireCapability as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'creator-1', role: 'finance' });
  (PromotionScheme.findOne as jest.Mock).mockResolvedValue(schemeDoc());
  const response = await POST(request({ reason: 'Margin math is wrong' }), params);
  expect(response.status).toBe(400);
});

test('reason is required and bounded before any write', async () => {
  (PromotionScheme.findOne as jest.Mock).mockResolvedValue(schemeDoc());
  expect((await POST(request({ reason: 'bad' }), params)).status).toBe(400);
  expect((await POST(request({}), params)).status).toBe(400);
  expect(PromotionScheme.findOne).not.toHaveBeenCalled();
});

test('non-pending schemes cannot be rejected', async () => {
  (PromotionScheme.findOne as jest.Mock).mockResolvedValue(schemeDoc({ status: 'active' }));
  expect((await POST(request({ reason: 'Margin math is wrong' }), params)).status).toBe(400);
});

test('denied approvers are refused before database reads', async () => {
  (requireCapability as jest.Mock).mockRejectedValue(new AuthorizationError('Forbidden', 403));
  expect((await POST(request({ reason: 'Margin math is wrong' }), params)).status).toBe(403);
  expect(PromotionScheme.findOne).not.toHaveBeenCalled();
});
