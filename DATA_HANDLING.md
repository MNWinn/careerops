# Data handling

CareerOps is designed so candidate data does not belong in the source checkout.

## Where data goes

Every operational command requires `--workspace <path>`. CareerOps resolves that path and rejects any path inside a Git work tree, including a workspace that resolves there through an existing symlink, a nested workspace child that is a Git work tree, or a dangling SQLite symlink. Real `--profile`, `--jobs`, Greenhouse `--data`, resume, and cover-letter files are rejected from Git work trees. Greenhouse private input files must also be regular non-symlink files; reads use a pinned descriptor with identity and size checks rather than a later path-only read. The only repository input exception is the explicitly bundled synthetic pair `fixtures/profile.synthetic.json` and `fixtures/jobs.synthetic.json`.

The workspace receives:

- `careerops.sqlite` plus normal SQLite journal/WAL files;
- immutable profile versions, evidence cards, preferences, constraints, job snapshots, match records, packet rows, audit events, versioned source configurations, refresh runs, listing identities, observations, and seen events;
- review-only Markdown/JSON application packets and archived job snapshots; and
- owned (initially empty) `submissions/forms/`, `submissions/manifests/`, and `submissions/consents/` directories; the Greenhouse review subflow writes private artifacts there and creates a local signing-key file when needed.

Greenhouse forms, manifests, consents, and signing-key files are private workspace artifacts. A manifest can contain raw application answers, attachment paths, filenames, and attachment fingerprints; a consent can contain full packet/profile/form/data hashes. CareerOps requests `0700` workspace directories and `0600` private artifacts where the platform permits. These settings do not replace operating-system account security, encrypted storage, or careful backups.

SQLite does **not** receive raw Greenhouse answers, attachment paths, attachment filenames, file contents, form labels, full data hashes, request hashes, or consent signatures. Its Greenhouse records contain immutable opaque IDs, counts, public board/job identifiers, non-query endpoint metadata, sensitivity-policy version/category/count, expiry, HMAC-derived references, and outcome/status metadata. Submission-specific audit events use the same minimized shape.

Source configuration records contain only reviewed connector IDs/versions, public Greenhouse board tokens or Lever site identifiers, typed region/country policy, local labels, state history, and—for USAJOBS—the two fixed **environment-variable names only**: `CAREEROPS_USAJOBS_API_KEY` and `CAREEROPS_USAJOBS_EMAIL`. They reject API-key values, arbitrary environment references, generic headers, cookies, proxies, arbitrary base/request URLs, package/module paths, scripts, and credential-token/password/secret fields. Refresh/audit records retain IDs, counts, connector/parser/config provenance versions, hashes, safe error classes, and timestamps; they do not retain request headers, full response bodies, exact outbound query strings, runtime key values, or registered-email values. USAJOBS raw snapshots retain only allowlisted public display fields after exact runtime-value redaction. This protection applies to new refreshes; immutable snapshots from an older release are not rewritten, so recreate a workspace through your own retention process if you suspect an older USAJOBS response reflected a runtime value.

## What is not collected

CareerOps has no telemetry, analytics SDK, crash-reporting endpoint, cookie jar, account/login flow, cloud database, synchronization service, browser automation, or arbitrary plugin/runtime loader. It does not collect or read employer API keys, browser sessions, passwords, MFA/CAPTCHA data, or candidate answers beyond the local file a user explicitly passes to `greenhouse prepare`.

The narrow USAJOBS exception is runtime-only: a user may configure only the fixed `CAREEROPS_USAJOBS_API_KEY` and `CAREEROPS_USAJOBS_EMAIL` references for their user-owned USAJOBS API key and registered-email `User-Agent`. During an explicit USAJOBS refresh, CareerOps reads those two values from the current local process environment solely to construct the official request headers. It never accepts values via argv/config/chat, persists them to SQLite/files, caches them, puts them in a URL, returns them in JSON, includes them in errors/audit/traces, or uses them for unattended background work. If that boundary is unacceptable, do not configure USAJOBS.

## User-requested network requests

Only explicit research/apply/form-inspection commands may contact a remote host. `sources add`, `sources list`, `research --context`, `research --preview`, packet generation from known snapshots, and source state changes are local-only.

