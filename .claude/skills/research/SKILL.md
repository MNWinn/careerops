---
name: research
description: Research supported public job sources and explain transparent US-only match ratings against a CareerOps profile.
---

# CareerOps research

Use an existing external CareerOps workspace with a profile already imported. Confirm the user's target companies or sources before making a network request, and keep all profile and result data outside Git.

1. Accept either an external JSON job file or a public Greenhouse board token. A token should come from a user-provided or publicly verified employer careers source; do not guess private boards or use credentials.
2. From a repository clone after `npm run build`, run one source at a time:

```sh
node dist/bin.js research --workspace /absolute/path/outside/git --jobs /absolute/path/outside/git/jobs.json
node dist/bin.js research --workspace /absolute/path/outside/git --greenhouse public-board-token
```

For an installed package whose binary is on `PATH`, replace `node dist/bin.js` with `careerops`. `--jobs` accepts external synthetic/public JSON; the bundled `fixtures/jobs.synthetic.json` is the explicit in-checkout synthetic exception.

CareerOps currently supports local job files and Greenhouse's public board API only. Do not describe it as a general internet crawler or use credentials, browser login automation, CAPTCHA/MFA workarounds, or telemetry. Report each role's score, confidence, blockers, matched evidence, missing evidence, and source freshness. Explain that the rating is a transparent sorting aid—not a prediction of hiring outcomes—and that no application was submitted.
