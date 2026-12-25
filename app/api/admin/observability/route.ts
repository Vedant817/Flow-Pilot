import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { getQueueAges } from '@/lib/observability/health';
import { evaluateSlos } from '@/lib/observability/slo';
import { getMetricsSnapshot, logError, observeHttpRequest } from '@/lib/observability/telemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Admin-only metric snapshot and SLO evaluation (in-process window). */
export async function GET(request: NextRequest) {
  return observeHttpRequest({
    headers: request.headers,
    operation: 'http.admin.observability',
    handler: async () => {
      try {
        await requireCapability('admin.operate', request);
        const [queueAgesResult, metrics] = await Promise.allSettled([
          getQueueAges(),
          Promise.resolve(getMetricsSnapshot()),
        ]);
        const queueAges = queueAgesResult.status === 'fulfilled'
          ? queueAgesResult.value
          : { outboxMs: null, carrierJobsMs: null, shopifyJobsMs: null };
        if (queueAgesResult.status === 'rejected') {
          logError('observability.queue_age.failed', queueAgesResult.reason);
        }
        const snapshot = metrics.status === 'fulfilled' ? metrics.value : getMetricsSnapshot();
        return NextResponse.json({
          metrics: snapshot,
          queueAges,
          slos: evaluateSlos({ operations: snapshot.operations, queueAges }),
        }, { headers: { 'Cache-Control': 'private, no-store' } });
      } catch (error) {
        if (error instanceof AuthorizationError) {
          return NextResponse.json({ error: error.message }, { status: error.status });
        }
        throw error;
      }
    },
  });
}
