---
name: demo-reliability
description: "Make a hackathon demo reliable: rehearse the golden path, pin fallbacks, disclose mocks and seed data, and build an offline backup. Use before judging demos or whenever the live demo must not fail."
---

# Demo Reliability

A demo that fails live scores worse than a modest demo that works. Make the
golden path boringly reliable, with rehearsed fallbacks for every external
dependency.

## Inputs and prerequisites

- The demo script (golden path steps in order).
- List of external dependencies: APIs, networks, accounts, third-party
  services, hardware.
- Official rules if they constrain recording/streaming — only from official
  sources; if unavailable, say so and proceed without claiming compliance.

## Workflow

1. **Rehearse the golden path end-to-end** at least twice, exactly as scripted,
   on the actual demo machine and network where possible. Log every hiccup.
2. **Inventory failure points:** each external call, login, or load step.
   For each, define a fallback: cached/local data, screenshot/video backup,
   or a disclosed stub.
3. **Pin and freeze:** lock dependencies/versions, seed deterministic demo
   data, and disable auto-updates on the demo machine. No code changes after
   the final rehearsal except critical fixes — then re-rehearse.
4. **Disclose substitutes:** every mock, stub, seed dataset, or pre-recorded
   segment is listed and, where relevant, said aloud during the demo. Never
   present mocked or seed data as a live integration.
5. **Offline backup:** export the demo assets (screenshots, short video,
   local copy of data) so the story survives total network/service failure.
   Test opening the backup with Wi-Fi off.
6. **Timing check:** run the full demo against the clock. Cut or pre-warm
   anything that risks overrunning; prepare a one-line recovery script for
   the common failures ("let me show the recorded path while this loads").
7. **Handover note:** where the backup lives, how to start the fallback, and
   who owns each step if something breaks.

## Expected outputs

- Rehearsal log: runs, timings, failures found and fixed.
- Dependency/fallback table: step → external risk → fallback → trigger.
- Disclosure list of mocks, seed data, and pre-recorded segments.
- Offline backup verified working without network.

## Acceptance criteria

- Golden path completed twice in a row within the time limit.
- Every external dependency has a rehearsed fallback.
- All substitutes are disclosed in the demo and in the submission materials.
- Offline backup opens and tells the same story.

## Failure and uncertainty handling

- **A step fails in rehearsal:** fix or fall back immediately; never rely on
  "it will probably work live". If it cannot be made reliable, cut it from
  the script and disclose the cut.
- **Service status unknown:** assume it can fail; the fallback is mandatory,
  not optional.
- **Never fabricate results:** if a live call fails, use the labelled backup
  and say so — do not present old output as fresh output.

## Examples

- "API step → fallback: local cached response labelled 'offline sample'."
- "Wi-Fi off test: backup PDF walked through in 90 seconds; rehearsed twice."
