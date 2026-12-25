# Dependency triage (P1 #20)

Last reviewed: 2026-12-25. Baseline: `npm audit` at 35 findings
(3 critical, 16 high, 16 moderate). After this slice: 4 high, all in the
dev-only Jest/jsdom chain; no production runtime dependency is flagged.

## Applied upgrades

- `npm audit fix` within existing semver ranges (no `--force`): resolved the
  criticals and most highs/moderates — including Next.js 16.4.1 → 16.5.3
  (also clears the `next build` security advisory stop), Mongoose 9.13.6,
  Axios 1.23, and refreshed transitive chains (glob, js-yaml, qs, semver,
  protobufjs, brace-expansion, cross-spawn, follow-redirects, source-map-js).
- `@huggingface/transformers` 3.8.1 → 4.3.2 (major). Verified with
  `npm run test:classifier` (8/8, real local ONNX) and the AI jest suites.
  This also clears the flagged `sharp` chain.
- ExcelJS kept at 4.4.0 with npm `overrides` for its nested `unzipper`
  (^0.12.5, fixes Zip Slip GHSA-2756-j7rr-9464) and `uuid` (^11.1.1, fixes
  GHSA-w5hq-g745-h8pq). ExcelJS and `unzipper` are devDependencies used only
  by the offline UCI import script. The streaming `WorkbookReader` is typed
  locally in that script.
- `playwright-core` was added in P1 #18 for the browser certification script
  (system Chrome, no browser download).

## Evaluated and rejected

- **Jest 30 stack** (`jest@30`, `jest-environment-jsdom@30`,
  `@types/jest@30`): evaluated and reverted. It grew the audit surface from
  4 to 22 findings (new glob/minimatch/moderate chain through Jest 30) while
  the jsdom/parse5 highs remained, because Jest 30 still resolves jsdom 26
  with parse5 7. The Jest 29 stack is retained until the ecosystem ships a
  jsdom/parse5 combination that is both patched and compatible.

## Remaining findings (accepted, documented)

4 high, all dev-only and reachable only through the test environment chain
`@types/jsdom` / `jest-environment-jsdom@29` → `jsdom` → `parse5`:

- Not installed in production builds (`next build` output excludes Jest and
  jsdom), not reachable from runtime code paths.
- Mitigation until the Jest/jsdom ecosystem catch-up: CI installs with
  `npm ci`, tests run in ephemeral runners, and this residual is re-triaged
  whenever Jest or jsdom majors move.

## Release gate

`npm run verify` = typecheck + full Jest suite + classifier regression +
production build. CI (`.github/workflows/verify.yml`) runs that gate plus a
now-required (non-advisory) `npm run lint` job on current
`actions/checkout@v4` / `actions/setup-node@v4` runtimes with Node 24.
Lint is clean repo-wide (0 problems) without weakening rules; the former
`continue-on-error` exception was removed in this slice.
