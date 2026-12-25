export const PICTURES = [
  { id: 'line', label: 'Line chart', hint: 'How something changes each day' },
  { id: 'bars', label: 'Bar chart', hint: 'Compare a few names' },
  { id: 'pie', label: 'Pie chart', hint: 'Share of a handful of items' },
  { id: 'list', label: 'List', hint: 'Just the numbers' },
] as const;

export const PERIODS = [
  { days: 7, label: 'Last 7 days' },
  { days: 30, label: 'Last 30 days' },
  { days: 90, label: 'Last 90 days' },
] as const;

export const QUESTIONS = [
  {
    id: 'orders_each_day',
    label: 'Orders each day',
    hint: 'How busy was each day?',
    numbers: [
      { id: 'orders', label: 'Number of orders' },
      { id: 'booked', label: 'Booked value (not cash)' },
      { id: 'both', label: 'Orders and booked value' },
    ],
    defaultNumber: 'orders',
    defaultPicture: 'line',
    timeSeries: true,
  },
  {
    id: 'orders_by_status',
    label: 'Where orders stand',
    hint: 'Waiting, partly sent, sent, or canceled',
    numbers: [{ id: 'count', label: 'Number of orders' }],
    defaultNumber: 'count',
    defaultPicture: 'pie',
    timeSeries: false,
  },
  {
    id: 'top_products',
    label: 'Products that sold most',
    hint: 'Pieces sold, largest first',
    numbers: [{ id: 'units', label: 'Pieces sold' }],
    defaultNumber: 'units',
    defaultPicture: 'bars',
    timeSeries: false,
  },
  {
    id: 'running_low',
    label: 'What is running low',
    hint: 'Pieces on hand next to the restock line',
    numbers: [
      { id: 'on_hand', label: 'Pieces on hand' },
      { id: 'alert', label: 'Restock line' },
      { id: 'both', label: 'Both, side by side' },
    ],
    defaultNumber: 'both',
    defaultPicture: 'bars',
    timeSeries: false,
  },
] as const;

export type Picture = (typeof PICTURES)[number]['id'];
export type QuestionId = (typeof QUESTIONS)[number]['id'];

export interface ReportChoice {
  question: QuestionId;
  picture: Picture;
  number: string;
  days: number;
}

export interface ReportDataset {
  label: string;
  values: number[];
}

export interface PlainReport {
  title: string;
  sentence: string;
  note: string;
  warning: string | null;
  picture: Picture;
  horizontal: boolean;
  labels: string[];
  datasets: ReportDataset[];
  columns: string[];
  rows: string[][];
  empty: boolean;
}

const QUESTION_IDS = new Set<string>(QUESTIONS.map((question) => question.id));
const PICTURE_IDS = new Set<string>(PICTURES.map((picture) => picture.id));

export function questionById(id: string) {
  return QUESTIONS.find((question) => question.id === id) ?? null;
}

export function readChoice(input: { question?: string | null; picture?: string | null; number?: string | null; days?: string | null }): ReportChoice {
  const question = QUESTION_IDS.has(input.question ?? '') ? input.question as QuestionId : 'orders_each_day';
  const spec = questionById(question)!;
  const picture = PICTURE_IDS.has(input.picture ?? '') ? input.picture as Picture : spec.defaultPicture;
  const number = spec.numbers.some((item) => item.id === input.number) ? input.number! : spec.defaultNumber;
  const days = PERIODS.some((period) => String(period.days) === input.days) ? Number(input.days) : 30;
  return { question, picture, number, days };
}

export function spreadsheet(columns: string[], rows: string[][]): string {
  const cell = (value: string) => {
    const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const lines = [columns, ...rows].map((row) => row.map(cell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function limitSlices(labels: string[], values: number[], max = 8): { labels: string[]; values: number[]; grouped: boolean } {
  if (labels.length <= max) return { labels, values, grouped: false };
  const ranked = labels.map((label, index) => ({ label, value: values[index] ?? 0 }))
    .sort((left, right) => right.value - left.value || left.label.localeCompare(right.label));
  const head = ranked.slice(0, max);
  const other = ranked.slice(max).reduce((total, item) => total + item.value, 0);
  return {
    labels: [...head.map((item) => item.label), 'Other'],
    values: [...head.map((item) => item.value), other],
    grouped: true,
  };
}

export function presentChart(
  picture: Picture,
  labels: string[],
  datasets: ReportDataset[],
  timeSeries: boolean,
): { labels: string[]; datasets: ReportDataset[]; warning: string | null } {
  const warnings: string[] = [];
  let nextLabels = labels;
  let nextSets = datasets;
  if (picture === 'pie' && datasets.length > 1) {
    nextSets = [datasets[0]];
    warnings.push('The pie chart uses the first number. The spreadsheet still has both.');
  }
  if (picture === 'pie' && nextSets[0] && nextLabels.length > 8) {
    const limited = limitSlices(nextLabels, nextSets[0].values);
    nextLabels = limited.labels;
    nextSets = [{ ...nextSets[0], values: limited.values }];
    if (limited.grouped) warnings.push('The pie shows the 8 largest and groups the rest as Other. The spreadsheet has every row.');
  }
  if (picture === 'line' && !timeSeries) {
    warnings.push('A line chart is clearest for days. Each point here is a name, not a day.');
  }
  if (picture === 'pie' && timeSeries) {
    warnings.push('A pie of many days is hard to read. A line chart is clearer for days.');
  }
  return { labels: nextLabels, datasets: nextSets, warning: warnings.length ? warnings.join(' ') : null };
}
