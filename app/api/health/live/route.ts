import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { getLiveness } from '@/lib/observability/health';
import { observeHttpRequest } from '@/lib/observability/telemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Process liveness only: dependency failures never fail this probe. */
export async function GET(request: NextRequest) {
  return observeHttpRequest({
    headers: request.headers,
    operation: 'http.health.live',
    handler: async () => {
      try {
        await requireCapability('public.health', request);
        return NextResponse.json(getLiveness(), {
          headers: { 'Cache-Control': 'private, no-store' },
        });
      } catch (error) {
        if (error instanceof AuthorizationError) {
          return NextResponse.json({ error: error.message }, { status: error.status });
        }
        throw error;
      }
    },
  });
}
