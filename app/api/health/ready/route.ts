import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { getReadiness } from '@/lib/observability/health';
import { observeHttpRequest } from '@/lib/observability/telemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Dependency readiness: database/index/job/model checks are reported
 * separately. A database outage is not_ready (503); dependency degradation
 * is explicit in the body with a 200 so operators can distinguish "down"
 * from "serving degraded".
 */
export async function GET(request: NextRequest) {
  return observeHttpRequest({
    headers: request.headers,
    operation: 'http.health.ready',
    handler: async () => {
      try {
        await requireCapability('public.health', request);
        const readiness = await getReadiness();
        return NextResponse.json(readiness, {
          status: readiness.httpStatus,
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
