---
name: scope-to-demo
description: "Cut a hackathon idea down to a demonstrable scope: pick the core flow, freeze features, and plan a demo script. Use when time is short, scope is creeping, or deciding what to build versus mock."
---

# Scope to Demo

Turn an idea into the smallest build that demos convincingly, given the time
actually left. Freeze scope early; everything after the freeze is fix,
polish, or fallback — not new features.

## Inputs and prerequisites

- Time remaining (hours) and the hard deadline, with timezone.
- The idea in one or two sentences, plus target users/track if known.
- Official constraints that affect scope (required tech, categories) — only
  from official rules; if rules are unavailable, say so and scope without
  claiming compliance.

## Workflow

1. **State the one-line demo story:** who is it for, what problem, what the
   judge sees change on screen in under two minutes.
2. **Decompose into the golden path:** the 3–5 screens/steps the demo walks.
   Everything not on this path is out of scope for the build.
3. **Classify every feature** as must-build (on the golden path and visible),
   mock/stub (disclosed placeholder), or cut. Never fabricate integrations:
   a mocked service must be labelled mock in the plan and the demo.
4. **Time-box:** allocate the remaining hours across build, integration,
   rehearsal, and submission buffer (reserve at least 20%). If the must-build
   list does not fit, cut features — do not compress rehearsal to zero.
5. **Freeze:** write the frozen scope list with explicit "will not build"
   items. New ideas go to a later list; reopening scope requires removing
   something else of equal size.
6. **Demo script:** one page — opening line, click path, fallback line if a
   step fails, closing line. This script is the acceptance test for the build.
7. **Re-check at each milestone:** if the golden path is not demoable end to
   end, drop to the fallback scope (static/local version) immediately.

## Expected outputs

- One-line demo story and audience.
- Golden-path step list with must-build / mock / cut classification per item.
- Time allocation that fits the hours remaining, including rehearsal + buffer.
- Frozen scope statement and a one-page demo script.

## Acceptance criteria

- The golden path can be walked in the demo script without unbuilt features.
- Every mock or seed-data element is explicitly disclosed.
- The plan fits the stated time with rehearsal and submission buffer intact.
- Cut items are listed, not silently dropped.

## Failure and uncertainty handling

- **Estimate exceeds time:** cut scope now; say what was cut and why. Do not
  promise the full idea "if time permits" as the plan.
- **Requirements unclear (rules/track):** flag it as unknown; never invent
  judging criteria or technical requirements.
- **Integration risk unknown:** prototype the riskiest integration first; if
  it fails, fall back to a disclosed mock rather than claiming it works.

## Examples

- "Must-build: upload → summarise → share link. Mock: email delivery
  (disclosed). Cut: accounts, billing, mobile layout."
- "6 hours left: 3h build, 1h integration, 1h rehearsal, 1h submission buffer.
  Freeze list signed off before coding starts."
