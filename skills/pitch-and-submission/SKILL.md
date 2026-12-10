---
name: pitch-and-submission
description: "Prepare the hackathon pitch, demo script and submission package: README, screenshots or video outline and a rules checklist. Use when packaging a submission or rehearsing the final pitch."
---

# Pitch and Submission

Package the project so judges can evaluate it without you in the room, and
rehearse a pitch that matches what the submission actually contains.

## Inputs and prerequisites

- Official submission requirements and deadline (with timezone) — only from
  official sources. If rules are unavailable, say so, submit the best-effort
  package, and flag every unverified requirement as unknown.
- Demo script and disclosure list (mocks, seed data, pre-existing code).
- Working demo or its recorded backup.

## Workflow

1. **Build the submission checklist from official rules only.** Each field,
   artefact, and format requirement cites its official source. Anything not
   officially stated goes in an "assumed" section, clearly labelled — never
   invent requirements or criteria.
2. **Write the README:** what it is, the one-line problem/solution, how to
   run it, tech used, and honest disclosures (mocks, seed data, pre-existing
   code, AI-tool usage where rules ask). No fabricated benchmarks, metrics,
   or user numbers — use only measured or clearly-labelled illustrative ones.
3. **Capture proof:** screenshots or a short demo video outline following the
   golden path, plus the offline backup if the live demo is risky.
4. **Write the pitch script:** hook (problem), demo (golden path), key
   differentiator, closing line. Time it; cut to fit the slot with margin.
5. **Cross-check claims:** every claim in the pitch/README must be traceable
   to the built project or labelled as roadmap/vision. Remove or qualify
   anything that is not true of the submitted build.
6. **Final pass:** verify links open, repo visibility per rules, file sizes,
   deadline timezone conversion, and that the submission matches the pitch.
   Submit early enough to absorb a failure; keep a timestamped copy.

## Expected outputs

- Submission checklist with official-source references and unknowns flagged.
- README with run instructions and disclosures section.
- Screenshots/video (or outline + backup) matching the demo script.
- Timed pitch script whose claims match the submitted build.

## Acceptance criteria

- Every required artefact present; every unverified requirement labelled unknown.
- No fabricated rules, metrics, integrations, or testimonials anywhere.
- Mocks/seed data disclosed in README and, where relevant, in the pitch.
- Pitch runs within its time slot in rehearsal, with the demo backup ready.

## Failure and uncertainty handling

- **Rule or format unknown:** state it, choose the safer option, and note the
  assumption in the checklist — do not present the assumption as official.
- **Demo breaks late:** switch to the labelled backup; adjust the pitch to
  disclose it rather than describing the backup as live.
- **Deadline risk:** submit the checkpoint version first, then improve if
  time remains; never let a perfect package miss the deadline.

## Examples

- "README §Disclosures: 'Email sending is mocked locally; seed dataset of 200
  rows is synthetic.'"
- "Checklist: 'Video ≤ 3 min (official, §Submission). Demo length: not stated
  → assumed ≤ 5 min, flagged unknown, organisers asked.'"
