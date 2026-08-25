# CareerOps

**CareerOps** is an Apache-2.0-licensed, local-first, US-only job-search toolkit. It keeps versioned profiles, evidence cards, job snapshots, match explanations, review packets, and limited Greenhouse form-review artifacts in an explicitly chosen local workspace backed by Node's built-in `node:sqlite`—not in this repository and not in a cloud database.

> **Safety boundary:** CareerOps never collects Greenhouse or employer credentials, sends telemetry, automates a browser login, bypasses CAPTCHA/MFA, or calls a private/provider-arbitrary endpoint. It can inspect Greenhouse's public application schema and freeze a local, consent-bound manifest. It **does not send a Greenhouse application**: the documented Greenhouse POST requires an employer-owned Job Board API key, which CareerOps deliberately does not accept or use.

## Requirements

- Node.js **>= 22.5.0**. CareerOps uses `node:sqlite`; the package wrapper handles early supported releases that need `--experimental-sqlite`.
- npm (for development installation).
- An external workspace path outside **every Git work tree**. CareerOps rejects repository-contained, symlinked, and nested-Git workspace paths.

## Quick start

Clone/install, then build:

```sh
npm ci
npm run build
```

Choose a path **outside every Git work tree**. This demo uses only the two bundled fabricated fixture files, which are the sole in-checkout input exception:

```sh
export CAREEROPS_WORKSPACE="$HOME/careerops-demo-workspace"

node dist/bin.js setup --workspace "$CAREEROPS_WORKSPACE" --profile fixtures/profile.synthetic.json
node dist/bin.js research --workspace "$CAREEROPS_WORKSPACE" --jobs fixtures/jobs.synthetic.json --json

# "Platform Engineer" is intentionally ambiguous in the fixture.
node dist/bin.js apply "Northstar Systems Platform Engineer" --workspace "$CAREEROPS_WORKSPACE"
```

When CareerOps is installed so its package binary is on `PATH`, replace `node dist/bin.js` with `careerops`. The final command creates these review-packet files **only in the external workspace**:

```text
careerops.sqlite
packets/packet_<id>.md
packets/packet_<id>.json
archives/jobs/packet_<id>-job_<id>.json
```

Every workspace also owns initially empty `submissions/forms/`, `submissions/manifests/`, and `submissions/consents/` directories. The Greenhouse review subflow creates `form_<id>.json`, `manifest_<id>.json`, and `consent_<id>.json` there only after its corresponding `inspect`, `prepare`, or `consent` step. Directories are requested with `0700` permissions and private files with `0600` permissions where the platform permits. `fixtures/profile.synthetic.json` and `fixtures/jobs.synthetic.json` are fabricated examples; never put real profile or application data under this repository.

## Commands

### `setup`

```sh
careerops setup --workspace /absolute/external/path --profile /path/to/profile.json [--json]
```

The profile format is strict and versioned. It contains a name, target roles, skills, source-backed evidence cards, preferences, and a US-only constraint. Each import appends an immutable version rather than editing prior history. The newest version becomes active. Real `--profile` files must live outside a Git work tree; only `fixtures/profile.synthetic.json` is accepted from this checkout.

### `research`

```sh
careerops research --workspace /absolute/external/path --jobs /path/to/jobs.json
careerops research --workspace /absolute/external/path --greenhouse public-board-token
```

`--jobs` accepts a JSON array or `{ "schemaVersion": 1, "jobs": [...] }` with title/company plus optional public role details. Real job files must live outside a Git work tree; only `fixtures/jobs.synthetic.json` is accepted from this checkout.

`--greenhouse` calls only this documented public endpoint, without credentials or cookies. It rejects redirects, non-JSON replies, and public-board responses over 1 MB:

```text
https://boards-api.greenhouse.io/v1/boards/<board-token>/jobs?content=true
```

It stores the original public job records as immutable snapshots. Scores are deterministic and explainable:

| Component | Maximum |
| --- | ---: |
| Target-role alignment | 30 |
| Explicit skill overlap | 35 |
| US/location compatibility | 15 |
| Stated preferences | 10 |
| Work authorization / sponsorship | 10 |

A clearly non-US or unknown-US role, a disallowed state, or explicitly unavailable required sponsorship is a hard blocker: it is saved for auditability but shown as `blocked` with score `0`.

### `apply`

```sh
careerops apply "Company Name Role Title" --workspace /absolute/external/path
careerops apply "https://public.example/jobs/123" --workspace /absolute/external/path --json
careerops apply --greenhouse public-board-token --job-id 123456 --workspace /absolute/external/path
```

A title/name must exactly match one latest local snapshot. A URL is limited to public `http(s)` retrieval with credential-free requests, redirect/time/size limits, content-type allowlisting, and local/private-network screening. A URL with insufficient role detail creates a clearly draft-limited packet rather than invented claims.

The Greenhouse selector is local-only: it resolves the established `greenhouse:<board-token>:<job-post-id>` source key and never fetches. Run `research --greenhouse` first. The ID is the public **job-post ID**, not Greenhouse's `internal_job_id`.

Every packet is review-only. It records source freshness, scoring explanation, source-backed evidence, archive location, and a no-submit status.

### `greenhouse`

The optional Greenhouse subflow starts from an existing eligible US-only packet made from a researched Greenhouse snapshot:

