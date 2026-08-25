# Threat model

CareerOps processes sensitive job-search material but intentionally limits automation. This document describes the current boundary, not a guarantee that third-party data is correct or that local devices are secure.

## Assets

- Candidate profile fields, evidence cards, work authorization preferences, application answers, attachments, and local source paths.
- Job snapshots, source URLs, content hashes, match records, review packets, public Greenhouse form schemas, private manifests, signed consent artifacts, and SQLite journal/WAL files.
- Workspace filesystem location, local signing key, and the no-credential/no-direct-Greenhouse-POST boundary.

## Trust boundaries

1. **Checkout vs. workspace:** the checkout is code; a user-selected external workspace holds sensitive data.
2. **Local CLI vs. remote source:** `--greenhouse`, generic URL apply, and `greenhouse inspect` fetch untrusted public data only on explicit user request.
3. **Source text/form vs. candidate data:** third-party job/schema text may be stale, malicious, misleading, incomplete, or sensitive. The deterministic form gate is a narrow conservative classifier, not a verifier or legal assessment.
4. **Private manifest/consent vs. SQLite/audit:** raw answers and paths live only in `0600` workspace artifacts; SQLite/audit stores minimized references and metadata.
5. **Local review vs. application dispatch:** Greenhouse's documented POST requires an employer secret. CareerOps has no credential-free candidate dispatch contract and refuses before any POST.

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
| Unexpected Greenhouse network request | Board/form URLs are constructed from validated token/job-post ID and pinned to `https://boards-api.greenhouse.io`; GET uses omitted credentials, `redirect: "error"`, JSON content-type checks, and a 1 MB cap; no arbitrary endpoint option | A public API response remains untrusted. Use only board tokens/packets you reviewed. |
| Unauthorized or duplicate Greenhouse submission | No credential, proxy, cookie, or POST implementation; `send` refuses before reading private artifacts. Consent creation requires a foreground TTY and exact phrase; immutable consent/attempt/outcome schema plus a workspace-stable candidate scope prevent a profile correction from claiming the same board/job target again | CareerOps cannot submit or report a receipt. A person can independently use an employer's official form. |
| Packet/private artifact consistency | Stage form/manifest/consent files, promote them, then insert immutable ledger row; rollback owned files if the ledger write fails | A process/filesystem crash can still require manual workspace review. No network send follows an artifact write. |

## Non-goals

CareerOps does not protect an already-compromised machine, guarantee source authenticity, make legal work-authorization decisions, retain private-source permissions, or replace a user's judgment. It does not circumvent access controls, CAPTCHAs, MFA, rate limits, or job-board terms. It does not collect employer credentials or use undocumented Greenhouse candidate endpoints.

## Review checklist for changes

- Does the change preserve external-only workspace writes and private-artifact permissions?
- Does it introduce a network request, identifier, telemetry path, credential surface, cookie, browser behavior, or arbitrary destination?
- Can generated content be traced to profile evidence and source snapshot metadata without copying raw answers into SQLite/audit?
- Does a sensitivity/US-only hard stop remain visible rather than hidden by a ranking or convenience path?
- Could this change blur the line between local preparation and a credentialed third-party submission?
