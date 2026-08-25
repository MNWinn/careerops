# CareerOps

**CareerOps** is an Apache-2.0-licensed, local-first, US-only job-search toolkit. It keeps versioned profiles, evidence cards, job snapshots, match explanations, review packets, and limited Greenhouse form-review artifacts in an explicitly chosen local workspace backed by Node's built-in `node:sqlite`—not in this repository and not in a cloud database.

> **Safety boundary:** CareerOps never collects employer credentials, sends telemetry, automates a browser login, bypasses CAPTCHA/MFA, runs arbitrary connector code, or calls a private/provider-arbitrary endpoint. It can inspect Greenhouse's public application schema and freeze a local, consent-bound manifest. It **does not send a Greenhouse application**: the documented Greenhouse POST requires an employer-owned Job Board API key, which CareerOps deliberately does not accept or use. Optional USAJOBS discovery uses a user-owned API key only as a transient runtime request header selected by the fixed local `CAREEROPS_USAJOBS_API_KEY` and `CAREEROPS_USAJOBS_EMAIL` environment-variable names; CareerOps never accepts a value or arbitrary environment reference on argv, stores it, logs it, or places it in a URL.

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

### `sources`

CareerOps has a **closed, first-party connector registry**, not a plugin loader. A configuration selects a reviewed built-in connector and public typed identifiers; it cannot provide a package/module name, script, URL template, custom headers, cookie jar, proxy, arbitrary host, or credential value. Adding/configuring a source is local-only and writes an immutable configuration version to the external SQLite ledger; it makes **no network request**. For Greenhouse/Lever, `--label` is also the local company display label used for matching/reporting; it never changes the provider request.

```sh
careerops sources available --workspace /absolute/external/path
careerops sources add --workspace /absolute/external/path --greenhouse public-board-token --label "Example Co."
careerops sources add --workspace /absolute/external/path --lever public-site --lever-region global --label "Example Co."
careerops sources list --workspace /absolute/external/path --json
careerops sources disable --workspace /absolute/external/path --source source_<id>
careerops sources remove --workspace /absolute/external/path --source source_<id>
```

`remove` is an append-only local deactivation: it does not erase historical source configurations, snapshots, observations, or audit records. `enable` can reactivate a disabled source; a removed source must be added again deliberately. A non-removed duplicate provider target is rejected, so remove the old board/site before adding a replacement label/configuration. CareerOps does not start a daemon or background refresh process.

Supported board connectors are deliberately narrow:

