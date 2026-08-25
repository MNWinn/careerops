# Security policy

## Scope and boundaries

CareerOps handles potentially sensitive job-seeker information locally. Security issues in workspace isolation, SQLite handling, URL ingestion, unsafe output, dependency supply chain, or unexpected network behavior are in scope.

The MVP intentionally has no authentication, hosted service, credential collection, browser automation, CAPTCHA/MFA handling, autofill, or application submission. A request to add any of those is a design discussion, not a security workaround.

## Reporting a vulnerability

Please do not include a real profile, evidence card, packet, access token, employer-private material, or exploit payload in a public issue. Ask maintainers for a private reporting channel with a minimal description and affected version. If this project hosting location offers private security advisories, use that channel.

A useful report includes:

- the CareerOps and Node versions;
- a minimal synthetic reproduction;
- expected versus observed behavior;
- whether the issue could write inside a checkout, disclose workspace data, make an unintended request, or bypass a safety boundary; and
- suggested mitigations, if known.

Maintainers aim to acknowledge reports promptly, reproduce with synthetic data, coordinate a fix, and document affected versions. Do not test against systems or job boards you do not control.

## Operational safeguards

- Keep workspaces outside repositories and protect them with filesystem access controls.
- Use a current supported Node release and `npm ci` for reviewable installs.
- Review [DATA_HANDLING.md](DATA_HANDLING.md) and [docs/threat-model.md](docs/threat-model.md) before using generic URL ingestion.
- Treat generated packets as drafts requiring human verification; no security control turns a third-party listing into a trusted fact.
