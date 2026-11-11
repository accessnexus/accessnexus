# What we find in AI-generated Supabase apps

> DRAFT TEMPLATE. Lives in `docs/drafts/`, which is excluded from the docs build (`srcExclude`).
> Do not publish until every `{{PLACEHOLDER}}` is replaced with a real, measured value.
> Do NOT invent or round numbers. If a number is not measured, delete the sentence.

## Rules for filling this in

- Data comes only from consenting sources: audits people ran on their own projects and chose to share,
  or the opt-in anonymous telemetry (`accessnexus telemetry on`), which carries finding counts by id
  and never table names, URLs or row data.
- Report the sample: how many projects, how they were collected, over what period, and the bias
  (people who run an audit are not a random sample of Supabase users).
- The audit is heuristic. Say "flagged" and "reported", never "is vulnerable", unless confirmed by
  mode C (black-box) or by hand.
- Never name a project, a company, a person or a table. Aggregate only. Do not publish a group
  smaller than {{MIN_GROUP_SIZE}}.

## Summary

We looked at {{N_PROJECTS}} Supabase projects built with {{AI_TOOLS_OR_"AI coding agents"}} between
{{DATE_FROM}} and {{DATE_TO}}. {{HEADLINE_FINDING_IN_ONE_SENTENCE}}.

## How we measured

- Tool: `accessnexus audit` {{VERSION}}, modes {{MODES_USED}}.
- Source of the sample: {{HOW_PROJECTS_WERE_COLLECTED}}.
- What a "finding" is: one entry per finding id and table (`RLS_DISABLED`, `ANON_WRITE_ALL`, ...).
- Limits: heuristic scopes, `unclassified` counted separately, never as safe or as a hole.

## What we found

| Finding | Projects with at least one | Share of the sample |
| --- | --- | --- |
| `RLS_DISABLED` | {{N}} | {{PCT}} |
| `ANON_WRITE_ALL` | {{N}} | {{PCT}} |
| `ANON_READ_ALL` | {{N}} | {{PCT}} |
| `AUTHENTICATED_WRITE_ALL` | {{N}} | {{PCT}} |
| `FORCE_RLS_MISSING` | {{N}} | {{PCT}} |
| `GRANTS_WITHOUT_POLICIES` | {{N}} | {{PCT}} |
| `UNCLASSIFIED_POLICY` (needs a human) | {{N}} | {{PCT}} |
| `EXPOSED_TO_VISITOR` (mode C, confirmed from outside) | {{N}} | {{PCT}} |

Median number of tables per project: {{MEDIAN_TABLES}}. Projects with no critical finding: {{N}} ({{PCT}}).

## The patterns

For each pattern: what it looks like in SQL (a synthetic example, not taken from a real project), why
an AI assistant tends to produce it, and the fix in AccessNexus.

### 1. {{PATTERN_NAME}}

- Prevalence: {{N}} of {{N_PROJECTS}}.
- Synthetic example: `{{SYNTHETIC_SQL}}`
- Why it happens: {{EXPLANATION_SUPPORTED_BY_EVIDENCE_OR_MARKED_AS_HYPOTHESIS}}
- Fix: {{POLICY_BUILDER_AND_LINK_TO_DOCS}}

### 2. {{PATTERN_NAME}}

(repeat)

## What did not show up

{{THINGS_WE_EXPECTED_TO_FIND_AND_DID_NOT}}

## How to check your own project

```bash
npx accessnexus audit --project-ref <ref>
```

Link: [Is your Supabase leaking?](/guide/audit). Read-only, no row data, a few minutes.

## Caveats

- {{SAMPLE_BIAS}}
- Heuristic classification: {{UNCLASSIFIED_SHARE}} of policies could not be classified.
- Findings measure configuration at one point in time, not whether data was actually accessed.

## Disclosure

{{DISCLOSURE_NOTE_E.G._NO_PROJECT_WAS_NAMED_AND_AFFECTED_OWNERS_WERE_NOTIFIED_OR_NOT}}
