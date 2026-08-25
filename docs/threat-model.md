# Threat model

CareerOps processes sensitive job-search material but intentionally limits automation. This document describes the current boundary, not a guarantee that third-party data is correct or that local devices are secure.

## Assets

- Candidate profile fields, evidence cards, work authorization preferences, application answers, attachments, and local source paths.
- Job snapshots, source URLs, content hashes, match records, review packets, public Greenhouse form schemas, private manifests, signed consent artifacts, and SQLite journal/WAL files.
- Workspace filesystem location, local signing key, immutable source configuration/index provenance, runtime USAJOBS API-key/email values, and the no-employer-credential/no-direct-Greenhouse-POST boundary.

## Trust boundaries

1. **Checkout vs. workspace:** the checkout is code; a user-selected external workspace holds sensitive data.
2. **Local CLI vs. remote source:** explicit `research --greenhouse`, `--lever`, `--usajobs`, or `--all`, generic URL apply, and `greenhouse inspect` fetch untrusted public data only after user action. Adding/listing a source is local-only.
3. **Compiled connector vs. source configuration:** the registry is a closed set of reviewed first-party TypeScript modules. Config selects typed public IDs and cannot supply executable code, a module path, URL template, headers, cookies, proxies, or arbitrary endpoints.
4. **USAJOBS runtime credentials vs. durable state:** only the fixed `CAREEROPS_USAJOBS_API_KEY` and `CAREEROPS_USAJOBS_EMAIL` references are persisted. A user-owned API key and registered-email User-Agent exist transiently in the request headers for one explicit official Search API call; exact reflected values are redacted and only allowlisted public display fields can reach normalization, reports, SQLite, audit, URLs, caches, queues, or logs.
5. **Source text/form vs. candidate data:** third-party job/schema text may be stale, malicious, misleading, incomplete, or sensitive. The deterministic form gate is a narrow conservative classifier, not a verifier or legal assessment.
6. **Private manifest/consent vs. SQLite/audit:** raw answers and paths live only in `0600` workspace artifacts; SQLite/audit stores minimized references and metadata.
7. **Local review vs. application dispatch:** Greenhouse's documented POST requires an employer secret. CareerOps has no credential-free candidate dispatch contract and refuses before any POST.

## Threats and controls

