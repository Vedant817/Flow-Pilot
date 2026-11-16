"use client";

import { useRouter } from "next/navigation";
import { ArrowUpRight, Check, LockKeyhole } from "lucide-react";

const RULES = [
  { code: "01", title: "Cost is explicit", body: "No cost, no rupee figure. We never substitute the selling price." },
  { code: "02", title: "Freshness gates trust", body: "Beyond six hours without a successful sync, recommendations switch off." },
  { code: "03", title: "No invented done", body: "Act opens Shopify Admin or exports a list. You make the change." },
];

const BOARD_ROWS = [
  {
    lane: "A · PROTECT",
    sku: "TEE-BLU-M",
    qty: "18",
    cover: "4.5 d",
    value: "₹3,600",
    tone: "warn" as const,
    note: "velocity 120 u/mo",
  },
  {
    lane: "C · KILL",
    sku: "KURTA-RED-XL",
    qty: "200",
    cover: "95 d",
    value: "₹70,000",
    tone: "danger" as const,
    note: "78 days since sale",
  },
  {
    lane: "B · WATCH",
    sku: "TOTE-CANVAS",
    qty: "64",
    cover: "21 d",
    value: "₹8,960",
    tone: "quiet" as const,
    note: "stable demand",
  },
];

const TONE: Record<string, string> = {
  warn: "text-[#FBBF24]",
  danger: "text-[#FB7185]",
  quiet: "text-[#8A92A3]",
};

