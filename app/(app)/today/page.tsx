import ScoreboardBoard from '@/components/scoreboard/ScoreboardBoard';

export const metadata = { title: 'Today · Flow Point' };

export default function TodayPage() {
  return (
    <div className="min-h-full px-4 py-6 sm:px-6">
      <div className="mx-auto max-w-[1200px]">
        <p className="font-data text-[11px] uppercase tracking-[0.22em] text-[#EC4699]">Flow Point</p>
        <h1 className="font-display mt-2 text-2xl font-semibold">Today&apos;s board</h1>
        <p className="mb-6 mt-1 text-sm text-[#8A92A3]">
          A-movers to protect and slow stock to clear, ranked by cost value exposed. Open the
          exact Shopify Admin page or export the action — never a fake “done”.
        </p>
        <ScoreboardBoard />
      </div>
    </div>
  );
}
