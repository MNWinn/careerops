# Compatibility

## Runtime

| Component | Supported baseline | Notes |
| --- | --- | --- |
| Node.js | >= 22.5.0 | Required for built-in `node:sqlite`. Node 22.5–22.12 and 23.0–23.3 exposed it behind `--experimental-sqlite`; the packaged `careerops` wrapper adds that flag when needed. CI includes pinned 22.5.0 and 23.3.0 wrapper smoke coverage. |
| Module format | TypeScript compiled to native ESM | Source imports use NodeNext-compatible `.js` specifiers. |
| Ledger | Local SQLite via `node:sqlite` | No external database driver, service, telemetry endpoint, or cloud account. |
| Operating systems | macOS, Linux, and Windows with supported Node | Workspace permission requests are best-effort and follow platform filesystem semantics. |

Use the package binary (`careerops`) or `node dist/bin.js` from a clone. Directly invoking `dist/cli.js` on an early supported Node can miss the `node:sqlite` feature flag; the wrapper is the compatibility entrypoint.

## Sources, local index, and form review

| Source/workflow | Supported behavior | Not supported |
| --- | --- | --- |
| `sources available/list/add/disable/enable/remove` | Closed static registry of compiled first-party connectors; typed public identifiers/config versions and immutable local state/audit history; adding is local-only | npm/remote/WASM plugins, dynamic imports, user scripts, module paths, arbitrary URLs/templates, headers, cookies, proxies, secret values, background daemon by default |
| `--jobs <file>` | External local JSON array or `{ schemaVersion: 1, jobs: [...] }` with synthetic/public records; bundled `fixtures/jobs.synthetic.json` is the only repository exception | Git-worktree job files outside that synthetic fixture, implicit discovery, CSV, arbitrary web scraping |
| `research --greenhouse <token>` / configured Greenhouse | Documented default-port public `https://boards-api.greenhouse.io/v1/boards/<token>/jobs?content=true` GET; validated board token; no credentials/cookies; JSON-only 1 MB / 5,000-listing cap; configured view is strict verified-US and excludes explicit prospect posts; legacy one-off mode retains blocked public records for audit | Private APIs, board login, broad Greenhouse scraping, guessed tokens, prospect posts in configured indexing |
| `research --lever <site>` / configured Lever | Documented default-port public `https://api.lever.co/v0/postings/<site>?mode=json&skip=<n>&limit=<n>` GET (or explicit EU host); validated SITE; max 10 pages/1,000 listings; no credentials/cookies; strict `country === "US"` plus every non-empty, well-formed location independently verified US | Private APIs, browser CORS workaround, posting/application POST, arbitrary hosts/sites, full-text global Lever discovery |
| `research --usajobs ...` / configured USAJOBS | Official default-port `https://data.usajobs.gov/api/Search`; active-profile target-role + US-only minimized plan; explicit `WhoMayApply=Public`, `Fields=Min`, aggregate max-10-request/500-result budget; only fixed `CAREEROPS_USAJOBS_API_KEY`/`CAREEROPS_USAJOBS_EMAIL` runtime references; allowlisted/redacted public display snapshots with USAJOBS attribution/back-link | API-key argv/config/storage/logging, arbitrary env-secret references, profile identity/evidence/resume transmission, unattended secret-backed scheduler, country assumption from eligibility, closure inference from query results, standalone-feed redistribution |
| `research --all` | Explicit parallel-isolated refresh of enabled unique provider targets; immutable refresh/identity/observation/seen provenance; same content + normalized output + parser/policy/config revision produces a seen event; safe source failure/progress and partial-inventory warning; conservative output duplicate clusters retain all source provenance | Silent source failure, duplicate active target refreshes, closing a listing after failed/partial/query-scoped result, destructive merge/deletion of source snapshots |
| `research --context` | Read-only target roles, skills/preferences, locations/US constraints, and opaque profile version ID for agent planning | Name/email/identity, experience prose, evidence claims/sources, application answers, attachments, source path, raw profile JSON |
| `research --preview` | Local-only enabled-source selection plus minimized context and exact bounded USAJOBS role/US query plan before a refresh; does not read runtime values or call fetch | Automatic refresh/confirmation bypass, API-key/email value reads, arbitrary query text, hidden source selection |
| `apply --greenhouse <token> --job-id <id>` | Local lookup of an already-researched `greenhouse:<token>:<job-post-id>` snapshot; no network request | Lookup by `internal_job_id`, live-board fetch, ambiguous/guessed source identity |
| `greenhouse inspect` | Fixed documented public `GET /v1/boards/<token>/jobs/<id>?questions=true`; JSON-only 1 MB cap; private ledger-bound form snapshot; deterministic sensitivity gate | Cookies, authorization, redirects, arbitrary host/path/query, hidden form scraping |
| `greenhouse prepare` / `consent` / `status` | Local-only validated private artifacts; stable descriptor reads for data/attachments; foreground-TTY HMAC consent with short expiry; consent/attempt status metadata without raw answers; `submitted-unknown` is reconciliation-needed and never retried | Git-contained/symlinked/replaced data or attachments, sensitive/custom/localized/free-text/unknown form answers, raw answer persistence in SQLite/audit |
| `greenhouse send` | Explicit `--execute`/approval syntax is parsed then safely refused before reading private artifacts or making a POST | Greenhouse POST, employer API-key Basic Auth, proxy, browser state, retry, receipt claim |
| `apply <https-url>` | Public HTML/JSON/plain-text metadata retrieval with CIDR-aware safety limits, persisted-query redaction, and draft-limited fallback | Authentication, JavaScript execution, browser automation, private/internal/binary URLs |
| known job name | Exact/unambiguous normalized title or company + title among latest local snapshots | Guessing through ambiguity or fuzzy selection; fuzzy results are suggestions only |

Greenhouse references: [Job Board API](https://developers.greenhouse.io/job-board.html). Lever reference: [Postings API publisher README](https://github.com/lever/postings-api/blob/master/README.md). USAJOBS references: [Search API](https://developer.usajobs.gov/api-reference/get-api-search), [authentication](https://developer.usajobs.gov/guides/authentication), and [rate limits](https://developer.usajobs.gov/guides/rate-limiting). Provider/employer terms can change; validate the intended use before operating a multi-source index.

## Agent discovery

- Canonical portable skills: `skills/setup/SKILL.md`, `skills/research/SKILL.md`, `skills/apply/SKILL.md`.
- Claude Code discovery copies: `.claude/skills/<name>/SKILL.md` (included in published packages).
- Codex-compatible discovery copies: `.agents/skills/<name>/SKILL.md` (included in published packages).
- `npm run check:skills` validates matching skill-directory metadata, manifests, and exact generated copies; `npm run sync:skills` removes stale managed copies.

Claude Code invocation is `/setup`, `/research`, `/apply <url-or-name>`. Codex uses `$setup`, `$research`, `$apply <url-or-name>` references. There is no claim that Codex supports slash syntax. CLI invocation works independently of an agent host.
