# Security policy

## Scope and boundaries

CareerOps handles potentially sensitive job-seeker information locally. Security issues in workspace isolation, SQLite handling, URL ingestion, unsafe output, Greenhouse form/manifest integrity, unsafe attachment handling, dependency supply chain, or unexpected network behavior are in scope.

CareerOps supports only documented public Greenhouse Job Board GET endpoints for research and form inspection. It has no hosted service, credential collection, private API access, browser automation, CAPTCHA/MFA handling, or direct Greenhouse application submission. Greenhouse documents its application POST as employer-key Basic Auth; CareerOps deliberately refuses that path rather than asking a candidate for a key or transmitting private data without a documented candidate-safe contract.

## Reporting a vulnerability

Please do not include a real profile, evidence card, packet, private manifest, consent artifact, attachment, access token, employer-private material, or exploit payload in a public issue. Ask maintainers for a private reporting channel with a minimal description and affected version. If this project hosting location offers private security advisories, use that channel.

A useful report includes:

- the CareerOps and Node versions;
- a minimal synthetic reproduction;
- expected versus observed behavior;
- whether the issue could write inside a checkout, disclose workspace data, make an unintended request, bypass a form-sensitivity gate, or weaken consent integrity; and
- suggested mitigations, if known.

Maintainers aim to acknowledge reports promptly, reproduce with synthetic data, coordinate a fix, and document affected versions. Do not test against systems or job boards you do not control.

## Operational safeguards

- Keep workspaces and private data files outside repositories and protect them with filesystem access controls.
- Use a current supported Node release and `npm ci` for reviewable installs.
- Review [DATA_HANDLING.md](DATA_HANDLING.md) and [docs/threat-model.md](docs/threat-model.md) before using generic URL ingestion or Greenhouse form inspection.
- Treat generated packets and private manifests as drafts requiring human verification. No local hash, signature, or schema snapshot proves that a third-party listing is trustworthy or currently open.
- Never supply a Greenhouse Job Board API key, browser cookie, account credential, or CAPTCHA/MFA material to CareerOps.
