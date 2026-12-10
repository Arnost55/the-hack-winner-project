---
name: idea-selection
description: Choose a hackathon project idea by scoring candidates against the event's actual judging rubric, sponsor requirements, team skills, available data and what can be demonstrated in the time. Use after the event brief exists, when the user has several ideas or none, or asks which idea to build. Produces a ranked shortlist with reasons to reject the rest. Does not invent user research or market data.
---

# Idea Selection

Pick one idea that can be built, demonstrated, and scored well. Reject the rest with reasons.

## Inputs

- `event-brief.md` from `hackathon-kickoff`, or the rubric and rules pasted in.
- Team skills, hours, and tools available.
- 0 to 5 candidate ideas. If there are fewer than 3, generate more, then say which are yours.

## Workflow

1. Restate the rubric and weights from the brief. If none are published, state that and use equal weights, labeled as an assumption.
2. For each idea, write: the user, the problem, the one core journey, the data or APIs needed, and what the demo will show.
3. Score each idea 1 to 5 per rubric criterion using `references/scoring-sheet.md`. Give a one-line reason per score.
4. Run the kill checks: Can the core journey be built in the available hours? Does the riskiest dependency have a known working path? Is any rule at risk (pre-existing work, banned data, API limits)? Can the demo run without a live third-party service that may fail?
5. Check sponsor fit. A sponsor technology must be used for something real, not name-dropped.
6. Rank, pick one, and name the single riskiest assumption with a test that takes under an hour.
7. Write `idea-decision.md`. Hand off to `scope-to-demo`.

## Rules

- Never fabricate user interviews, market size, or competitor facts. If a claim needs evidence, mark it `unverified` and say how to check it.
- Do not pick the idea with the most features. Pick the one with the clearest demo.
- If two ideas tie, prefer the one with the smaller riskiest dependency.

## Output: idea-decision.md

- Rubric used and any assumptions.
- Scored table of all ideas.
- Chosen idea, one-sentence pitch, core journey.
- Why each other idea was rejected.
- Riskiest assumption and the quick test.

## Acceptance criteria

- Every score has a reason tied to a rubric criterion.
- At least one idea is rejected for a stated, specific reason.
- The chosen idea has a one-hour risk test.
- No invented evidence.
