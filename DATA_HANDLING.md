# Data handling

CareerOps is designed so candidate data does not belong in the source checkout.

## Where data goes

Every operational command requires `--workspace <path>`. CareerOps resolves that path and rejects any path inside a Git work tree, including a workspace that resolves there through an existing symlink, a nested workspace child that is a Git work tree, or a dangling SQLite symlink. Real `--profile`, `--jobs`, Greenhouse `--data`, resume, and cover-letter files are rejected from Git work trees. Greenhouse private input files must also be regular non-symlink files; reads use a pinned descriptor with identity and size checks rather than a later path-only read. The only repository input exception is the explicitly bundled synthetic pair `fixtures/profile.synthetic.json` and `fixtures/jobs.synthetic.json`.

The workspace receives:

- `careerops.sqlite` plus normal SQLite journal/WAL files;
- immutable profile versions, evidence cards, preferences, constraints, job snapshots, match records, packet rows, and audit events;
- review-only Markdown/JSON application packets and archived job snapshots; and
- owned (initially empty) `submissions/forms/`, `submissions/manifests/`, and `submissions/consents/` directories; the Greenhouse review subflow writes private artifacts there and creates a local signing-key file when needed.

Greenhouse forms, manifests, consents, and signing-key files are private workspace artifacts. A manifest can contain raw application answers, attachment paths, filenames, and attachment fingerprints; a consent can contain full packet/profile/form/data hashes. CareerOps requests `0700` workspace directories and `0600` private artifacts where the platform permits. These settings do not replace operating-system account security, encrypted storage, or careful backups.

SQLite does **not** receive raw Greenhouse answers, attachment paths, attachment filenames, file contents, form labels, full data hashes, request hashes, or consent signatures. Its Greenhouse records contain immutable opaque IDs, counts, public board/job identifiers, non-query endpoint metadata, sensitivity-policy version/category/count, expiry, HMAC-derived references, and outcome/status metadata. Submission-specific audit events use the same minimized shape.

## What is not collected

CareerOps has no telemetry, analytics SDK, crash-reporting endpoint, cookie jar, credential prompt, account/login flow, cloud database, or synchronization service. It does not collect or read employer API keys, browser sessions, passwords, MFA/CAPTCHA data, or candidate answers beyond the local file a user explicitly passes to `greenhouse prepare`.

## User-requested network requests

Only these commands may contact a remote host, and only when explicitly requested:

- `research --greenhouse <token>` requests Greenhouse's documented public board endpoint without credentials or cookies; redirects, non-JSON replies, and responses over 1 MB are rejected.
- `apply <https-url>` requests that public URL as text/metadata only.
- `greenhouse inspect --packet <id>` requests the fixed documented public Greenhouse job-detail endpoint with `?questions=true`, without credentials or cookies; redirects, non-JSON replies, and responses over 1 MB are rejected.

`greenhouse prepare`, `greenhouse consent`, and `greenhouse status` are local-only. `greenhouse send` is local-only too: it refuses before loading a consent/manifest or attempting a POST because the documented Greenhouse application endpoint requires an employer-owned Basic-auth Job Board API key. CareerOps never falls back to a browser, proxy, undocumented candidate endpoint, cookie, environment secret, or arbitrary hostname.

For generic URLs, CareerOps rejects embedded credentials; credential-like or personal query parameters; local/internal hostnames; private, loopback, IPv4-mapped IPv6, and IPv6 link-local addresses; unsafe redirects; oversized responses; unsupported protocols; and non-text/HTML/JSON MIME types. It uses manual redirect validation, a timeout, a 1 MB response limit, omitted credentials, and text-only parsing. Unknown query parameters are stripped before a source URL is persisted. It does not execute page JavaScript or download page assets.

## Retention and deletion

CareerOps intentionally retains immutable local history so a user can review what source and evidence led to a packet or private Greenhouse artifact. It has no delete command. To remove a workspace, close CareerOps and delete the external workspace directory yourself using your platform's secure retention practices. Do not run destructive commands from this repository or assume deleting the checkout deletes a workspace.

## Safe use

1. Put real profiles, job files, application-data files, attachments, and workspaces outside every Git work tree. Do not work around checks by copying real data into `fixtures/`.
2. Review every source URL, job packet, public form schema, and private manifest before using it. A `preparable` form classification is a narrow local policy result, not an employment/legal decision.
3. Stop at manual handling for any protected, EEO, health, identity, criminal, location/geocoding, custom, unknown, localized, or free-text prompt. Do not ask an agent to infer or answer it.
4. Never provide an employer API key, password, browser cookie, or sensitive query string to CareerOps. Use the employer's official flow if you choose to apply.
5. Do not copy packets, private manifests, consent artifacts, or workspace SQLite files into public issues, commits, or untrusted services.
