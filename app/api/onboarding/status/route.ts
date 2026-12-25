import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import { getOnboardingStatus, type OnboardingDb } from '@/lib/onboarding/status';

export async function GET(_req: NextRequest) {
  void _req;
  try {
    const auth = await requireCapability('tenant.onboarding.read');
    const conn = await dbConnect();
    const status = await getOnboardingStatus(conn.connection.db! as unknown as OnboardingDb, auth.orgId);
    return NextResponse.json(status, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('GET /api/onboarding/status failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Onboarding status unavailable' }, { status: 503 });
  }
}