| Threat | Control | Residual risk / user action |
| --- | --- | --- |
| PII accidentally written to a repository | Required external workspace; lexical/resolved path, symlink, dangling-database, and nested-Git checks; real profile/job/data/attachment inputs rejected from Git work trees except the two bundled synthetic fixtures | A user can still manually copy data into a repository. Do not put real data in `fixtures/` or bypass the CLI checks. |
| Private Greenhouse data copied into SQLite/audit/output | Typed Greenhouse ledger serializers store opaque HMAC references/counts/status only; CLI outputs IDs/counts, not answers/files; raw data is frozen only in private artifacts | A local user or malware with filesystem access can read an unlocked workspace. Protect the device and backups. |
| Silent profile/form/manifest/consent mutation | Immutable SQLite rows/triggers; packet/form/profile/schema/data hashes; HMAC-signed consent with a `0600` workspace key; private artifact re-verification | A fully compromised local machine can alter the key and database. The signature detects accidental/tampered artifact changes, not full-device compromise. |
| Sensitive/EEO questions entered automatically | Deterministic fail-closed screening of compliance/demographic/data-compliance sections and protected/medical/identity/criminal/location labels; custom/localized/unknown/free-text fields stop preparation | Keyword classification can be incomplete. Treat any uncertain form as manual; do not ask an LLM to classify or answer it. |
| Unsafe attachments or input files | Git-worktree and symlink rejection; stable regular-file descriptors with identity checks; bounded reads; size cap; allowlisted extensions and lightweight signature checks; content hash frozen into the manifest | File-format signature checks are not malware scanning. Same-size in-place local changes are detected by the frozen hash before multipart construction; protect the device and use trusted files. |
| Job source/schema changes after review | Inspection requires current title and, when available on both responses, text-only content to match the reviewed snapshot; immutable job/form snapshots, fetch timestamps, public-detail/schema hashes (including returned pay ranges), and private manifest binding | Current public schema can change after inspection. Reinspect and use the employer's official flow; CareerOps cannot dispatch or reconcile an application. |
| SSRF / unsafe generic URL fetch | http(s)-only; no embedded credentials or sensitive query values; public-host/IP screening including IPv4-mapped IPv6 and link-local ranges; manual redirect validation; timeout; 1 MB cap; omitted credentials | DNS can change between preflight and connection; generic URL fetching remains best-effort public-source behavior. |
| Unexpected connector network request or arbitrary plugin execution | Closed static first-party registry; strict config schemas reject executable/module/URL/header/cookie/proxy fields; host validates each hardcoded default-port HTTPS route/host, timeout, JSON type, size cap, and redirect policy; no dynamic load | A reviewed connector can still have a defect or a public provider can change its API. Review source changes and use only authorized public boards/search APIs. |
| USAJOBS key or registered-email disclosure | Persist only fixed CareerOps env references; resolve values only in the non-exported explicit runtime path; inject only on default-port `data.usajobs.gov`; redact exact runtime values before parsing; allowlist retained USAJOBS fields; redact sensitive error/audit fields; no argv/config/URL/cache/queue/log use | A process environment can be read by the local user/other privileged local software. Keep shell history/environment handling private and disable USAJOBS if this is unacceptable. |
| Excessive discovery or accidental profile disclosure | Deterministic bounded query planner uses target roles and US constraints only; no identity/contact/evidence/experience/attachments/full resume fields leave the device; `research --context` is minimized; USAJOBS uses an aggregate request/result budget with per-source spacing | Target role terms can still be sensitive job-search information to the chosen source. Run discovery only after user approval and review provider terms. |
| Incorrect closure, duplicate hiding, or provenance loss | Immutable source config/refresh/identity/observation/seen records; duplicate provider targets are rejected/coalesced; only unchanged content plus normalized output/parser/policy/config revision records a seen event; failed/partial/query-scoped runs never close listings; output clusters are cross-source-only, conservative, and retain every source key | Public listings can be stale or duplicated. Verify original source/application links manually; clusters are a review aid, not identity proof. |
| Unauthorized or duplicate Greenhouse submission | No employer credential, proxy, cookie, or POST implementation; `send` refuses before reading private artifacts. Consent creation requires a foreground TTY and exact phrase; immutable consent/attempt/outcome schema plus a workspace-stable candidate scope prevent a profile correction from claiming the same board/job target again | CareerOps cannot submit or report a receipt. A person can independently use an employer's official form. |
| Packet/private artifact consistency | Stage form/manifest/consent files, promote them, then insert immutable ledger row; rollback owned files if the ledger write fails | A process/filesystem crash can still require manual workspace review. No network send follows an artifact write. |

## Non-goals

CareerOps does not protect an already-compromised machine, guarantee source authenticity, make legal work-authorization decisions, retain private-source permissions, obtain aggregation/redistribution permission, or replace a user's judgment. It does not circumvent access controls, CAPTCHAs, MFA, rate limits, or job-board terms. It does not collect employer credentials or use undocumented Greenhouse candidate endpoints. It is not a general web crawler, global Greenhouse/Lever directory, or unattended secret-backed discovery service.

## Review checklist for changes

- Does the change preserve external-only workspace writes and private-artifact permissions?
- Does it introduce a network request, identifier, telemetry path, credential surface, cookie, browser behavior, arbitrary destination, dynamic connector load, or source-closure inference?
- Can generated content be traced to profile evidence and source snapshot metadata without copying raw answers into SQLite/audit?
- Does a sensitivity/US-only hard stop remain visible rather than hidden by a ranking or convenience path?
- Could this change blur the line between local preparation and a credentialed third-party submission, or put a USAJOBS key/email value outside transient request headers?
