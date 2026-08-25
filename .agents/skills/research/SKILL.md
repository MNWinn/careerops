---
name: research
description: Configure reviewed public job sources and explain transparent US-only CareerOps match ratings against a local profile.
---

# CareerOps research

Use an existing external CareerOps workspace with a profile already imported. Confirm the user's target companies/sources **before any network request**, and keep profile/result data outside Git. Source configuration itself is local-only; an explicit `research` command is the network action.

## Start with a minimized local context

If the user or an agent needs to understand the search direction, run this read-only command first:

```sh
node dist/bin.js research --workspace /absolute/path/outside/git --context --json
```

Use only the returned target roles, skills/preferences, and US constraints for planning. Do not expose or transmit name, email, identity, experience prose, evidence-card claims/sources, application answers, attachments, profile paths, or raw profile JSON.

## Add reviewed company-board sources

CareerOps supports a closed set of built-in connectors, not npm plugins or arbitrary scrapers. Check local capability metadata and configured sources without fetching:

```sh
node dist/bin.js sources available --workspace /absolute/path/outside/git
node dist/bin.js sources list --workspace /absolute/path/outside/git --json
```

For a known employer board, ask the user for a public Greenhouse board token or public Lever `SITE` identifier/board URL. If the host has native web research and the user explicitly permits it, it may locate a **public official employer board** and extract a public Greenhouse token or Lever site; do not crawl arbitrary pages, bypass access controls, guess private boards, use browser login tools, or use search-engine/LinkedIn/Indeed scraping. Without that permission/capability, ask the user to provide the public board URL/token/site.

Add only the reviewed public source after the user approves the local configuration:

```sh
node dist/bin.js sources add --workspace /absolute/path/outside/git --greenhouse public-board-token --label "Company name"
node dist/bin.js sources add --workspace /absolute/path/outside/git --lever public-site --lever-region global --label "Company name"
```

Adding makes no request. Configuration cannot supply code, packages, URL templates, custom headers, cookies, proxies, arbitrary hosts, or credentials.

## Optional USAJOBS discovery

USAJOBS is an opt-in official Search API connector, not general internet search. Explain that the user must obtain their own USAJOBS API access/key and comply with USAJOBS display/attribution/redistribution terms. Never ask them to paste a key or registered email value into chat, a command, a file, or a repository.

The user sets values privately in their own shell, then provides CareerOps only the two fixed CareerOps variable **names** (arbitrary secret names such as `GITHUB_TOKEN` are rejected):

```sh
node dist/bin.js sources add --workspace /absolute/path/outside/git --usajobs \
  --api-key-env CAREEROPS_USAJOBS_API_KEY \
  --email-env CAREEROPS_USAJOBS_EMAIL
```

At refresh time, CareerOps derives bounded USAJOBS `PositionTitle` requests from active-profile target roles plus US-only constraints. `--max-pages` is a total request budget for the entire USAJOBS refresh, not a per-role multiplier, and no more than 500 provider results are accepted. It sends no profile identity, contact details, evidence, experience, attachments, or resume text. It rejects missing, malformed, mixed, foreign, or ambiguous locations; retains only allowlisted public display fields; preserves USAJOBS attribution; and links the user back to USAJOBS to view/apply. Do not configure USAJOBS if transient runtime environment access is not acceptable.

## Refresh and report

After sources are configured, show the local-only source/query preview and ask for explicit confirmation before any refresh:

```sh
node dist/bin.js research --workspace /absolute/path/outside/git --preview --json
```

The preview lists enabled sources and exact bounded USAJOBS target-role/US query fields without reading key/email values or making a request. After explicit user confirmation, refresh configured sources:

```sh
node dist/bin.js research --workspace /absolute/path/outside/git --all --json
```

`--all` isolates sources: successful sources are indexed even if another source fails. Report source warnings without raw error bodies, headers, key values, or email values; include the safe request-progress/partial-inventory warning when present. Explain that listings unchanged under the same content, normalized output, parser/policy, and typed config receive local seen events rather than duplicate snapshots; failed/partial/query-scoped results never imply a job closed. Explain any apparent duplicate cluster as a conservative review aid that preserves every source's provenance. Do not add a duplicate active board/site target: remove the old local source before adding a replacement label/configuration.

The compatible one-off modes remain available when explicitly requested:

```sh
node dist/bin.js research --workspace /absolute/path/outside/git --jobs /absolute/path/outside/git/jobs.json
node dist/bin.js research --workspace /absolute/path/outside/git --greenhouse public-board-token
node dist/bin.js research --workspace /absolute/path/outside/git --lever public-site --lever-region global
```

For an installed package whose binary is on `PATH`, replace `node dist/bin.js` with `careerops`. `--jobs` accepts external synthetic/public JSON; the bundled `fixtures/jobs.synthetic.json` is the explicit in-checkout synthetic exception.

CareerOps does not promise broad scraping, automatic source discovery, background monitoring, application submission, or undocumented provider access. Report each role's deterministic score, confidence, blockers, matched evidence, missing evidence, source freshness/provenance, and any source warning. The rating is a transparent sorting aid—not a prediction of hiring outcomes—and no application was submitted.
