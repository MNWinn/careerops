# CareerOps

**CareerOps** is an Apache-2.0-licensed, local-first, US-only job-search toolkit. It keeps a versioned profile, evidence cards, job snapshots, match explanations, and review packets in an explicitly chosen local workspace backed by Node's built-in `node:sqlite`—not in this repository and not in a cloud database.

> **Safety boundary:** CareerOps does not collect credentials, send telemetry, automate browser logins, bypass CAPTCHA/MFA, autofill forms, or submit applications. It only prepares artifacts for human review. Autofill and submission are intentionally deferred; any future feature must require explicit per-application consent.

## Implemented now

- `careerops setup`: validates a JSON profile and appends an immutable profile version, evidence cards, preferences, and constraints to an external SQLite ledger.
- `careerops research`: accepts a local synthetic/public JSON file or **only** Greenhouse's public board API; normalizes roles, enforces US-only hard constraints, writes snapshots/matches, and gives transparent 0–100 scores with confidence and evidence gaps.
- `careerops apply <url-or-name>`: resolves a safe public URL or one unambiguous prior role, archives the snapshot, and writes review-only Markdown and JSON packets outside the checkout.
- Portable agent skills under `skills/`, with generated direct-discovery copies under `.claude/skills/` and `.agents/skills/`. They guide a conversational profile intake, supported-source research, and evidence-grounded application-material drafts while the CLI remains the deterministic local ledger.

## Deliberately not implemented

- General job-board scraping, private APIs, credentials, cookies, or browser login flows.
- CAPTCHA/MFA bypasses, browser automation, application autofill, or application submission.
- Non-US matching, cloud sync, external databases, telemetry, or ranking claims that cannot be explained from local evidence.

## Requirements

- Node.js **>= 22.5.0**. CareerOps uses `node:sqlite`; early Node releases that exposed it behind an experimental flag are handled by the `careerops` binary wrapper.
- npm (for development installation).
- An external workspace path outside **every Git work tree**. CareerOps rejects repository-contained and symlinked workspaces.

## Quick start

Clone/install, then build:

```sh
npm install
npm run build
```

Choose a path **outside every Git work tree**. This demo uses only the two bundled fabricated fixture files, which are the sole in-checkout input exception:

```sh
export CAREEROPS_WORKSPACE="$HOME/careerops-demo-workspace"

# From this clone, use the built CLI entrypoint directly.
node dist/bin.js setup --workspace "$CAREEROPS_WORKSPACE" --profile fixtures/profile.synthetic.json
node dist/bin.js research --workspace "$CAREEROPS_WORKSPACE" --jobs fixtures/jobs.synthetic.json --json

# "Platform Engineer" is intentionally ambiguous in the fixture;
# include the company for a reviewable name resolution.
node dist/bin.js apply "Northstar Systems Platform Engineer" --workspace "$CAREEROPS_WORKSPACE"
```

When CareerOps is installed so its package binary is on `PATH`, the equivalent `careerops` CLI invocation is:

```sh
careerops setup --workspace "$CAREEROPS_WORKSPACE" --profile /path/to/profile.json
careerops research --workspace "$CAREEROPS_WORKSPACE" --jobs /path/to/public-or-synthetic-jobs.json
careerops apply "Company Name Role Title" --workspace "$CAREEROPS_WORKSPACE"
```

`node dist/bin.js` remains the clone-friendly CLI fallback.

The final command creates these **only in the external workspace**:

```text
careerops.sqlite
packets/packet_<id>.md
packets/packet_<id>.json
archives/jobs/packet_<id>-job_<id>.json
```

`fixtures/profile.synthetic.json` and `fixtures/jobs.synthetic.json` are fabricated examples. Do not put a real profile or workspace under this repository.

## Commands

### `setup`

```sh
careerops setup --workspace /absolute/external/path --profile /path/to/profile.json [--json]
```

The profile format is strict and versioned. At a minimum it contains a name, target roles, skills, source-backed evidence cards, preferences, and a US-only constraint:

```json
{
  "schemaVersion": 1,
  "identity": { "fullName": "Example Person" },
  "target": { "roles": ["Platform Engineer"], "locations": ["Washington"] },
  "skills": ["TypeScript", "Node.js"],
  "experience": [],
  "evidence": [
    {
      "claim": "Built and documented a TypeScript service deployment workflow.",
      "source": "Portfolio case study: Service Delivery",
      "tags": ["TypeScript", "Node.js"]
    }
  ],
  "preferences": {
    "remote": "preferred",
    "employmentTypes": ["full-time"],
    "minimumSalaryUsd": 120000
  },
  "constraints": {
    "usOnly": true,
    "workAuthorization": "authorized-us",
    "allowedStates": ["Washington"]
  }
}
```

Each import appends an immutable version rather than editing prior history. The newest version becomes active. Real `--profile` files must live outside a Git work tree; only `fixtures/profile.synthetic.json` is accepted from this checkout. SQLite triggers also prevent updates/deletes of profile versions, evidence cards, and job snapshots through the CareerOps ledger.

### `research`

