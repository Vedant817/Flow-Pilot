/** @jest-environment node */
jest.mock('mongoose', () => {
  const isValidObjectId = (id: string) => /^[a-f0-9]{24}$/i.test(id);
  return { __esModule: true, isValidObjectId, default: { isValidObjectId } };
});
jest.mock('../lib/mongodb', () => ({
  __esModule: true,
  default: jest.fn(async () => ({})),
  dbConnect: jest.fn(async () => ({})),
}));
jest.mock('../models/Conversation', () => ({ Conversation: { findOne: jest.fn() } }));
jest.mock('../lib/ai/copilot', () => ({ streamCopilotResponse: jest.fn() }));
jest.mock('../lib/ai/generator', () => ({ getModelInfo: () => ({ revision: 'test-rev' }) }));
jest.mock('../lib/ai/runtime', () => ({ deadlineSignal: () => ({ signal: new AbortController().signal, dispose: () => undefined }) }));
jest.mock('../lib/rate-limit', () => ({ rateLimitAsync: jest.fn(async () => ({ ok: true })) }));
jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));

import { NextRequest } from 'next/server';
import { DELETE } from '../app/api/chatbot/route';
import { Conversation } from '@/models/Conversation';
import { requireCapability } from '@/lib/auth';

const ID = '507f1f77bcf86cd799439011';

function docFor(userId: string) {
  return { _id: ID, orgId: 'org_a', userId, deleteOne: jest.fn(async () => ({})) };
}

const request = (id: string) =>
  new NextRequest(`https://app.example/api/chatbot?conversationId=${id}`, { method: 'DELETE' });

beforeEach(() => {
  jest.clearAllMocks();
  (requireCapability as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'owner-1', role: 'operator' });
});

test('owner deletes their own conversation', async () => {
  const doc = docFor('owner-1');
  (Conversation.findOne as jest.Mock).mockResolvedValue(doc);
  const response = await DELETE(request(ID));
  expect(response.status).toBe(200);
  expect(doc.deleteOne).toHaveBeenCalledTimes(1);
});

test('non-owner non-admin cannot delete another user conversation', async () => {
  const doc = docFor('someone-else');
  (Conversation.findOne as jest.Mock).mockResolvedValue(doc);
  const response = await DELETE(request(ID));
  expect(response.status).toBe(403);
  expect(doc.deleteOne).not.toHaveBeenCalled();
});

test('workspace admin may delete any conversation in the workspace', async () => {
  (requireCapability as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'admin-1', role: 'admin' });
  const doc = docFor('someone-else');
  (Conversation.findOne as jest.Mock).mockResolvedValue(doc);
  expect((await DELETE(request(ID))).status).toBe(200);
  expect(doc.deleteOne).toHaveBeenCalledTimes(1);
});

test('invalid id is rejected before lookup', async () => {
  expect((await DELETE(request('nope'))).status).toBe(400);
  expect(Conversation.findOne).not.toHaveBeenCalled();
});
