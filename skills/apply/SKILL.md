---
name: apply
description: Build a review-only, evidence-grounded CareerOps application packet and optionally draft truthful application materials without submitting anything.
---

# CareerOps apply

Use an existing external CareerOps workspace and the user-supplied URL or exact known role name. From a repository clone after `npm run build`, invoke:

```sh
node dist/bin.js apply "<url-or-exact-name>" --workspace /absolute/path/outside/git
```

For an installed package whose binary is on `PATH`, the equivalent is `careerops apply ...`. A name must exactly and unambiguously match a previously researched title or company + title; suggestions are never selected automatically. A URL is fetched as public metadata only with safety checks. If detailed role content cannot be extracted, preserve the draft-limited warning and do not infer employer requirements or candidate claims.

After the command succeeds, read the generated packet and archive. Use only its cited evidence cards and the validated profile to help the user prepare reviewable drafts such as a tailored résumé bullet plan, cover-letter outline, or application-answer plan. Clearly label all such material as a draft, cite the supporting evidence, and ask the user to review it before saving it outside Git. Never invent accomplishments, qualifications, salary, eligibility, or employer requirements.

The packet and any drafts are never an application submission. Browser login automation, credential collection, CAPTCHA/MFA bypass, autofill, and submit are out of scope. Autofill/submit are intentionally deferred and would require explicit per-application consent if introduced.
