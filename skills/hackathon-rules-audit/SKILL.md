---
name: hackathon-rules-audit
description: Audit a hackathon project against the official published rules before submitting. Use when verifying rules compliance, allowed APIs/tools, team or submission constraints, or when official rules are missing — never invent rules.
---

# Hackathon Rules Audit

Audit a hackathon project against the event's **official published rules** and
produce a clear pass/fix/stop list before submission.

## Inputs and prerequisites

- The official rules source: event page / rulebook URL, document, or pasted text.
- The project: repo path or submission draft (README, code, asset list).
- Optional: judge criteria, track definitions, deadline and timezone.

If no official rules source is available, say so explicitly and stop — do not
guess, approximate, or fill gaps from memory of other events. Ask the user to
provide the rules, and escalate the gap in the report.

## Workflow

1. **Collect official rules only.** Record each rule with its source
   (URL/section). Mark anything not present in the official source as
   *not stated* — never invent a rule, constraint, or eligibility condition.
2. **Classify every finding** as one of: official rule, organiser
   recommendation, or inference. Keep the three strictly separate; quote or
   paraphrase the official text for rules.
3. **Check the project against each rule:** allowed technologies/APIs,
   pre-existing code and assets, team size/composition, use of AI tools,
   data/privacy constraints, and required submission artefacts.
4. **Check submission mechanics:** deadlines and timezone, required fields,
   demo video length/format, repo visibility, and file-size limits — only
   where officially stated.
5. **List risks and unknowns:** rules that are ambiguous, silent, or
   unverifiable from the project artefacts. For each, state what evidence
   would resolve it and who could confirm it (organisers).
6. **Write the audit report** using the structure below, then stop and let
   the user decide fixes. Do not change code unless asked.

## Expected outputs

- Rules inventory: each official rule with source reference.
- Compliance table: rule → project evidence → status (pass / fix / unknown).
- Separate lists: recommendations (non-binding) and unknowns needing
  organiser confirmation.
- A short "safe to submit" verdict only when every official rule is pass.

## Acceptance criteria

- Every claimed rule cites an official source; no invented rules anywhere.
- Recommendations are never presented as rules.
- Unknowns are listed as unknowns, with the exact evidence needed.
- If official rules were unavailable, the report says so and no verdict is given.

## Failure and uncertainty handling

- **Rules unavailable or contradictory:** say so, quote what exists, stop,
  and escalate to the user/organisers. Never fabricate rules, research, or
  benchmarks to fill the gap.
- **Project evidence missing:** mark the rule *unknown*, not pass.
- **Disclose substitutes:** if the demo uses mocks, seed data, or placeholder
  services, list them under compliance notes instead of implying real
  integrations.

## Examples

- "Rule (event page, §3): 'Projects must be built during the event.' Evidence:
  git history starts before the event → fix: disclose pre-existing scaffold
  or start fresh, and confirm with organisers."
- "Not stated in official rules: whether external APIs are allowed → unknown;
  ask organisers before relying on them."
