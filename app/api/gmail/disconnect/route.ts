import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { deleteGoogleCredential } from '@/lib/integrations/google-credentials';

export async function POST(_req: NextRequest) {
  void _req;
  try {
    const auth = await requireCapability('admin.gmail.connect');
    const deleted = await deleteGoogleCredential(auth.orgId);
    if (!deleted) {
      return NextResponse.json({ error: 'No Gmail connection exists for this workspace' }, { status: 404 });
    }
    return NextResponse.json({ disconnected: true });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('POST /api/gmail/disconnect failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Disconnect failed' }, { status: 500 });
  }
}
