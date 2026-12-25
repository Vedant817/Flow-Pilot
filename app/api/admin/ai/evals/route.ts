import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { runAiEvals } from '@/lib/ai/evals';

/** Release gate: versioned golden/adversarial AI evaluations (admins only). */
export async function GET(_req: NextRequest) {
  void _req;
  try {
    await requireCapability('admin.operate');
    const report = runAiEvals();
    return NextResponse.json(report, {
      status: report.failures.length ? 500 : 200,
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    if (error instanceof AuthorizationError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('AI evals failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'AI evaluations unavailable' }, { status: 503 });
  }
}
