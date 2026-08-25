---
name: apply
description: Build an evidence-grounded CareerOps packet and, for eligible researched Greenhouse roles, guide strict public-form review and local-only manifest/consent preparation without claiming a submission.
---

# CareerOps apply

Begin with an explicit external workspace outside every Git work tree. Do not place profiles, application data, resumes, cover letters, packets, manifests, consent artifacts, SQLite files, credentials, or job-seeker work in this repository.

## Packet first

For a URL or exact known role name, from a repository clone after `npm run build`, run:

```sh
node dist/bin.js apply "<url-or-exact-name>" --workspace /absolute/path/outside/git
```

For an installed package whose binary is on `PATH`, use `careerops apply ...`. A name must exactly and unambiguously match a previously researched title or company + title; suggestions are never selected automatically. A URL is fetched as public metadata only with safety checks. If detailed role content cannot be extracted, preserve the draft-limited warning and do not infer employer requirements or candidate claims.

For a Greenhouse role, first confirm the user wants the public board research request, then research it. After that, use the local-only selector (it makes no request):

```sh
node dist/bin.js research --workspace /absolute/path/outside/git --greenhouse public-board-token
node dist/bin.js apply --workspace /absolute/path/outside/git --greenhouse public-board-token --job-id public-job-post-id
```

The job ID is the Greenhouse public job-post ID, not `internal_job_id`. Read the generated packet before doing anything else. Stop if it is non-US, blocked, draft-limited in a way that prevents honest review, or otherwise unsuitable. Use only cited evidence and the reviewed profile for any draft materials. Never invent accomplishments, qualifications, salary, eligibility, or employer requirements.

Packets from Lever, USAJOBS, local files, and generic URLs remain review-only. CareerOps can select their already-indexed snapshots by exact known name, but it does not inspect their application forms, use their credentials, automate a browser, or claim an application path. USAJOBS packets retain attribution and should send the candidate back to the official USAJOBS listing to view/apply.

## Greenhouse public-form and local-manifest review

This optional path is only for an eligible US-only Greenhouse packet. Explain before each network request that `inspect` calls Greenhouse's documented anonymous public `?questions=true` GET; it does not submit an application.

```sh
node dist/bin.js greenhouse inspect --workspace /absolute/path/outside/git --packet packet_<id> --json
```

Review the result without copying raw labels into a public chat/log. If its safety status is `manual-required`, **stop**. Refuse to collect, infer, draft, classify with a model, or answer any EEO/demographic, race/ethnicity, sex/gender, veteran, disability, religion, sexual-orientation, medical/accommodation, government-ID, citizenship/immigration, biometric/photo, criminal/background, location/geocoding, custom, unknown, localized, or free-text question. Direct the candidate to the employer's official flow for manual handling.

If and only if the status is `preparable`, collect only user-approved standard non-sensitive data: first name, last name, email, optional phone, and an existing user-provided resume or cover-letter file. Do not request passwords, API keys, browser cookies, MFA/CAPTCHA material, SSNs, dates of birth, or attachment contents. Confirm the exact data summary with the candidate before writing a narrow JSON file **outside Git**:

```json
{
  "schemaVersion": 1,
  "answers": {
    "first_name": "Approved value",
    "last_name": "Approved value",
    "email": "approved@example.test",
    "phone": "555-0100"
  },
  "attachments": {
    "resume": "/absolute/path/outside/git/resume.pdf"
  }
}
```

The file and any resume/cover letter must be regular non-symlink files outside Git. Then prepare the private local artifact:

```sh
node dist/bin.js greenhouse prepare \
  --workspace /absolute/path/outside/git \
  --form form_<id> \
  --data /absolute/path/outside/git/application-data.json \
  --json
```

Read only the safe returned IDs/counts. Do not print, echo, commit, or copy raw answers, paths, filenames, attachment contents, hashes, manifest JSON, or consent JSON into chat or a repository.

## Explicit consent and honest handoff

After the candidate reviews the packet and manifest summary, they—not an agent—must type the exact approval phrase in a foreground terminal to create a short-lived local consent:

```sh
node dist/bin.js greenhouse consent \
  --workspace /absolute/path/outside/git \
  --manifest manifest_<id> \
  --expires-in 10m \
  --approval "I APPROVE ONE GREENHOUSE APPLICATION FOR manifest_<id>"
```

The candidate can inspect its local validity without exposing answers:

```sh
node dist/bin.js greenhouse status --workspace /absolute/path/outside/git --consent consent_<id> --json
```

Do **not** claim that consent sends anything. Greenhouse's documented application POST requires an employer-owned Job Board API key. CareerOps deliberately never accepts credentials, cookies, browser state, a proxy, or an undocumented endpoint; `greenhouse send --execute ...` refuses before any network request. Never ask for a key or try to work around that gate. Direct the candidate to the employer's official application flow, and never claim a result, acceptance, rejection, receipt, or reconciliation outcome unless the employer independently returns one to the candidate.
