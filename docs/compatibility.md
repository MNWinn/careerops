# Compatibility

## Runtime

| Component | Supported baseline | Notes |
| --- | --- | --- |
| Node.js | >= 22.5.0 | Required for built-in `node:sqlite`. Node 22.5–22.12 and 23.0–23.3 exposed it behind `--experimental-sqlite`; the packaged `careerops` wrapper adds that flag when needed. CI includes pinned 22.5.0 and 23.3.0 wrapper smoke coverage. |
| Module format | TypeScript compiled to native ESM | Source imports use NodeNext-compatible `.js` specifiers. |
| Ledger | Local SQLite via `node:sqlite` | No external database driver, service, telemetry endpoint, or cloud account. |
| Operating systems | macOS, Linux, and Windows with supported Node | Workspace permission requests are best-effort and follow platform filesystem semantics. |

Use the package binary (`careerops`) or `node dist/bin.js` from a clone. Directly invoking `dist/cli.js` on an early supported Node can miss the `node:sqlite` feature flag; the wrapper is the compatibility entrypoint.

## Sources and form review

| Source/workflow | Supported behavior | Not supported |
| --- | --- | --- |
| `--jobs <file>` | External local JSON array or `{ schemaVersion: 1, jobs: [...] }` with synthetic/public records; bundled `fixtures/jobs.synthetic.json` is the only repository exception | Git-worktree job files outside that synthetic fixture, implicit discovery, CSV, arbitrary web scraping |
| `research --greenhouse <token>` | Documented public `https://boards-api.greenhouse.io/v1/boards/<token>/jobs?content=true` GET; validated board token; no credentials/cookies; JSON-only 1 MB response cap | Private APIs, board login, broad Greenhouse scraping, guessed tokens |
| `apply --greenhouse <token> --job-id <id>` | Local lookup of an already-researched `greenhouse:<token>:<job-post-id>` snapshot; no network request | Lookup by `internal_job_id`, live-board fetch, ambiguous/guessed source identity |
| `greenhouse inspect` | Fixed documented public `GET /v1/boards/<token>/jobs/<id>?questions=true`; JSON-only 1 MB cap; private ledger-bound form snapshot; deterministic sensitivity gate | Cookies, authorization, redirects, arbitrary host/path/query, hidden form scraping |
| `greenhouse prepare` / `consent` / `status` | Local-only validated private artifacts; stable descriptor reads for data/attachments; foreground-TTY HMAC consent with short expiry; consent/attempt status metadata without raw answers; `submitted-unknown` is reconciliation-needed and never retried | Git-contained/symlinked/replaced data or attachments, sensitive/custom/localized/free-text/unknown form answers, raw answer persistence in SQLite/audit |
| `greenhouse send` | Explicit `--execute`/approval syntax is parsed then safely refused before reading private artifacts or making a POST | Greenhouse POST, employer API-key Basic Auth, proxy, environment secret, browser state, retry, receipt claim |
| `apply <https-url>` | Public HTML/JSON/plain-text metadata retrieval with CIDR-aware safety limits, persisted-query redaction, and draft-limited fallback | Authentication, JavaScript execution, browser automation, private/internal/binary URLs |
| known job name | Exact/unambiguous normalized title or company + title among latest local snapshots | Guessing through ambiguity or fuzzy selection; fuzzy results are suggestions only |

Greenhouse's official [Job Board docs](https://developers.greenhouse.io/job-board.html#submit-an-application) document an employer-owned API key for POST. CareerOps has no candidate-safe credential-free submission support.

## Agent discovery

- Canonical portable skills: `skills/setup/SKILL.md`, `skills/research/SKILL.md`, `skills/apply/SKILL.md`.
- Claude Code discovery copies: `.claude/skills/<name>/SKILL.md`.
- Codex-compatible discovery copies: `.agents/skills/<name>/SKILL.md`.
- `npm run check:skills` validates matching skill-directory metadata, manifests, and exact generated copies; `npm run sync:skills` removes stale managed copies.

Claude Code invocation is `/setup`, `/research`, `/apply <url-or-name>`. Codex uses `$setup`, `$research`, `$apply <url-or-name>` references. There is no claim that Codex supports slash syntax. CLI invocation works independently of an agent host.
