import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import { buildPlainReport, type ReportDb } from '@/lib/reports/query';
import { readChoice, spreadsheet } from '@/lib/reports/plain';

export async function GET(request: NextRequest) {
  try {
    const auth = await requireCapability('tenant.analytics.read');
    const choice = readChoice({
      question: request.nextUrl.searchParams.get('question'),
      picture: request.nextUrl.searchParams.get('picture'),
      number: request.nextUrl.searchParams.get('number'),
      days: request.nextUrl.searchParams.get('days'),
    });
    const db = (await dbConnect()).connection.db! as unknown as ReportDb;
    const report = await buildPlainReport(db, auth.orgId, choice);
    if (request.nextUrl.searchParams.get('format') === 'excel') {
      const file = `${choice.question}.csv`;
      return new NextResponse(spreadsheet(report.columns, report.rows), {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${file}"`,
          'Cache-Control': 'private, no-store',
        },
      });
    }
    return NextResponse.json(report, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('Plain report failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'The picture could not be prepared. Try again.' }, { status: 503 });
  }
}
