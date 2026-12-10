---
name: hackathon-kickoff
description: Run at the very start of a hackathon, before choosing an idea or writing code. Reads the official rules, judging rubric, tracks, sponsor requirements and deadline, then produces an event brief and a time-boxed plan. Use when the user says a hackathon is starting, shares an event page or rulebook, or asks how to plan the event. Never invents rules.
---

# Hackathon Kickoff

Turn an event page into a sourced brief and a realistic timeline, before any code is written.

## Inputs

- Official rules source: URL, rulebook, or pasted text.
- Team size, skills, and available hours.
- Optional: sponsor track docs, judging rubric, prize list.

If no official source is provided, ask for it. Do not fill gaps from memory of other events.

## Workflow

1. Collect facts from the official source only. Record each with its source (URL or section).
2. Label every item as `official rule`, `organiser recommendation`, or `inference`.
3. Extract: start and end time with timezone, submission deadline, required artifacts, judging criteria and weights, tracks and sponsor prizes, pre-existing code policy, AI-tool policy, team limits, allowed APIs and data.
4. List unknowns and ambiguities. For each, state who can answer (organisers) and what changes if the answer is no.
5. Compute available build hours: total time minus sleep, meals, travel, setup, and a submission buffer of at least 10% of the total.
6. Draft a timeline with checkpoints (see `references/timeline-template.md`).
7. Write `event-brief.md` and stop. Do not pick an idea here; hand off to `idea-selection`.

## Scope boundary (no overlap with other skills)

This skill owns **event intake**: official sources -> `event-brief.md` (rules, rubric as published, tracks, deadlines). It does not compile a per-criterion rubric document or map criteria to demo evidence - that is a separate event-compiler job (`hackathon-kickoff` brief -> `RUBRIC.md` + `PLAN.md`), and no event-compiler ships in hackkit today. Downstream: `idea-selection` picks the idea, `scope-to-demo` freezes scope, `sponsor-proof` proves sponsor-track use, `demo-reliability` and `pitch-and-submission` close out. If a future skill duplicates rubric extraction, fold it here instead of shipping both.

## Output: event-brief.md

- Event summary and deadlines (with timezone).
- Rules table: rule, source, type (official / recommendation / inference).
- Judging criteria with weights if published.
- Submission checklist.
- Unknowns for organisers.
- Time budget and checkpoints.

## Acceptance criteria

- Every rule has a source. Anything unsourced is marked `not stated`.
- Deadlines include timezone and are converted to the user's local time.
- Pre-existing code and AI-tool policies are either quoted or listed as unknown.
- The plan reserves a submission buffer.

## Failure handling

- Rules missing or contradictory: report what exists, list the conflict, stop, ask the user.
- Rubric not published: say so. Do not guess weights.
- Page unreachable: ask the user to paste the text.

## Example

"Rule (rules page, section 3): projects must be started during the event. Status: official. Impact: do not reuse a private starter repo without confirming with organisers."
"Not stated: whether external paid APIs are allowed. Unknown. Ask organisers before relying on one."
