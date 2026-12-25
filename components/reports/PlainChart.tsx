'use client';

import { useRef } from 'react';
import { Chart, registerables, type ChartData, type ChartOptions } from 'chart.js';
import { Bar, Line, Pie } from 'react-chartjs-2';
import type { Picture, ReportDataset } from '@/lib/reports/plain';

Chart.register(...registerables);

const COLORS = ['#2563eb', '#0f766e', '#d97706', '#be123c', '#7c3aed', '#0369a1', '#65a30d', '#c2410c', '#64748b'];

interface PlainChartProps {
  picture: Exclude<Picture, 'list'>;
  labels: string[];
  datasets: ReportDataset[];
  horizontal: boolean;
  title: string;
}

export default function PlainChart({ picture, labels, datasets, horizontal, title }: PlainChartProps) {
  const ref = useRef<Chart<'bar' | 'line' | 'pie'> | null>(null);
  const ink = '#334155';
  const grid = '#e2e8f0';
  const colors = labels.map((_, index) => COLORS[index % COLORS.length]);
  const chartDatasets = datasets.map((dataset, index) => ({
    label: dataset.label,
    data: dataset.values,
    backgroundColor: picture === 'pie' ? colors : COLORS[index % COLORS.length],
    borderColor: picture === 'line' ? COLORS[index % COLORS.length] : COLORS[index % COLORS.length],
    borderWidth: picture === 'line' ? 2 : 1,
    tension: 0.15,
    pointRadius: labels.length === 1 ? 5 : 3,
    yAxisID: datasets.length > 1 && !horizontal && picture !== 'pie' ? (index === 0 ? 'y' : 'y1') : 'y',
  }));
  const data = { labels, datasets: chartDatasets } as ChartData<'bar' | 'line' | 'pie'>;
  const dual = datasets.length > 1 && !horizontal && picture !== 'pie';
  const options: ChartOptions<'bar' | 'line' | 'pie'> = {
    responsive: true,
    maintainAspectRatio: false,
    indexAxis: horizontal ? 'y' : 'x',
    plugins: {
      legend: { labels: { color: ink } },
    },
    ...(picture === 'pie' ? {} : {
      scales: {
        x: { ticks: { color: ink, maxRotation: horizontal ? 0 : 40 }, grid: { color: grid } },
        y: {
          beginAtZero: true,
          title: dual ? { display: true, text: datasets[0]?.label, color: ink } : undefined,
          ticks: { color: ink },
          grid: { color: grid },
        },
        ...(dual ? {
          y1: {
            beginAtZero: true,
            position: 'right' as const,
            title: { display: true, text: datasets[1]?.label, color: ink },
            ticks: { color: ink },
            grid: { drawOnChartArea: false },
          },
        } : {}),
      },
    }),
  };

  function downloadPicture() {
    const url = ref.current?.toBase64Image();
    if (!url) return;
    const link = document.createElement('a');
    link.href = url;
    link.download = `${title.replace(/\s+/g, '-').toLowerCase()}.png`;
    link.click();
  }

  const chart = picture === 'line'
    ? <Line ref={ref as never} data={data as ChartData<'line'>} options={options as ChartOptions<'line'>} />
    : picture === 'pie'
      ? <Pie ref={ref as never} data={data as ChartData<'pie'>} options={options as ChartOptions<'pie'>} />
      : <Bar ref={ref as never} data={data as ChartData<'bar'>} options={options as ChartOptions<'bar'>} />;

  return (
    <div>
      <div className="h-80 w-full">{chart}</div>
      <button
        type="button"
        onClick={downloadPicture}
        className="mt-3 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-800"
      >
        Download picture
      </button>
    </div>
  );
}
