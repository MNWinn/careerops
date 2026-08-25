# Data handling

CareerOps is designed so candidate data does not belong in the source checkout.

## Where data goes

Every operational command requires `--workspace <path>`. CareerOps resolves that path and rejects any path inside a Git work tree, including a workspace that resolves there through an existing symlink. Real `--profile` and `--jobs` files are also rejected from Git work trees. The only repository input exception is the explicitly bundled synthetic pair `fixtures/profile.synthetic.json` and `fixtures/jobs.synthetic.json`. The workspace receives:

- `careerops.sqlite` plus normal SQLite journal/WAL files;
- immutable profile versions, evidence cards, preferences, constraints, job snapshots, match records, and audit events;
- review-only Markdown and JSON application packets; and
- archived job snapshots used by each packet.

Profile fields, source paths, evidence claims, and packet contents can be personal data. Keep workspace backups, filesystem permissions, and device access under your control. CareerOps creates its workspace directories with restrictive requested modes (`0700`) and packet files with requested mode (`0600`) where the platform permits it; those settings do not replace operating-system account security or encrypted storage.

## What is not collected

This MVP has no telemetry, analytics SDK, crash reporting endpoint, credential prompt, cookie jar, account/login flow, cloud database, or synchronization service. It does not transmit the profile or workspace ledger.

## User-requested network requests

Two commands may contact a remote host only when explicitly requested:

- `research --greenhouse <token>` requests Greenhouse's public board API without credentials or cookies.
- `apply <https-url>` requests that public URL as text/metadata only.

For generic URLs, CareerOps rejects embedded credentials; credential-like or personal query parameters; local/internal hostnames; private, loopback, IPv4-mapped IPv6, and IPv6 link-local addresses; unsafe redirects; oversized responses; unsupported protocols; and non-text/HTML/JSON MIME types. It uses manual redirect validation, a timeout, a 1 MB response limit, omitted credentials, and text-only parsing. Unknown query parameters are stripped before a source URL is persisted in the ledger, packet, or archive. It does not execute page JavaScript or download page assets. These measures reduce risk but cannot make arbitrary remote content trustworthy; see the residual DNS and source-content limitations in [docs/threat-model.md](docs/threat-model.md).

## Retention and deletion

CareerOps intentionally retains immutable local history so a user can review what source and evidence led to a packet. It has no delete command in this initial MVP. To remove a workspace, close CareerOps and delete the external workspace directory yourself using your platform's secure retention practices. Do not run destructive commands from this repository or assume deleting the checkout deletes a workspace.

## Safe use

1. Put real profiles, job files, and workspaces outside every Git work tree. The CLI enforces this; do not work around it by copying real data into `fixtures/`.
2. Review any source URL before fetching it and review every generated packet before using it.
3. Treat match scores as transparent sorting aids, not hiring advice or a statement of eligibility.
4. Never add access tokens, credentials, or sensitive query strings to a URL passed to CareerOps.
5. Do not copy generated packets into public issues, commits, or untrusted services.
