/**
 * Real-browser (Chromium) certification for the public surfaces that do not
 * require a Clerk session: landing keyboard access, mobile layout, the
 * sign-in form, the public tracking error state, and the liveness probe.
 *
 * Authenticated dialogs/forms/pagination/retry flows are covered by the
 * jsdom component suites (AppShell accessibility, stock-ledger retry,
 * product-page errors); this script intentionally does not impersonate a
 * signed-in user.
 *
 * Usage: start the app (`npm run build && npm run start -- -p 3217`), then:
 *   npm run browser:certification -- --url=http://127.0.0.1:3217
 */
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length).trim() || undefined;
}

interface Check {
  name: string;
  passed: boolean;
  detail: string;
}

function chromeExecutable(): string | undefined {
  const envPath = process.env.CHROME_PATH?.trim();
  if (envPath) return envPath;
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

async function main(): Promise<void> {
  const baseUrl = (arg('url') ?? process.env.BROWSER_CERT_BASE_URL?.trim() ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
  const screenshotDir = arg('screenshot-dir');
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
  const checks: Check[] = [];
  const record = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });

  const executablePath = chromeExecutable();
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      const response = await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      record('desktop-home-loads', response?.ok() === true, `status ${response?.status() ?? 'none'}`);
      const heading = page.getByRole('heading').first();
      record('desktop-home-heading', await heading.isVisible().catch(() => false), 'first heading visible');

      const focusLabels: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        await page.keyboard.press('Tab');
        const label = await page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          return el ? `${el.tagName}:${el.getAttribute('aria-label') || el.textContent?.trim().slice(0, 40) || ''}` : '';
        });
        if (label) focusLabels.push(label);
      }
      record('desktop-home-keyboard-focus', focusLabels.length > 0, focusLabels.join(' | ') || 'no focusable element reached');
      const overflowDesktop = await page.evaluate(() =>
        document.documentElement.scrollWidth <= window.innerWidth + 1);
      record('desktop-no-horizontal-overflow', overflowDesktop, 'scrollWidth fits viewport');
      if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'desktop-home.png'), fullPage: true });
    } catch (error) {
      record('desktop-home', false, error instanceof Error ? error.name : 'UnknownError');
    } finally {
      await page.close();
    }

    const mobile = await browser.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      await mobile.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      const fits = await mobile.evaluate(() =>
        document.documentElement.scrollWidth <= window.innerWidth + 1);
      record('mobile-no-horizontal-overflow', fits, '390px viewport fits content');
      const signIn = mobile.locator('a, button').filter({ hasText: /sign in/i }).first();
      if (await signIn.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true).catch(() => false)) {
        await mobile.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined);
        await signIn.tap();
        const navigated = await mobile.waitForURL(/\/sign-in/, { timeout: 10_000 })
          .then(() => true)
          .catch(() => false);
        record('mobile-signin-navigation', navigated, mobile.url().replace(/^https?:\/\/[^/]+/, ''));
      } else {
        record('mobile-signin-navigation', false, 'no visible sign-in link');
      }
      if (screenshotDir) await mobile.screenshot({ path: join(screenshotDir, 'mobile-home.png'), fullPage: true });
    } catch (error) {
      record('mobile-home', false, error instanceof Error ? error.name : 'UnknownError');
    } finally {
      await mobile.close();
    }

    const tracking = await browser.newPage({ viewport: { width: 390, height: 844 } });
    try {
      await tracking.goto(`${baseUrl}/track-order/invalid-certification-token`, {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      });
      const visible = await tracking.getByRole('button', { name: /go back/i })
        .waitFor({ state: 'visible', timeout: 15_000 })
        .then(async () => /error loading order|order not found/i.test(await tracking.locator('body').innerText()))
        .catch(() => false);
      record('tracking-error-state', visible, 'invalid token shows an explicit error state');
      const back = tracking.getByRole('button', { name: /go back/i });
      const focusable = await back.evaluate((el) => {
        (el as HTMLElement).focus();
        return document.activeElement === el;
      }).catch(() => false);
      record('tracking-error-action-focusable', focusable, 'Go Back button receives focus');
    } catch (error) {
      record('tracking-error-state', false, error instanceof Error ? error.name : 'UnknownError');
    } finally {
      await tracking.close();
    }

    const signInPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    try {
      await signInPage.goto(`${baseUrl}/sign-in`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      const formControl = signInPage.locator('input:visible, button:visible').first();
      const visible = await formControl.waitFor({ state: 'visible', timeout: 15_000 })
        .then(() => true)
        .catch(() => false);
      record('sign-in-form-controls', visible, 'a sign-in input/submit is visible');
    } catch (error) {
      record('sign-in-form-controls', false, error instanceof Error ? error.name : 'UnknownError');
    } finally {
      await signInPage.close();
    }

    const health = await fetch(`${baseUrl}/api/health/live`, { signal: AbortSignal.timeout(5000) })
      .then((response) => ({ ok: response.ok, status: response.status }))
      .catch(() => ({ ok: false, status: 0 }));
    record('health-live-endpoint', health.ok, `status ${health.status}`);
  } finally {
    await browser.close();
  }

  const passed = checks.every((check) => check.passed);
  process.stdout.write(`${JSON.stringify({
    generatedAt: new Date().toISOString(),
    mode: 'real-browser-public-surfaces',
    passed,
    claimBoundary:
      'Public pages only (no signed-in session). Authenticated dialog/form/pagination/retry ' +
      'flows are certified by the jsdom component suites, not this script.',
    checks,
  }, null, 2)}\n`);
  if (!passed) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(JSON.stringify({
    event: 'browser_certification.failed',
    errorClass: error instanceof Error ? error.name : 'UnknownError',
  }));
  process.exitCode = 1;
});
