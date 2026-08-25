# Contributing to CareerOps

Thanks for improving a local-first job-search tool. Contributions should make the safety boundary, evidence trail, and user control clearer—not quietly broaden collection or automation.

## Ground rules

- Do not commit real profiles, resumes, evidence, workspaces, SQLite files, packets, credentials, job-board exports, or source material that is not clearly public/synthetic.
- Preserve the explicit `--workspace`-outside-Git requirement and external real-input checks. Personal data must not be silently written into any checkout.
- Do not add telemetry, hosted storage, credential collection, browser login automation, CAPTCHA/MFA bypasses, or application submission to this MVP.
- Keep scoring deterministic and explainable. A new score signal needs a documented weight, source, test, and user-visible explanation.
- Keep Greenhouse integration limited to its public board API unless a separately reviewed design changes that scope.

## Local workflow

```sh
npm install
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

Add a focused contract test for behavior changes, especially for schema validation, workspace isolation, score explainability, URL safety, ambiguity handling, packet no-submit guarantees, and immutable-ledger behavior. Ensure errors are useful without exposing profile contents.

Before opening a review, inspect the diff for accidental PII and ensure the documentation separates current behavior from planned work. Follow [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