export default function LandingPage() {
  const router = useRouter();

  return (
    <div className="min-h-screen bg-[#0A0B0F] text-[#E8EAF0] antialiased">
      <header className="border-b border-white/[0.08]">
        <div className="mx-auto flex h-14 max-w-[1200px] items-center justify-between px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-6 w-6 items-center justify-center border border-[#EC4699] font-data text-[10px] font-semibold text-[#EC4699]">
              FP
            </div>
            <span className="font-display text-sm font-semibold tracking-[0.18em]">FLOW POINT</span>
            <span className="hidden font-data text-[10px] tracking-wider text-[#6B7280] sm:inline">
              / SHOPIFY D2C INDIA
            </span>
          </div>
          <div className="flex items-center gap-6">
            <a href="#rules" className="font-data text-[11px] uppercase tracking-wider text-[#8A92A3] hover:text-[#E8EAF0]">
              Rules
            </a>
            <a href="#freshness" className="font-data text-[11px] uppercase tracking-wider text-[#8A92A3] hover:text-[#E8EAF0]">
              Freshness
            </a>
            <button
              onClick={() => router.push("/sign-in")}
              className="font-data text-[11px] uppercase tracking-wider text-[#8A92A3] hover:text-[#E8EAF0]"
            >
              Sign in
            </button>
            <button
              onClick={() => router.push("/sign-up")}
              className="border border-[#EC4699] bg-[#EC4699] px-4 py-2 font-data text-[11px] font-semibold uppercase tracking-wider text-[#0A0B0F] hover:bg-transparent hover:text-[#EC4699] transition-colors"
            >
              Connect store
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1200px] px-6">
        <section className="grid gap-12 py-16 lg:grid-cols-[0.82fr_1.18fr] lg:py-24">
          <div className="flex flex-col justify-center">
            <p className="font-data text-[11px] uppercase tracking-[0.22em] text-[#EC4699]">
              The Monday board
            </p>
            <h1 className="font-display mt-5 text-4xl font-semibold leading-[1.08] tracking-tight md:text-[3.25rem]">
              Know what to kill.
              <br />
              Know what to protect.
            </h1>
            <p className="mt-6 max-w-md text-[15px] leading-relaxed text-[#9AA2B1]">
              One ranked board of Shopify variants that are tying up cash or about to run
              out — each with a reason, a cost source and a freshness state. Open the exact
              Admin page or export the list. You make the change.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-4">
              <button
                onClick={() => router.push("/sign-up")}
                className="group flex items-center gap-3 bg-[#EC4699] px-6 py-3.5 font-data text-[12px] font-semibold uppercase tracking-wider text-[#0A0B0F] hover:bg-[#f45da8] transition-colors"
              >
                Connect your store
                <ArrowUpRight size={16} className="transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
              </button>
              <span className="font-data text-[11px] text-[#6B7280]">Free board + cost upload. Pro unlocks Act.</span>
            </div>

            <div id="rules" className="mt-12 border-t border-white/[0.08] pt-6">
              <div className="space-y-5">
                {RULES.map((rule) => (
                  <div key={rule.code} className="grid grid-cols-[32px_1fr] gap-3">
                    <span className="font-data text-[11px] text-[#EC4699]">{rule.code}</span>
                    <div>
                      <p className="font-display text-sm font-semibold">{rule.title}</p>
                      <p className="mt-1 text-xs leading-relaxed text-[#8A92A3]">{rule.body}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="border border-white/[0.10] bg-[#0E1015]" aria-label="Illustrative scoreboard">
            <div className="flex items-center justify-between border-b border-white/[0.08] px-5 py-3">
              <div className="flex items-center gap-3">
                <span className="font-data text-[11px] uppercase tracking-widest text-[#8A92A3]">
                  Today&apos;s board
                </span>
                <span className="h-1.5 w-1.5 rounded-full bg-[#34D399]" />
                <span className="font-data text-[11px] text-[#34D399]">FRESH · 42 MIN</span>
              </div>
              <span className="font-data text-[10px] tracking-wider text-[#6B7280]">ILLUSTRATIVE DATA</span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[560px] border-collapse font-data text-[12px]">
                <thead>
                  <tr className="border-b border-white/[0.08] text-left text-[10px] uppercase tracking-wider text-[#6B7280]">
                    <th className="px-5 py-3 font-medium">Lane</th>
                    <th className="px-3 py-3 font-medium">Variant</th>
                    <th className="px-3 py-3 text-right font-medium">On hand</th>
                    <th className="px-3 py-3 text-right font-medium">Cover</th>
                    <th className="px-3 py-3 text-right font-medium">Cost value</th>
                    <th className="px-5 py-3 text-right font-medium">Act</th>
                  </tr>
                </thead>
                <tbody>
                  {BOARD_ROWS.map((row) => (
                    <tr key={row.sku} className="border-b border-white/[0.06] last:border-b-0">
                      <td className="whitespace-nowrap px-5 py-4">
                        <span className={`text-[10px] tracking-wider ${TONE[row.tone]}`}>{row.lane}</span>
                        <span className="block pt-1 text-[10px] text-[#6B7280]">{row.note}</span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-4 text-[#E8EAF0]">{row.sku}</td>
                      <td className="px-3 py-4 text-right text-[#C6CBD6]">{row.qty}</td>
                      <td className="px-3 py-4 text-right text-[#C6CBD6]">{row.cover}</td>
                      <td className="px-3 py-4 text-right text-[#E8EAF0]">{row.value}</td>
                      <td className="whitespace-nowrap px-5 py-4 text-right text-[#EC4699]">
                        Shopify Admin <ArrowUpRight size={12} className="ml-1 inline" />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.08] px-5 py-3 font-data text-[10px] text-[#6B7280]">
              <span>Cost value exposed — not recovered cash.</span>
              <span className="flex items-center gap-2">
                <LockKeyhole size={12} /> Read-only sync · write-back is not part of v1
              </span>
            </div>
          </div>
        </section>

        <section id="freshness" className="border-y border-white/[0.08] py-8">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <p className="font-data text-[11px] uppercase tracking-widest text-[#8A92A3]">
              Freshness state
            </p>
            <div className="flex flex-wrap gap-6 font-data text-[11px]">
              <span className="flex items-center gap-2"><span className="h-1.5 w-1.5 rounded-full bg-[#34D399]" /> 0–60 min · fresh</span>
              <span className="flex items-center gap-2"><span className="h-1.5 w-1.5 rounded-full bg-[#FBBF24]" /> 61–360 min · stale soon</span>
              <span className="flex items-center gap-2"><span className="h-1.5 w-1.5 rounded-full bg-[#FB7185]" /> &gt;360 min · recommendations off</span>
            </div>
          </div>
        </section>

        <section className="grid gap-10 py-16 md:grid-cols-3">
          {[
            { n: "1", t: "Connect", b: "Read-only Shopify scopes for products, inventory, orders and locations. Token is encrypted per workspace." },
            { n: "2", t: "Review", b: "Each row carries a reason line, cost source and freshness state. Missing cost blocks rupee attribution." },
            { n: "3", t: "Act", b: "Open the exact Admin page or export CSV / WhatsApp text. Snoozing requires a reason." },
          ].map((step) => (
            <div key={step.n} className="border-t border-white/[0.12] pt-5">
              <span className="font-data text-[11px] text-[#EC4699]">{step.n} / 03</span>
              <h3 className="font-display mt-3 text-lg font-semibold">{step.t}</h3>
              <p className="mt-2 text-sm leading-relaxed text-[#8A92A3]">{step.b}</p>
            </div>
          ))}
        </section>

        <section className="flex flex-wrap items-center justify-between gap-6 border-t border-white/[0.08] py-10">
          <div>
            <p className="font-display text-xl font-semibold">Your Monday starts here.</p>
            <p className="mt-1 font-data text-[11px] text-[#6B7280]">
              Free: scoreboard + cost CSV. Pro: Act, from ₹5,000/month.
            </p>
          </div>
          <button
            onClick={() => router.push("/sign-up")}
            className="flex items-center gap-2 border border-white/[0.16] px-5 py-3 font-data text-[11px] uppercase tracking-wider hover:border-[#EC4699] hover:text-[#EC4699] transition-colors"
          >
            Start with your store <Check size={14} />
          </button>
        </section>
      </main>

      <footer className="border-t border-white/[0.08] py-6">
        <div className="mx-auto flex max-w-[1200px] flex-wrap justify-between gap-3 px-6 font-data text-[10px] uppercase tracking-wider text-[#6B7280]">
          <span>Flow Point · Shopify D2C India</span>
          <span>Phase 0 build · store sync requires configuration</span>
        </div>
      </footer>
    </div>
  );
}
