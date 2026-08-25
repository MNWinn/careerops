# Compatibility

## Runtime

| Component | Supported baseline | Notes |
| --- | --- | --- |
| Node.js | >= 22.5.0 | Required for built-in `node:sqlite`. Node 22.5–22.12 and 23.0–23.3 exposed it behind `--experimental-sqlite`; the packaged `careerops` wrapper adds that flag when needed. CI includes pinned 22.5.0 and 23.3.0 wrapper smoke coverage. |
| Module format | TypeScript compiled to native ESM | Source imports use NodeNext-compatible `.js` specifiers. |
| Ledger | Local SQLite via `node:sqlite` | No external database driver, service, or cloud account. |
| Operating systems | macOS, Linux, and Windows with supported Node | Workspace permission requests are best-effort and follow platform filesystem semantics. |

Use the package binary (`careerops`) or `node dist/bin.js` from a clone. Directly invoking `dist/cli.js` on an older supported Node can miss the early `node:sqlite` feature flag; the wrapper is the compatibility entrypoint.

## Sources

| Source | Supported behavior | Not supported |
| --- | --- | --- |
| `--jobs <file>` | External local JSON array or `{ schemaVersion: 1, jobs: [...] }` with synthetic/public records; bundled `fixtures/jobs.synthetic.json` is the only repository exception | Git-worktree job files outside that synthetic fixture, implicit discovery, CSV, arbitrary web scraping |
| `--greenhouse <token>` | Greenhouse public board endpoint `boards-api.greenhouse.io/v1/boards/<token>/jobs?content=true` | Private APIs, cookies, credentials, board login, broad Greenhouse scraping |
| `apply <https-url>` | Public HTML/JSON/plain-text metadata retrieval with CIDR-aware safety limits, persisted-query redaction, and draft-limited fallback | Authentication, JavaScript execution, browser automation, private/internal/binary URLs |
| known job name | Exact/unambiguous normalized title or company + title among latest local snapshots | Guessing through ambiguity or fuzzy selection; fuzzy results are suggestions only |

## Agent discovery

- Canonical portable skills: `skills/setup/SKILL.md`, `skills/research/SKILL.md`, `skills/apply/SKILL.md`.
- Claude Code discovery copies: `.claude/skills/<name>/SKILL.md`.
- Codex-compatible discovery copies: `.agents/skills/<name>/SKILL.md`.
- `npm run check:skills` validates matching skill-directory metadata, manifests, and exact generated copies; `npm run sync:skills` removes stale managed copies.

Claude Code invocation is `/setup`, `/research`, `/apply <url-or-name>`. Codex uses `$setup`, `$research`, `$apply <url-or-name>` references. There is no claim that Codex supports slash syntax. CLI invocation works independently of an agent host.
