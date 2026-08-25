# Contributing to CareerOps

Thanks for improving a local-first job-search tool. Contributions should make the safety boundary, evidence trail, and user control clearer—not quietly broaden collection or automation.

## Ground rules

- Do not commit real profiles, resumes, evidence, workspaces, SQLite files, packets, credentials, job-board exports, or source material that is not clearly public/synthetic.
- Preserve the explicit `--workspace`-outside-Git requirement and external real-input checks. Personal data must not be silently written into any checkout.
- Do not add telemetry, hosted storage, browser login automation, CAPTCHA/MFA bypasses, private provider endpoints, arbitrary connector/plugin execution, or a Greenhouse POST. The documented Greenhouse POST requires an employer key; do not add a key, proxy, cookie, environment-secret, or browser-state workaround. The sole USAJOBS exception is a reviewed runtime-only key/email-header path selected only by the fixed `CAREEROPS_USAJOBS_API_KEY` and `CAREEROPS_USAJOBS_EMAIL` references; never add key values or arbitrary secret references to flags, config, SQLite, logs, tests, fixtures, or docs.
- Keep scoring deterministic and explainable. A new score signal needs a documented weight, source, test, and user-visible explanation.
- Keep listing integration limited to reviewed documented public Greenhouse/Lever board GET endpoints and the official bounded USAJOBS Search API contract. New connectors require a reviewed first-party release, endpoint/terms documentation, static registry entry, typed config schema, rate/size/redirect tests, provenance tests, and no-dynamic-load coverage. Sensitive/custom Greenhouse form prompts must fail closed; raw answers and attachment paths must not enter SQLite/audit rows.

## Local workflow

```sh
npm ci
npm run sync:skills
npm run check
```

Use only the existing bundled synthetic fixtures or new fabricated test data. Never place real data in `fixtures/`; CLI runtime permits only the named bundled fixture pair inside this checkout. `npm run verify:fixtures` creates and removes a temporary workspace outside Git work trees.

## Changes to skills

Edit only `skills/setup/SKILL.md`, `skills/research/SKILL.md`, or `skills/apply/SKILL.md`. Then run:

```sh
npm run sync:skills
npm run check:skills
```

Do not hand-edit `.claude/skills/` or `.agents/skills/`; they are generated direct copies with managed manifests. Canonical frontmatter `name` must match each skill directory. Keep host discovery information in documentation, not duplicated business logic.

## Tests and review

Add a focused contract test for behavior changes, especially for connector/config validation, mocked-fetch route/header bounds, secret redaction, profile-minimized discovery planning, source failure isolation, unchanged refresh/index provenance, conservative duplicate clustering, workspace isolation, score explainability, URL safety, ambiguity handling, packet no-submit guarantees, and immutable-ledger behavior. Ensure errors are useful without exposing profile contents or runtime credential values.

Before opening a review, inspect the diff for accidental PII/secrets and ensure the documentation states source permissions, terms, runtime credential boundaries, and intentional limits accurately. Follow [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
