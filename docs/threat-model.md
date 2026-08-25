# Threat model

CareerOps processes sensitive job-search material but intentionally limits automation. This document describes the MVP boundary, not a guarantee that third-party data is correct or that local devices are secure.

## Assets

- Candidate profile fields, evidence cards, work authorization preferences, and local source paths.
- Job snapshots, source URLs, content hashes, match records, audit events, and application packets.
- Workspace filesystem location and SQLite journal/WAL files.
- The no-submit and explicit-consent safety boundary.

## Trust boundaries

1. **Checkout vs. workspace:** the checkout is code; a user-selected external workspace holds sensitive data.
2. **Local CLI vs. remote source:** `--greenhouse` and URL apply fetch untrusted public data only on explicit user request.
3. **Source text vs. evidence:** source text may be stale, malicious, misleading, or incomplete. The scorer is a local aid, not a verifier.
4. **Packet vs. application:** a packet is a local draft; no code path submits it.

## Threats and controls

| Threat | Control in this MVP | Residual risk / user action |
| --- | --- | --- |
| PII accidentally written to a repository | Required `--workspace` outside every Git work tree; lexical/resolved path and child-symlink checks; real profile/job inputs rejected from Git work trees except the two bundled synthetic fixtures; strict ignore rules and tests | A user can still manually copy data into a repository. Do not put real data in `fixtures/` or bypass the CLI checks. |
| Silent profile mutation | Immutable profile/evidence tables and SQLite triggers; new import creates a version | A user with direct filesystem/SQLite access can replace the database. Protect the device and backups. |
| Job source changes after review | Fetch timestamp, freshness class, content hash, immutable snapshot, packet archive | The snapshot cannot prove the source was truthful or still open; revisit the source manually. |
| SSRF / unsafe URL fetch | http(s)-only; no embedded credentials or sensitive query values; public-host/IP screening including IPv4-mapped IPv6, `fe80::/10`, ULA, multicast, and loopback; DNS check; manual redirect validation; timeout; 1 MB cap; omitted credentials | DNS can change between preflight and connection; URL fetching remains a best-effort public-source feature. Use only URLs you trust. |
| Active page content | HTML/JSON/plain-text MIME allowlist; text-only parsing; terminal-control stripping; no browser, JavaScript execution, asset loading, login, cookie, or form flow | Extracted text can be deceptive or incomplete. Read the original source manually. |
| Score over-trust | Fixed documented weights, confidence, blockers, matched/missing evidence | Scores are not employment advice and cannot determine legal eligibility or job fit. |
| Ambiguous role selection | Require exact normalized title or exact company + title; list fuzzy suggestions without selecting them; refuse multiple exact candidates | Similar company/title names may still need manual source review. |
| Unauthorized submission | No submit implementation; packet says no application was sent; no browser automation | A person can independently submit material; CareerOps cannot control external actions. |
| Packet artifact consistency | Stage archive/Markdown/JSON artifacts, promote them together, and compensate by removing owned files if a later file or SQLite write fails | A process or filesystem crash can still require manual workspace review; no packet is ever submitted. |
| Future autofill/submit expansion | Explicitly deferred design requirement for per-application consent | Any proposal needs separate threat modeling, UX review, and tests before implementation. |

## Non-goals

CareerOps does not protect an already-compromised machine, guarantee source authenticity, make legal work-authorization decisions, retain private-source permissions, or replace a user’s judgment. It does not circumvent access controls, CAPTCHAs, MFA, rate limits, or job-board terms.

## Review checklist for changes

- Does the change preserve external-only workspace writes?
- Does it introduce a network request, identifier, telemetry path, credential surface, or browser behavior?
- Can generated content be traced to profile evidence and source snapshot metadata?
- Is a hard constraint still visible as a blocker rather than hidden by a ranking?
- Could this change blur the line between preparation and submission?
