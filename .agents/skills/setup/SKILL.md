---
name: setup
description: Conduct a privacy-conscious CareerOps intake, build a reusable job-search profile, and import it into an external workspace.
---

# CareerOps setup

Use this skill to create or update a reusable local CareerOps profile. Begin by confirming an explicit workspace outside every Git work tree; never place personal data in this repository.

1. If the user has not supplied a valid profile JSON file, conduct a concise, conversational intake. Gather only job-search details needed by the schema: target roles, US location/work-authorization constraints, skills, relevant experience, preferences, and source-backed evidence cards. Do not solicit protected characteristics, government identifiers, passwords, account credentials, API keys, or unrelated sensitive data.
2. Summarize the proposed profile for the user to review. Do not invent experience, achievements, skills, eligibility, or evidence. After approval, write the profile JSON outside Git (for example, alongside the selected workspace), not under this clone.
3. From a repository clone after `npm run build`, import the approved file:

```sh
node dist/bin.js setup --workspace /absolute/path/outside/git --profile /absolute/path/outside/git/profile.json
```

For an installed package whose binary is on `PATH`, the equivalent is `careerops setup ...`. `fixtures/profile.synthetic.json` is the only in-checkout synthetic profile example; it is not a real profile.

4. Before planning research, use the local read-only context view if useful:

```sh
node dist/bin.js research --workspace /absolute/path/outside/git --context --json
```

It exposes target roles, skills/preferences, and US constraints only. It intentionally excludes name, email, identity fields, experience prose, evidence claims/sources, answers, attachments, and profile paths.

Before reporting success, verify that the profile was validated and that the command reports an immutable profile version, evidence-card count, preferences, and US-only constraints. Do not send profile data to a service or imply that setup enables application submission, broad scraping, or automatic submission.
