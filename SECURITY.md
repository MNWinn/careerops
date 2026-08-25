# Security policy

## Scope and boundaries

CareerOps handles potentially sensitive job-seeker information locally. Security issues in workspace isolation, SQLite handling, source configuration/index provenance, connector route validation, runtime USAJOBS credential handling, URL ingestion, unsafe output, Greenhouse form/manifest integrity, unsafe attachment handling, dependency supply chain, or unexpected network behavior are in scope.

CareerOps supports a closed registry of documented public Greenhouse and Lever company-board GET connectors plus an optional official USAJOBS Search API connector. It has no hosted service, arbitrary plugin loader, private API access, browser automation, CAPTCHA/MFA handling, or direct Greenhouse application submission. Source config cannot supply code, packages, URL templates, custom headers, cookies, proxies, or credential values. USAJOBS may use a user-owned key and registered-email `User-Agent` only as transient request headers selected by the fixed `CAREEROPS_USAJOBS_API_KEY` and `CAREEROPS_USAJOBS_EMAIL` local references; values and arbitrary environment names are not accepted on argv, persisted, logged, or returned. Greenhouse documents its application POST as employer-key Basic Auth; CareerOps deliberately refuses that path rather than asking a candidate for a key or transmitting private data without a documented candidate-safe contract.

## Reporting a vulnerability

Please do not include a real profile, evidence card, packet, private manifest, consent artifact, attachment, access token, employer-private material, or exploit payload in a public issue. Ask maintainers for a private reporting channel with a minimal description and affected version. If this project hosting location offers private security advisories, use that channel.

A useful report includes:

- the CareerOps and Node versions;
- a minimal synthetic reproduction;
- expected versus observed behavior;
- whether the issue could write inside a checkout, disclose workspace data or a USAJOBS runtime value, make an unintended request, execute unreviewed connector code, bypass a form-sensitivity gate, infer a false closure, or weaken consent integrity; and
- suggested mitigations, if known.

Maintainers aim to acknowledge reports promptly, reproduce with synthetic data, coordinate a fix, and document affected versions. Do not test against systems or job boards you do not control.

## Operational safeguards

- Keep workspaces and private data files outside repositories and protect them with filesystem access controls.
- Use a current supported Node release and `npm ci` for reviewable installs.
- Review [DATA_HANDLING.md](DATA_HANDLING.md) and [docs/threat-model.md](docs/threat-model.md) before using source refresh, optional USAJOBS discovery, generic URL ingestion, or Greenhouse form inspection.
- Treat generated packets and private manifests as drafts requiring human verification. No local hash, signature, or schema snapshot proves that a third-party listing is trustworthy or currently open.
- Never supply a Greenhouse Job Board API key, browser cookie, account credential, or CAPTCHA/MFA material to CareerOps. For USAJOBS, pass only the fixed `CAREEROPS_USAJOBS_API_KEY` and `CAREEROPS_USAJOBS_EMAIL` references and never copy values into flags, configs, issues, logs, or chat.
