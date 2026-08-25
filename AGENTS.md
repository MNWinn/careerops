# AGENTS.md

## Project intent

CareerOps is a local-first TypeScript ESM CLI for US-only job-search organization. It is not an application bot. Preserve these non-negotiable boundaries:

- `setup`, `sources`, `research`, `apply`, and `greenhouse` require an explicit `--workspace` outside every Git work tree.
- Real `--profile`, `--jobs`, Greenhouse `--data`, and attachment inputs must also be outside Git work trees; only the bundled synthetic fixture pair is allowed in this checkout.
- Never write user PII, SQLite ledgers, packets, archives, profiles, credentials, or job-seeker work into any repository.
- Use Node's built-in `node:sqlite`; do not add an external database or cloud service.
- No telemetry, employer-credential collection, browser login automation, CAPTCHA/MFA bypass, autofill, private provider endpoint, arbitrary connector/plugin execution, or Greenhouse POST. Greenhouse's documented POST needs an employer key; do not add an API-key, proxy, cookie, environment-secret, or browser-state workaround. The narrow USAJOBS exception may read a user-owned key and registered email only from the fixed `CAREEROPS_USAJOBS_API_KEY` and `CAREEROPS_USAJOBS_EMAIL` references during an explicit official Search API request; never accept values or arbitrary env references via argv/chat/config, persist/log/return them, or create an unattended refresh process.
- The supported Greenhouse extension is public form inspection plus local-only, consent-bound manifest review. It must fail closed for sensitive/custom questions and never claim an application was sent.

## Code map

- `src/validation.ts`: strict portable profile/job input validation.
- `src/workspace.ts`: Git-worktree-external workspace and input-file enforcement.
- `src/ledger.ts`: append-oriented SQLite schema, immutable triggers, and audit events.
- `src/connectors/`: closed static first-party connector registry, fixed public GET routes, Greenhouse/Lever/USAJOBS adapters, and host-owned bounded transport.
- `src/job-normalization.ts`, `src/jobs.ts`, `src/location.ts`, `src/url-ingest.ts`, `src/url-safety.ts`: canonical location handling plus safe public URL/source normalization; `jobs.ts` retains compatibility re-exports.
- `src/sources.ts`, `src/research-context.ts`, `src/research.ts`: immutable local source/index vocabulary, minimized profile context, connector dispatch, refresh isolation, provenance, and deterministic matching.
- `src/matching.ts`: deterministic 0–100 scoring with exact state blockers/evidence explanations.
- `src/apply.ts`: review packet and archive creation, including local Greenhouse snapshot selection.
- `src/greenhouse-submission.ts`, `src/submission-types.ts`: fixed public form GET, strict local form/data/consent artifacts, and the deliberate Greenhouse POST capability gate.
- `skills/`: canonical agent skills. Generated copies belong in `.claude/skills/` and `.agents/skills/` only via `npm run sync:skills`.

## Before changing code

1. Read the affected domain type and existing contract tests.
2. Keep source freshness, source metadata, and audit records meaningful.
3. Add/update synthetic fixtures and focused tests; never use real applicant, attachment, API key, registered email, or employer-private data. Mock every Greenhouse, Lever, and USAJOBS request.
4. Keep submission audits privacy-minimized: no answers, contact data, filenames, paths, secrets, raw hashes, headers, or response bodies.
5. Run `npm run sync:skills` and `npm run check` when relevant; `check` includes skills, lint, typecheck, tests, and fixture verification. Connector changes also need mocked-fetch, no-secret, source-failure, unchanged-refresh, and provenance coverage.
6. Inspect `git diff --check` and `git status --short`. Do not commit, push, publish, create a remote, or delete a user workspace unless explicitly asked.

## Agent integration

Claude Code discovers `/setup`, `/research`, and `/apply <url-or-name>` via the generated skill paths. Codex uses `$setup`, `$research`, and `$apply <url-or-name>` references; do not assert Codex slash-command support. The portable CLI remains the fallback.
