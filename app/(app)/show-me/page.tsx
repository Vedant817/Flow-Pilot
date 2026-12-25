'use client';

import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import PlainChart from '@/components/reports/PlainChart';
import { PERIODS, PICTURES, QUESTIONS, readChoice, type PlainReport } from '@/lib/reports/plain';

export default function ShowMePage() {
  const searchParams = useSearchParams();
  const initial = readChoice({
    question: searchParams.get('question'),
    picture: searchParams.get('picture'),
    number: searchParams.get('number'),
    days: searchParams.get('days'),
  });
  const [question, setQuestion] = useState(initial.question);
  const [picture, setPicture] = useState(initial.picture);
  const [number, setNumber] = useState(initial.number);
  const [days, setDays] = useState(initial.days);
  const [report, setReport] = useState<PlainReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const spec = QUESTIONS.find((item) => item.id === question) ?? QUESTIONS[0];

  useEffect(() => {
    if (!spec.numbers.some((item) => item.id === number)) setNumber(spec.defaultNumber);
  }, [spec, number]);

  useEffect(() => {
    const chosen = spec.numbers.some((item) => item.id === number) ? number : spec.defaultNumber;
    const params = new URLSearchParams({ question, picture, number: chosen, days: String(days) });
    const controller = new AbortController();
    let cancelled = false;
    setLoading(true);
    setError('');
    fetch(`/api/reports/plain?${params}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('The picture could not be prepared. Try again.');
        if (!cancelled) setReport(await response.json() as PlainReport);
      })
      .catch((reason: unknown) => {
        if (cancelled || (reason instanceof DOMException && reason.name === 'AbortError')) return;
        setError(reason instanceof Error ? reason.message : 'The picture could not be prepared. Try again.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [question, picture, number, days, spec]);

  const query = new URLSearchParams({
    question,
    picture,
    number: spec.numbers.some((item) => item.id === number) ? number : spec.defaultNumber,
    days: String(days),
    format: 'excel',
  });

  return (
    <div className="min-h-full bg-slate-50 px-4 py-6 text-slate-900 sm:px-6">
      <div className="mx-auto max-w-5xl">
        <h1 className="text-2xl font-semibold">Show me</h1>
        <p className="mt-1 text-sm text-slate-600">Pick what you want to see, then the kind of picture. No setup required.</p>

        <section className="mt-6">
          <h2 className="text-sm font-medium text-slate-700">1. What do you want to see?</h2>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {QUESTIONS.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setQuestion(item.id)}
                className={`rounded-lg border px-4 py-3 text-left ${question === item.id ? 'border-blue-600 bg-blue-50' : 'border-slate-200 bg-white'}`}
              >
                <span className="block text-sm font-medium">{item.label}</span>
                <span className="mt-1 block text-xs text-slate-600">{item.hint}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="mt-5">
          <h2 className="text-sm font-medium text-slate-700">2. Which number?</h2>
          <div className="mt-2 flex flex-wrap gap-2">
            {spec.numbers.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setNumber(item.id)}
                className={`rounded-full border px-3 py-1.5 text-sm ${number === item.id ? 'border-blue-600 bg-blue-600 text-white' : 'border-slate-200 bg-white'}`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </section>

        <section className="mt-5">
          <h2 className="text-sm font-medium text-slate-700">3. What kind of picture?</h2>
          <div className="mt-2 grid gap-2 sm:grid-cols-4">
            {PICTURES.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setPicture(item.id)}
                className={`rounded-lg border px-3 py-3 text-left ${picture === item.id ? 'border-blue-600 bg-blue-50' : 'border-slate-200 bg-white'}`}
              >
                <span className="block text-sm font-medium">{item.label}</span>
                <span className="mt-1 block text-xs text-slate-600">{item.hint}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="mt-5">
          <h2 className="text-sm font-medium text-slate-700">4. How far back?</h2>
          <div className="mt-2 flex flex-wrap gap-2">
            {PERIODS.map((period) => (
              <button
                key={period.days}
                type="button"
                onClick={() => setDays(period.days)}
                className={`rounded-full border px-3 py-1.5 text-sm ${days === period.days ? 'border-blue-600 bg-blue-600 text-white' : 'border-slate-200 bg-white'}`}
              >
                {period.label}
              </button>
            ))}
          </div>
        </section>

        <section className="mt-6 rounded-xl border border-slate-200 bg-white p-4">
          {loading && <p className="text-sm text-slate-600">Preparing the picture…</p>}
          {error && <p className="text-sm text-red-600">{error}</p>}
          {report && !loading && !error && (
            <div>
              <p className="text-lg font-medium">{report.sentence}</p>
              <p className="mt-1 text-sm text-slate-600">{report.note}</p>
              {report.warning && <p className="mt-2 text-sm text-amber-800">{report.warning}</p>}
              {report.empty ? (
                <p className="mt-6 text-sm text-slate-600">There is nothing to draw for this choice. Try a longer period.</p>
              ) : report.picture === 'list' ? (
                <div className="mt-4 overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr>{report.columns.map((column) => <th key={column} className="border-b border-slate-200 py-2 pr-4">{column}</th>)}</tr>
                    </thead>
                    <tbody>
                      {report.rows.map((row, index) => (
                        <tr key={`${row[0]}-${index}`}>
                          {row.map((cell, cellIndex) => <td key={cellIndex} className="border-b border-slate-100 py-2 pr-4">{cell}</td>)}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="mt-4">
                  <PlainChart
                    picture={report.picture}
                    labels={report.labels}
                    datasets={report.datasets}
                    horizontal={report.horizontal}
                    title={report.title}
                  />
                </div>
              )}
              <a
                href={`/api/reports/plain?${query}`}
                className="mt-4 inline-block rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white"
              >
                Download Excel
              </a>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
