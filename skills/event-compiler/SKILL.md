---
name: event-compiler
description: "Compile one hackathon event page (Devpost, MLH or any organiser URL) into two artifacts: RUBRIC.md (exact criteria, weights, deadlines with timezone, submission fields, video limits, AI and pre-existing-code policy, every claim with its source URL) and PLAN.md (each criterion mapped to concrete demo evidence). Use after the event brief exists, before scoping or building. Records which rubric model the event actually uses. Stops and says so when rubric data cannot be retrieved; never infers or invents judging criteria."
---

# Event Compiler

Turn an event page into a sourced rubric and a plan that maps each criterion to
demo evidence. This skill never guesses a criterion: if the data is not
retrievable, it stops and says exactly what is missing.

## Inputs

- One event URL (Devpost, MLH or any organiser page), or the rulebook text.
- Optional: `event-brief.md` from `hackathon-kickoff`, sponsor track pages,
  the team's current project state.
- Optional: a signed-in Devpost MCP connection (`https://devpost.com/mcp`,
  OAuth). Without it, read the public page text the user provides.

## Workflow

1. **Identify the event and its organiser.** Record the URL, event name and
   dates. If the page is unreachable, ask the user to paste the text and stop
   until they do.
2. **Retrieve the rubric data from the official source only.** Judging
   criteria, weights, deadlines, submission fields, video limits, and the AI
   and pre-existing-code policies. If any of these cannot be retrieved, write
   `not retrievable` for that item, say where you looked, and do NOT fill it
   from memory of similar events.
3. **Classify the rubric model you found** (record it, do not apply a default):
   - `MLH-style`: equal weights across Technology, Design, Completion,
     Learning, and often an explicit statement that code quality is not
     judged.
   - `Devpost-sponsored`: frequently a pass/fail eligibility gate followed by
     equally weighted criteria; weights may be published or absent.
   - `weighted-criteria`: explicit per-criterion weights.
   - `unknown`: the page does not publish enough to tell - record `unknown`
     and say what would resolve it (organisers).
4. **Write `RUBRIC.md`** using the structure below. Every criterion line ends
   with its source URL or section.
5. **Write `PLAN.md`**: one row per criterion mapping it to concrete demo
   evidence (what a judge sees, where, and when in the demo), plus a
   risk column for any criterion with no evidence yet.
6. **Flag gaps, do not close them by guessing.** List every `not retrievable`
   or `unknown` item and what would resolve it.

## If the Devpost MCP is available

- Connect with the read scope only (`mcp:read`). The server declares
  `mcp:read` and `mcp:write`; never request `mcp:write` for this skill, and
  never call a write tool (`submit_project`, `register_for_hackathon` or any
  mutating tool). Submission is irreversible and visible to judges.
- Its tool inventory is not public, so discover the tools with `tools/list`
  after connecting and use only read tools. If a needed fact has no read
  tool, record it as `not retrievable` rather than inferring it.
- Sanitize anything you quote: no tokens, no personal data.

## Output: RUBRIC.md

- Event, organiser, URL, compiled-at timestamp.
- Rubric model found (one of the four above) and how it was determined.
- Criteria table: criterion, weight (or `equal` / `gate` / `not published`),
  source.
- Eligibility gates (hard pass/fail rules) with source.
- Deadlines with timezone, in the event's timezone and the user's local time.
- Submission fields and video limits, each with source.
- AI-tool and pre-existing-code policy, quoted or `not stated` with source.
- `not retrievable` and `unknown` list.

## Output: PLAN.md

- One row per criterion: criterion, demo evidence (what the judge sees),
  where in the demo, current status (`have` / `missing` / `partial`), owner.
- Top three evidence gaps and the next action for each.

## Acceptance criteria

- Every claim in RUBRIC.md carries a source URL or section.
- No criterion, weight or deadline appears that the source did not state.
- The rubric model is explicitly recorded, never assumed.
- A run where rubric data could not be retrieved says so and produces no
  invented criteria.
- No write tool is ever called, and no `mcp:write` scope requested.

## Failure handling

- **Page unreachable or login-walled:** ask for the pasted text; do not
  reconstruct the rubric from memory.
- **Rubric not published:** say so in RUBRIC.md and PLAN.md; map only to what
  is published (eligibility gates, submission requirements).
- **Sources disagree:** list the conflict with both sources and escalate to
  organisers; do not pick one silently.
- **Sponsor track pages missing:** compile the main rubric and mark sponsor
  tracks `not retrievable`; `sponsor-proof` handles them once the text exists.

## Examples

- "Criterion (Devpost page, 'Judging Criteria'): Impact - weight 25%. Source:
  https://devpost.com/... . Demo evidence: the before/after screen at 0:40."
- "AI-tool policy: not stated on the page -> unknown. Ask organisers in writing
  before relying on an AI-generated asset."
- "Rubric model: MLH-style (equal weights on Technology, Design, Completion,
  Learning; code quality explicitly not judged). Source: MLH rules page."
