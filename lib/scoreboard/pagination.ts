export interface ScoreboardCursor {
  rankScore: number;
  id: string;
}

export function encodeCursor(cursor: ScoreboardCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeCursor(value: string | null): ScoreboardCursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (
      typeof parsed?.rankScore === 'number' &&
      Number.isFinite(parsed.rankScore) &&
      typeof parsed?.id === 'string' &&
      parsed.id.length > 0
    ) {
      return { rankScore: parsed.rankScore, id: parsed.id };
    }
  } catch {
    // Invalid cursors are treated as a first-page request.
  }
  return null;
}
