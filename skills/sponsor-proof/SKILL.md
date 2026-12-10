---
name: sponsor-proof
description: "Turn a sponsor-track prize into provable integration: one row per requirement with eligibility gate, runtime action, observable output, demo timestamp, code path and official doc URL, plus a removal test and an early timeboxed spike on the riskiest real call. Use when targeting a sponsor prize, before UI work starts, or when deciding whether an integration is real or a single-endpoint wrapper."
---

# Sponsor Proof

Sponsor tracks are separate, smaller prize pools, and judges penalise
single-endpoint wrappers. This skill turns a sponsor prize into evidence that
something real happens at runtime: a requirement table, a removal test, a
spike on the riskiest call, and sanitized proof. Never fabricate sponsor
usage; an integration that does not work is reported as not working, with the
error text or status code that shows it.

## Inputs and prerequisites

- The event brief from `hackathon-kickoff` (track list, sponsor, prize, deadline).
- The official sponsor track rules and judging criteria text, plus the
  sponsor's developer documentation (exact URLs, not memory of them).
- Sandbox/test credentials, quota limits and test data, if the sponsor provides them.
- Repo path or prototype, and the demo script if one exists.

If the rules or the sponsor docs are unavailable, say so, mark the affected
cells `unknown`, and advise asking the organisers or the sponsor booth. Do not
invent endpoints, limits or requirements.

## Workflow

1. **Quote the prize requirement verbatim**, with its source (rules URL or
   section). Split it into separate requirements; each becomes one table row.
2. **Fill one row per requirement** using `references/evidence-table.md`:
   eligibility gate, runtime action, observable output, demo timestamp, code
   path, official documentation URL, status (`real` / `mock` / `unknown`),
   evidence.
3. **Check the eligibility gate first.** Hard gates (track membership, required
   SDK or cloud, team or submission constraints) stop the work even if the
   integration would be impressive. Record pass, fail, or unknown with source.
4. **Name the runtime action** precisely: endpoint or method, the user flow
   that triggers it, and the code path that performs it. "Read their docs" or
   "used their SDK somewhere" is not an action.
5. **Name the observable output**: what a judge can see on screen, in a
   receipt, or in a log line during the demo.
6. **Apply the removal test.** If the sponsor service disappeared, what
   meaningful part of the user's result changes? If the answer is nothing, the
   integration is not real, and the row says so in plain words.
7. **Record build-time versus runtime use.** Read the rules: some events
   require the product itself to call the sponsor's service at runtime, not
   merely the coding agent during development. Write which one the event
   requires, with source. If the rules do not say, mark it `unknown` and advise
   asking the organisers before building on an assumption.
8. **Spike the riskiest real call early and timeboxed**, before any UI work:
   authentication, quota, and sandbox/test data. Exit condition is one real
   successful call with a captured response, or a documented failure with the
   exact error.
9. **Emit sanitized evidence**: test request ID, public receipt, response
   status and latency, redacted log excerpt. Never paste keys, tokens, or
   personal data into the table, README, or demo.
10. **Re-check the table at feature freeze and before submission.** Update
    statuses with what is actually true, not with what was planned.

## Expected outputs

- The completed requirement table (one row per requirement, no empty cells).
- A removal-test answer per row, with `not real` stated explicitly where
  nothing changes.
- The recorded build-time/runtime mode for this event, with source or `unknown`.
- A spike log: what was tried, auth/quota/sandbox findings, and the raw error
  text for anything that failed.
- A short list of sanitized evidence (request IDs, receipts, status codes).

## Acceptance criteria

- Every row cites an official documentation URL, or is marked `unknown`.
- Every `real` row has an observable output, a code path, and evidence.
- Every row has a removal-test answer; rows where nothing changes are labelled
  as not real integrations.
- Mock or simulated output is labelled `mock` and never passes a real-use gate.
- No cell describes intended behaviour as achieved.
- No secrets, tokens, or personal data appear in the table or the demo assets.

## Failure and uncertainty handling

- **Call fails:** keep the row as not working, with the status code and error
  text. Do not soften it to "in progress" or "should work".
- **Auth or quota blocked:** mark blocked with the exact error, escalate to the
  sponsor booth or organisers, and state the fallback (disclosed mock) plainly.
- **Rules ambiguous about runtime versus build-time:** mark `unknown`, ask
  organisers or the sponsor representative, and record the answer with its
  source and time.
- **Mock only:** label it `mock`, say the sponsor integration is not working,
  and never enter it as real.
- **No official docs:** say so; do not invent an endpoint, a limit, or a URL.

## Examples

- "Requirement (rules §4): 'Use Sponsor X's speech API in the product.'
  Runtime action: `POST /v1/transcribe` from the upload flow. Observable:
  transcript plus request ID on the result screen. Code path:
  `src/api/transcribe.ts:41`. Status: `real`. Evidence: `req_123`, 200 OK,
  1.2 s. Removal test: without it there is no transcript, so the core result
  disappears."
- "Requirement: 'Integrate Sponsor Y payments.' The call is a local stub.
  Status: `mock`. Removal test: nothing changes for the user, so this is not a
  real integration; say that instead of claiming the prize requirement."
- "Rules do not say whether the product must call the service at runtime or
  whether build-time use counts: `unknown`, ask the organisers before
  designing around it."