```sh
careerops research --workspace /absolute/external/path --jobs /path/to/jobs.json
careerops research --workspace /absolute/external/path --greenhouse public-board-token
```

`--jobs` accepts a JSON array or `{ "schemaVersion": 1, "jobs": [...] }` with title/company plus optional description, skills, location, country, work mode, employment type, sponsorship policy, salary floor, and URL. It is intended for synthetic or public data. Real job files must live outside a Git work tree; only `fixtures/jobs.synthetic.json` is accepted from this checkout.

`--greenhouse` calls only this public endpoint:

```text
https://boards-api.greenhouse.io/v1/boards/<board-token>/jobs?content=true
```

It does not claim support for broad scraping or any private board API. Failed public-board requests return a clear error without asking for credentials.

Scores are deterministic and explainable:

| Component | Maximum |
| --- | ---: |
| Target-role alignment | 30 |
| Explicit skill overlap | 35 |
| US/location compatibility | 15 |
| Stated preferences | 10 |
| Work authorization / sponsorship | 10 |

A clearly non-US or unknown-US role, a disallowed state, or explicitly unavailable required sponsorship is a hard blocker: it is saved for auditability but shown as `blocked` with score `0`. Allowed-state checks use exact canonical US postal codes/full state names; ambiguous or unstated job regions do not pass the constraint. The output also lists matched evidence, missing/unproven evidence, source type, freshness, fetch time, and confidence (`high`, `medium`, or `low`). Confidence describes the completeness of the local source/evidence inputs—not the probability of receiving an offer or a legal eligibility determination. Use `--json` for the complete machine-readable report.

### `apply`

```sh
careerops apply "Company Name Role Title" --workspace /absolute/external/path
careerops apply "https://public.example/jobs/123" --workspace /absolute/external/path --json
```

A prior title/name must match **exactly** one latest known snapshot. Partial names are never selected; CareerOps can show non-selected suggestions. If more than one exact name matches, it prints candidates and refuses to guess. A URL is limited to public `http(s)` retrieval with credential-free requests, redirect limits, response-size/time limits, HTML/JSON/plain-text allowlisting, and local/private-network screening (including IPv4-mapped IPv6 and the full IPv6 link-local range). Unsupported binary content returns a clear error instead of a packet. Safe source URLs retain only a small job-routing query allowlist; unknown query parameters are not persisted. CareerOps never executes page JavaScript.

For a URL without extractable detailed role content, CareerOps still makes a **draft-limited** packet. The packet explicitly says it did not infer qualifications, requirements, salary, or candidate claims. All packets are review-only and include their source freshness, scoring explanation, source-backed evidence cards, archive location, and no-submit status.

## Agent-skill invocation

Canonical skills live in `skills/{setup,research,apply}/SKILL.md` and declare matching `setup`, `research`, and `apply` names. Run `npm run sync:skills` after changing one; it validates those manifests, copies exact canonical text to `.claude/skills/` and `.agents/skills/`, and removes stale managed copies. The copies contain no host-specific business logic.

Use the host's discovery syntax as follows:

- **Claude Code:** `/setup`, `/research`, `/apply <url-or-name>`
- **Codex:** `$setup`, `$research`, `$apply <url-or-name>`
- **CLI fallback:** `careerops setup ...`, `careerops research ...`, `careerops apply <url-or-name> ...`

Codex invocation is intentionally documented with `$` references; CareerOps does **not** promise slash-command syntax in Codex.

### What the agent skills add

The CLI deliberately does not call a model. In either compatible agent host, the shared skills add the workflow layer:

- **Setup** conducts a minimal, privacy-conscious intake, summarizes the proposed profile for approval, and writes the approved JSON outside Git before importing it.
- **Research** works with user-approved external job data or a public Greenhouse board token, then explains the persisted match ratings. It is not a general internet job crawler in this release.
- **Apply** makes the auditable packet first. It may then help draft a tailored résumé bullet plan, cover-letter outline, or answer plan only from cited evidence and the reviewed profile; those are always drafts for user review.

Neither the skills nor the CLI submit applications, collect credentials, or perform browser automation in this release.

## Data handling and threat model

Read [DATA_HANDLING.md](DATA_HANDLING.md) before importing a real profile. See [docs/threat-model.md](docs/threat-model.md) for boundaries and residual risks, and [docs/compatibility.md](docs/compatibility.md) for runtime/tool support.

At a glance:

- Personal profile data, evidence, packets, audits, and SQLite WAL files stay in the explicit external workspace.
- No analytics, telemetry, credential prompts, or cloud storage exist in this MVP.
- A public URL or Greenhouse token causes a user-requested network request only; the resulting source snapshot is stored locally.
- Source information can change. The ledger preserves fetch time, source type, freshness classification, content hash, and archived snapshot for review.

## Development

```sh
npm run sync:skills
npm run check
```

`npm run verify:fixtures` runs help, setup, research, and apply against synthetic data in a temporary external workspace. It does not leave user data in a Git work tree.

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [AGENTS.md](AGENTS.md), and [CLAUDE.md](CLAUDE.md) for project guidance.

## License

Copyright 2025 CareerOps contributors.

Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE).
