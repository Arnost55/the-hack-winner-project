---
name: build-provenance
description: Verify and document that a hackathon project was built within the event's rules. Checks git history against the event start time, flags pre-existing code, templates, copied snippets, third-party assets and AI-generated parts, and writes an honest disclosure section for the README. Use before submission, when a repo was started before the event, or when the rules mention pre-existing work or AI-tool use. Never rewrites history or hides origins.
---

# Build Provenance

Make the project's origins clear and defensible. Disclose, do not disguise.

## Inputs

- Repository path.
- Event start time with timezone, and the pre-existing code and AI-tool policy from the event brief. If missing, ask; do not assume.

## Workflow

1. Read the policy. Quote it. If silent, mark `unknown` and recommend asking organisers.
2. List commits with timestamps and authors (`git log --format='%H %an %aI %s'`). Convert to the event timezone.
3. Identify commits before the event start. For each, state what it contains.
4. Detect likely pre-existing or external material: starter templates, boilerplate, copied code, vendored libraries, datasets, fonts, images, and generated files. Use file dates, commit content, license headers, and package manifests as evidence.
5. Note AI-assisted work where the user confirms it. Do not guess authorship from style.
6. Check licenses of third-party assets and dependencies that ship with the project.
7. Classify each item: `built during event`, `pre-existing (disclosed)`, `third-party (licensed)`, `unknown`.
8. Write a `PROVENANCE.md` and a short README section (see `references/disclosure-template.md`).

## Hard rules

- Never rewrite, squash, or backdate history to change the apparent timeline. If the user asks, refuse and explain that it risks disqualification.
- Never remove evidence of pre-existing code. Disclose it.
- Do not claim code is original unless the user confirms it.
- Unknowns stay unknowns.

## Output

- `PROVENANCE.md`: policy quote, commit timeline, classified inventory, license notes, open questions.
- README disclosure section: short and plain.

## Acceptance criteria

- Every pre-event commit is explained.
- Third-party material has a license or is flagged `unknown`.
- AI assistance is disclosed as the rules require, using only user-confirmed facts.
- No history was altered.

## Example

"Commit a1b2c3 (two days before the event) adds the Next.js starter. Class: pre-existing, disclosed. Action: state in README that the project began from the official starter, and that all feature code was written after the event start."
