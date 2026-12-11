---
name: idea-council
description: "Run a fast, single-round idea council for a hackathon: three parallel scouts generate six niche, sponsor-aware, shippable pitches, one critic kills the weak ones and mutates the survivors, then the best two are scored and the winner is written to IDEA.md. Use when the user has an event theme, time limit and sponsor tracks and needs one buildable idea without multi-round debate."
---

# Idea Council

One deterministic pass from context to one chosen idea. No web browsing, no debate loops.

## Step 0: ask only for missing essentials

Ask only for what is missing, in one message:
- Theme or track.
- Time limit (hours).
- Sponsor tracks, prizes or APIs.

Accept "none" or "open" immediately and proceed without asking again. Never block on optional details.

## Step 1: Wave 1, three scouts in parallel

Spawn `council-niche-hunter`, `council-sponsor-analyst` and `council-scope-killer` CONCURRENTLY in ONE turn: three tool calls in a single message, never one after another. Hand each the same context (theme, hours, sponsors). No web browsing by the orchestrator or the scouts.

Expect exactly 6 pitches back (2 each).

## Step 2: Wave 2, one critic pass

Pass all 6 pitches to `council-critic` ONCE, in one prompt. It returns kill reasons plus the top 2 mutated survivors. Do not run a second round, do not re-spawn scouts, do not debate. If the critic returns fewer than 2 survivors, use what it returned.

## Step 3: final verdict

Score the 2 surviving mutated pitches against `../idea-selection/references/scoring-sheet.md` (1-5 per criterion, one-line reason per score). Reject any idea scoring 1 on feasibility or rule risk.

Output:
- A crisp comparison table: criterion, pitch A, pitch B, winner.
- Recommendation #1 with the single riskiest assumption and a one-hour test.
- Write the chosen idea to `IDEA.md`: one-sentence pitch, target user, core demo moment, sponsor hook, build plan, cut list.

## Step 4: handoff

Tell the user they can immediately run `scope-to-demo` and `hackathon-kickoff` next using `IDEA.md`.

## Rules

- Deterministic: same context in, same structure out.
- Exactly one critic pass. Multi-round debate loops are forbidden.
- Never invent sponsor APIs, rules or judging criteria; mark unknowns as `unknown`.
- Keep output operational. No fluff.