```sh
careerops greenhouse inspect --workspace /absolute/external/path --packet packet_<id> --json
careerops greenhouse prepare --workspace /absolute/external/path --form form_<id> --data /absolute/external/application-data.json --json
careerops greenhouse consent --workspace /absolute/external/path --manifest manifest_<id> \
  --expires-in 10m \
  --approval "I APPROVE ONE GREENHOUSE APPLICATION FOR manifest_<id>"
careerops greenhouse status --workspace /absolute/external/path --consent consent_<id> --json
# A future durable attempt can be reviewed without opening private artifacts:
careerops greenhouse status --workspace /absolute/external/path --attempt attempt_<id> --json
```

`inspect` makes one user-requested, anonymous public GET (with no credentials or cookies). It rejects redirects, non-JSON replies, and responses over 1 MB:

```text
https://boards-api.greenhouse.io/v1/boards/<board-token>/jobs/<job-post-id>?questions=true
```

It first confirms the current public detail still matches the reviewed packet title and, when both responses provide it, text-only job content. It then stores the returned public schema in a private, ledger-bound form artifact, hashes the schema and all returned public job detail (including any pay ranges), records deterministic sensitivity-policy version 2, and reports only field IDs/types/counts to the terminal. It fails closed to manual handling for Greenhouse `compliance`, demographic/data-compliance sections, location/geocoding, EEO-like labels, medical/accommodation, government-ID/identity, criminal/background prompts, missing/unknown form properties, unknown question-bearing sections, localized/unrecognized labels, custom questions, unknown types, or required free text. Labels and answers are not put in audit events.

For a form classified `preparable`, write application data outside Git using this narrow schema. The values below are examples only:

```json
{
  "schemaVersion": 1,
  "answers": {
    "first_name": "Example",
    "last_name": "Candidate",
    "email": "example.candidate@example.test",
    "phone": "555-0100"
  },
  "attachments": {
    "resume": "/absolute/external/resume.pdf"
  }
}
```

`prepare` validates required standard non-sensitive fields locally and accepts only `resume`/`cover_letter` attachments with a non-empty `pdf`, `doc`, `docx`, `txt`, or `rtf` payload. It opens inputs through stable regular-file descriptors, rejects Git-contained, symlinked, replaced, oversized, or malformed private inputs, and records attachment paths, sanitized filenames, sizes, and hashes in the private manifest. Raw answers are copied only into that `0600` manifest; attachment bytes remain in the user-controlled external file and are size/hash revalidated through a bounded descriptor read before local multipart construction. Neither raw answers, paths, filenames, file contents, nor full hashes enter SQLite, audit events, JSON output, or the checkout. SQLite stores only opaque HMAC references, counts, immutable IDs, and status metadata.

`consent` requires an exact approval statement and an interactive terminal. It writes a short-lived HMAC-signed artifact bound to the packet hash/job snapshot, form-schema and public-job-detail hashes, profile fingerprint, data/request fingerprints, documented POST destination, manifest ID, timestamp, expiry, and nonce. A changed artifact, form, packet, profile binding, data hash, endpoint, or signature does not validate. The ledger also has immutable consent/attempt/outcome records and unique consent/target reservation support for a future documented candidate-safe provider contract.

`greenhouse status --attempt` reports only the immutable attempt/outcome state and HTTP status class, if any; `submitted-unknown` is rendered as `reconciliation-needed` and is never retried. Current Greenhouse send creates no attempt because it is unavailable.

`greenhouse send` intentionally refuses even with `--execute` and a second exact phrase:

```sh
careerops greenhouse send --workspace /absolute/external/path --consent consent_<id> \
  --execute \
  --approval "SEND ONE GREENHOUSE APPLICATION consent_<id>"
```

No request is made. Greenhouse's official Job Board **Submit an application** endpoint is the same job path with `POST` multipart form encoding, but it requires HTTPS Basic authentication with an employer Job Board API key. Greenhouse says browser posting must be proxied through the employer's server. CareerOps has no safe candidate credential-free POST contract, will not ask for an API key or browser state, and therefore cannot truthfully report a submission receipt. Use the employer's official application flow for manual handoff.

Official references: [Retrieve a job](https://developers.greenhouse.io/job-board.html#retrieve-a-job) and [Submit an application](https://developers.greenhouse.io/job-board.html#submit-an-application).

## Agent-skill invocation

Canonical skills live in `skills/{setup,research,apply}/SKILL.md`. Run `npm run sync:skills` after changing one; it validates the manifests and copies exact text to `.claude/skills/` and `.agents/skills/`.

- **Claude Code:** `/setup`, `/research`, `/apply <url-or-name>`
- **Codex:** `$setup`, `$research`, `$apply <url-or-name>`
- **CLI fallback:** `careerops setup ...`, `careerops research ...`, `careerops apply ...`

The `/apply`/`$apply` skill can guide an approved Greenhouse packet through `inspect`, a narrowly approved external data file, `prepare`, and local consent review. It must refuse protected/sensitive optional questions, never request an employer API key, and never claim an application result. CareerOps does not promise Codex slash-command syntax.

## Data handling and threat model

Read [DATA_HANDLING.md](DATA_HANDLING.md) before importing a real profile or preparing a private manifest. See [docs/threat-model.md](docs/threat-model.md) for boundaries and residual risks, and [docs/compatibility.md](docs/compatibility.md) for runtime/source support.

## Development

```sh
npm run sync:skills
npm run check
```

`npm run verify:fixtures` runs help, setup, research, and apply against synthetic data in a temporary external workspace. It does not make a public Greenhouse request or leave user data in a Git work tree.

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [AGENTS.md](AGENTS.md), and [CLAUDE.md](CLAUDE.md) for project guidance.

## License

Copyright 2025 CareerOps contributors.

Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE).
