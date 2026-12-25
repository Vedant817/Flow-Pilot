import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { runLoadCertification } from '../lib/load/scenarios';
import { evaluateBudgets, runHttpChecks } from '../lib/load/runner';

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length).trim() || undefined;
}

function numberArg(name: string, fallback: number): number {
  const parsed = Number(arg(name));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function main(): Promise<void> {
  const url = arg('url') ?? process.env.LOAD_TEST_BASE_URL?.trim();
  const concurrency = numberArg('concurrency', 16);
  let report: unknown;
  let passed: boolean;

  if (url) {
    const requests = numberArg('requests', 200);
    const { metrics } = await runHttpChecks({
      url: `${url.replace(/\/$/, '')}/api/health/live`,
      requests,
      concurrency,
      timeoutMs: numberArg('timeout-ms', 5000),
    });
    const budgets = evaluateBudgets(metrics);
    passed = budgets.every((check) => check.passed);
    report = {
      generatedAt: new Date().toISOString(),
      mode: 'http',
      url: `${url.replace(/\/$/, '')}/api/health/live`,
      passed,
      claimBoundary: 'Unauthenticated liveness-endpoint latency only; not an application load certification.',
      metrics,
      budgets,
    };
  } else {
    const certification = await runLoadCertification({
      seed: numberArg('seed', 42),
      tenants: numberArg('tenants', 3),
      catalogSize: numberArg('catalog', 1000),
      ordersPerTenant: numberArg('orders-per-tenant', 50),
      concurrency,
    });
    passed = certification.passed;
    report = certification;
  }

  const out = arg('out');
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (out) {
    await mkdir(dirname(out) || '.', { recursive: true });
    await writeFile(out, json, 'utf8');
  }
  process.stdout.write(json);
  if (!passed) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(JSON.stringify({
    event: 'load_certification.failed',
    errorClass: error instanceof Error ? error.name : 'UnknownError',
  }));
  process.exitCode = 1;
});