- `research --greenhouse <token>` and a configured Greenhouse source use only Greenhouse's documented anonymous public board `GET /v1/boards/<token>/jobs?content=true`, with no credentials or cookies.
- `research --lever <site>` and a configured Lever source use only Lever's documented anonymous public `GET /v0/postings/<site>?mode=json&skip=<n>&limit=<n>` route on `api.lever.co` or the explicit EU host. Pagination is locally bounded.
- `research --usajobs ...` and an explicitly configured USAJOBS source use only default-port `https://data.usajobs.gov/api/Search`, with `WhoMayApply=Public`, `Fields=Min`, a source-wide bounded request/result budget, target-role/US-only query fields derived locally, and transient official `Authorization-Key`/registered-email `User-Agent` headers. The key/email values are never persisted or printed. USAJOBS is query-scoped, retains only allowlisted provider attribution/display fields in raw snapshots after runtime-value redaction, and directs users to USAJOBS to view/apply.
- `research --all` invokes each enabled configured source independently only when the user explicitly runs it. A provider failure becomes a safe local warning; no retry-around-login/CAPTCHA behavior, closure inference, or background daemon is used.
- `apply <https-url>` requests that one public URL as text/metadata only.
- `greenhouse inspect --packet <id>` requests the fixed documented public Greenhouse job-detail endpoint with `?questions=true`, without credentials or cookies.

Every connector request has a hardcoded HTTPS host/path contract, omitted browser credentials where applicable, redirect rejection, timeout, JSON content-type validation, response-size bounds, conservative rate spacing, and safe error handling. CareerOps never fetches an arbitrary career page through the connector system, follows a login flow, uses a search engine as a job API, bypasses CAPTCHA/MFA, accepts custom headers/cookies/proxies, or executes user/third-party connector code.

`greenhouse prepare`, `greenhouse consent`, and `greenhouse status` are local-only. `greenhouse send` is local-only too: it refuses before loading a consent/manifest or attempting a POST because the documented Greenhouse application endpoint requires an employer-owned Basic-auth Job Board API key. CareerOps never falls back to a browser, proxy, undocumented candidate endpoint, cookie, environment secret, or arbitrary hostname.

For generic URLs, CareerOps rejects embedded credentials; credential-like or personal query parameters; local/internal hostnames; private, loopback, IPv4-mapped IPv6, and IPv6 link-local addresses; unsafe redirects; oversized responses; unsupported protocols; and non-text/HTML/JSON MIME types. It uses manual redirect validation, a timeout, a 1 MB response limit, omitted credentials, and text-only parsing. Unknown query parameters are stripped before a source URL is persisted. It does not execute page JavaScript or download page assets.

Official references: [Greenhouse Job Board API](https://developers.greenhouse.io/job-board.html), [Lever Postings API](https://github.com/lever/postings-api/blob/master/README.md), and [USAJOBS Search API](https://developer.usajobs.gov/api-reference/get-api-search).

## Retention and deletion

CareerOps intentionally retains immutable local history so a user can review what source and evidence led to a packet or private Greenhouse artifact. It has no delete command. To remove a workspace, close CareerOps and delete the external workspace directory yourself using your platform's secure retention practices. Do not run destructive commands from this repository or assume deleting the checkout deletes a workspace.

## Safe use

1. Put real profiles, job files, application-data files, attachments, and workspaces outside every Git work tree. Do not work around checks by copying real data into `fixtures/`.
2. Review every source URL, job packet, public form schema, and private manifest before using it. A `preparable` form classification is a narrow local policy result, not an employment/legal decision.
3. Stop at manual handling for any protected, EEO, health, identity, criminal, location/geocoding, custom, unknown, localized, or free-text prompt. Do not ask an agent to infer or answer it.
4. Never provide an employer API key, password, browser cookie, or sensitive query string to CareerOps. For optional USAJOBS only, configure the fixed `CAREEROPS_USAJOBS_API_KEY` and `CAREEROPS_USAJOBS_EMAIL` references and keep their user-owned values out of argv, source config, SQLite, logs, and chat. Use the employer's official flow if you choose to apply.
5. Do not copy packets, private manifests, consent artifacts, or workspace SQLite files into public issues, commits, or untrusted services.
