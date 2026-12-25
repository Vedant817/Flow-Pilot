type CaptureFetch = (
  url: string,
  init: RequestInit,
) => Promise<{ ok: boolean; status: number }>;

/**
 * PostHog capture (spec §9). Fire-and-forget analytics: when the key is not
 * configured this is a no-op and never blocks or fails a business operation.
 * Distinct id is the workspace (orgId), never an email or token.
 */
export async function captureEvent(
  event: string,
  distinctId: string | null,
  properties: Record<string, unknown> = {},
  fetchFn: CaptureFetch = fetch as CaptureFetch,
): Promise<boolean> {
  const key = process.env.NEXT_PUBLIC_POSTHOG_KEY?.trim();
  if (!key || !distinctId) return false;
  const host = (process.env.NEXT_PUBLIC_POSTHOG_HOST?.trim() || 'https://us.i.posthog.com').replace(/\/$/, '');
  try {
    const response = await fetchFn(`${host}/capture/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        api_key: key,
        event,
        distinct_id: distinctId,
        properties: { ...properties, $lib: 'flowpoint-server' },
      }),
    });
    return response.ok;
  } catch {
    return false;
  }
}
