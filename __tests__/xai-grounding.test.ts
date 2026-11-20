/** @jest-environment node */
import { composeGroundedAnswer } from '../lib/ai/xai';

const original = process.env.XAI_API_KEY;
const fetchMock = jest.fn();

beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});

afterAll(() => {
  if (original === undefined) delete process.env.XAI_API_KEY;
  else process.env.XAI_API_KEY = original;
});

test('a missing key does not call xAI', async () => {
  delete process.env.XAI_API_KEY;
  await expect(composeGroundedAnswer('{"facts":[]}', 'How many orders?')).resolves.toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('a grounded reply is returned only from a successful completion', async () => {
  process.env.XAI_API_KEY = 'test-key';
  fetchMock.mockResolvedValue({
    ok: true,
    json: async () => ({ choices: [{ message: { content: 'There are 12 orders [F1]' } }] }),
  });
  await expect(composeGroundedAnswer('{"facts":[]}', 'How many orders?')).resolves.toBe('There are 12 orders [F1]');
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('https://api.x.ai/v1/chat/completions');
  expect(init.headers.Authorization).toBe('Bearer test-key');
  const body = JSON.parse(init.body);
  expect(body.model).toBe('grok-4.7');
  expect(body.stream).toBe(false);
  expect(JSON.stringify(body)).not.toContain('test-key');

  fetchMock.mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });
  await expect(composeGroundedAnswer('{"facts":[]}', 'How many orders?')).resolves.toBeNull();
});
