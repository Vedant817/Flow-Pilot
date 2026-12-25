export type ActKind = 'deeplink_opened' | 'export_csv' | 'export_whatsapp' | 'snooze';

export interface ActResponse {
  actionEventId: string;
  inrActedOn: number;
  exportPayload: { csvBase64: string | null; whatsappText: string | null };
}

export async function recordAction(input: {
  inventoryId: string;
  kind: ActKind;
  snoozeReason?: string;
  snoozeDays?: number;
  exportScope?: 'row' | 'lane' | 'board';
}): Promise<ActResponse> {
  const response = await fetch('/api/actions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  const payload = (await response.json().catch(() => ({}))) as ActResponse & { error?: string };
  if (!response.ok) {
    throw new Error(payload.error || 'Action could not be recorded');
  }
  return payload;
}

export function downloadBase64Csv(csvBase64: string, filename: string): void {
  const bytes = Uint8Array.from(atob(csvBase64), (char) => char.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'text/csv;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}