| Connector | Intended use | Public contract | Credentials |
| --- | --- | --- | --- |
| Greenhouse public company board | Monitor a known employer board token | [`GET /v1/boards/{board_token}/jobs?content=true`](https://developers.greenhouse.io/job-board.html#list-jobs) | None |
| Lever public company board | Monitor a known employer `SITE` | [Lever Postings API `GET /v0/postings/{SITE}`](https://github.com/lever/postings-api/blob/master/README.md) | None |
| USAJOBS public search | Opt-in, profile-derived US opportunity discovery | [USAJOBS Search API](https://developer.usajobs.gov/api-reference/get-api-search) | User-owned runtime key + registered-email `User-Agent` |

These APIs are not a general employer directory or a license to bulk-scrape/redistribute listings. Use only employer boards/sites you are permitted to monitor, review provider/employer terms, and follow the [USAJOBS authentication](https://developer.usajobs.gov/guides/authentication), [rate-limit](https://developer.usajobs.gov/guides/rate-limiting), attribution, display, and redistribution terms. CareerOps does not crawl arbitrary career pages, search engines, LinkedIn, Indeed, authenticated boards, or protected sites.

### `research`

```sh
careerops research --workspace /absolute/external/path --jobs /path/to/jobs.json
careerops research --workspace /absolute/external/path --greenhouse public-board-token
careerops research --workspace /absolute/external/path --lever public-site --lever-region global
careerops research --workspace /absolute/external/path --all --json
careerops research --workspace /absolute/external/path --context --json
careerops research --workspace /absolute/external/path --preview --json
```

`--jobs` remains compatible: it accepts a JSON array or `{ "schemaVersion": 1, "jobs": [...] }` with title/company plus optional public role details. Real job files must live outside a Git work tree; only `fixtures/jobs.synthetic.json` is accepted from this checkout.

`--greenhouse` and `--lever` retain the single-source workflow for a known public employer board. Their requests have fixed default-port HTTPS hosts/routes, omitted credentials, redirect rejection, JSON content-type checks, timeouts, bounded responses, and validated public identifiers. Greenhouse list requests use `?content=true`; configured Greenhouse sources index only verified-US/non-prospect listings while legacy one-off `--greenhouse` retains blocked public records for audit. Lever requests use documented `mode=json`, `skip`, and bounded `limit` pagination with every non-empty location independently verified US. Neither connector uses form POSTs, cookies, or browser automation.

`research --all` explicitly refreshes each enabled configured source independently. It creates immutable refresh-run/identity/observation/seen-event provenance in the external ledger. A listing unchanged under the same provider content, normalized output, connector/parser/policy revision, and typed source config produces a lightweight `seen` observation; any semantic revision appends a fresh snapshot and gets re-matched. A failed or bounded/partial run is reported as a source-level warning with safe request-progress counts, preserves prior local records, and never marks a listing closed. Query-scoped USAJOBS results are never used to infer closure.

The report keeps strict provider identity (`greenhouse:<board>:<job-id>`, `lever:<site>:<posting-id>`, or `usajobs:<matched-object-id>`). It may show one **conservative, explainable apparent-duplicate cluster** when distinct source systems expose the same normalized company, title, location, and country. No source snapshot is deleted or silently merged: every source key and provenance entry remains in the report and ledger.

`research --context` is a read-only agent-safe view of active target roles, skills, location/US constraints, and preferences. It deliberately excludes name, email, identity fields, experience prose, evidence-card claims/sources, application answers, attachments, profile paths, and raw profile JSON. `research --preview` is also local-only: it combines that minimized context with the enabled-source list and exact bounded USAJOBS role/US query plan, without reading runtime values or calling a provider. Review it and obtain user confirmation before `research --all`. Matching remains deterministic and local.

For USAJOBS, first request a key through the official API process and set values only in your own local shell. Then configure **names**, not values:

```sh
careerops sources add --workspace /absolute/external/path --usajobs \
  --api-key-env CAREEROPS_USAJOBS_API_KEY \
  --email-env CAREEROPS_USAJOBS_EMAIL
```

Only the exact `CAREEROPS_USAJOBS_API_KEY` and `CAREEROPS_USAJOBS_EMAIL` references are accepted; do not paste a key or registered email value into a CLI argument, source file, workspace config, chat, commit, URL, log, or issue. At refresh time CareerOps derives a bounded plan from active-profile target roles plus US-only constraints: `WhoMayApply=Public`, `Fields=Min`, a target `PositionTitle`, `LocationName=United States`, and `RemoteIndicator=true` only when remote work is required. `--max-pages` is an aggregate USAJOBS request budget for the whole refresh, never a per-role multiplier, and the source-wide result cap is 500. It does **not** transmit profile identity, contact details, evidence, experience, attachments, or full profile/resume text. It verifies every returned location locally and excludes missing, malformed, foreign, mixed, or ambiguous locations. Only allowlisted public USAJOBS display fields are retained in raw snapshots; exact reflected runtime values are redacted before normalization, hashing, reporting, or persistence. USAJOBS source records retain USAJOBS attribution and link users back to USAJOBS to view/apply.

Scores are deterministic and explainable:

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

Canonical skills live in `skills/{setup,research,apply}/SKILL.md`. Run `npm run sync:skills` after changing one; it validates the manifests and copies exact text to `.claude/skills/` and `.agents/skills/`. Those generated discovery copies are included in published packages as well as repository clones.

- **Claude Code:** `/setup`, `/research`, `/apply <url-or-name>`
- **Codex:** `$setup`, `$research`, `$apply <url-or-name>`
- **CLI fallback:** `careerops setup ...`, `careerops research ...`, `careerops apply ...`

The `/research`/`$research` skill can guide a user through local source configuration, a user-approved refresh, the minimized context view, and transparent local match reporting. It must not install connectors, use browser scraping, paste profile identity/evidence into an outbound query, ask for a key value, or start a daemon. The `/apply`/`$apply` skill can guide an approved Greenhouse packet through `inspect`, a narrowly approved external data file, `prepare`, and local consent review. It must refuse protected/sensitive optional questions, never request an employer API key, and never claim an application result. CareerOps does not promise Codex slash-command syntax.

## Data handling and threat model

Read [DATA_HANDLING.md](DATA_HANDLING.md) before importing a real profile or preparing a private manifest. See [docs/threat-model.md](docs/threat-model.md) for boundaries and residual risks, and [docs/compatibility.md](docs/compatibility.md) for runtime/source support.

## Development

```sh
npm run sync:skills
npm run check
```

`npm run verify:fixtures` runs help, setup, local-only source configuration/preview, synthetic-file research, and apply against a temporary external workspace. It does not make a public job-source request or leave user data in a Git work tree.

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [AGENTS.md](AGENTS.md), and [CLAUDE.md](CLAUDE.md) for project guidance.

## License

Copyright 2025 CareerOps contributors.

Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE).
