# Sponsor evidence table

One row per sponsor requirement. Copy the template into the project notes and
fill every cell; an empty cell is an `unknown`, never a pass.

| Requirement | Eligibility gate | Runtime action | Observable output | Demo timestamp | Code path | Official doc URL | Status (real/mock/unknown) | Evidence |
|---|---|---|---|---|---|---|---|---|
| <verbatim requirement + rules source> | <pass / fail / unknown + source> | <endpoint or method + triggering user flow> | <what a judge sees on screen, receipt, or log> | <mm:ss in the demo script> | <file:line or module> | <exact URL> | <real / mock / unknown> | <request ID, status code, redacted log> |
|  |  |  |  |  |  |  |  |  |

## How to fill

- **Requirement:** quote the prize text verbatim and cite the rules URL or
  section. Split compound sentences into separate rows.
- **Eligibility gate:** hard constraints from the track (membership, required
  SDK or cloud, submission limits). `fail` stops the work even if the
  integration would be impressive.
- **Runtime action:** the actual call or operation and the user flow that
  triggers it. "Read their docs" or "used their SDK" is not an action.
- **Observable output:** something visible during the demo, not an internal
  variable. Say where it appears (screen, receipt, log).
- **Demo timestamp:** when it happens in the demo script, so the proof is
  findable in the recording.
- **Code path:** `file:line` or module that performs the call, so the claim is
  checkable in the repo.
- **Official doc URL:** the sponsor's own page for that endpoint or feature.
  If none exists, write `unknown`; never invent a URL.
- **Status:** `real` only when a genuine call succeeded and its output is
  observable. `mock` for stubs, fixtures, or simulated responses. `unknown`
  when unverified.
- **Evidence:** sanitized request ID, public receipt, status code, latency, or
  a redacted log excerpt. Never keys, tokens, or personal data.

Also record, once per event: **build-time or runtime use** required by the
rules, with its source, or `unknown` plus "ask the organisers".

## Removal test

For each row, ask: if the sponsor service disappeared right now, what
meaningful part of the user's result changes?

- **Something meaningful changes** (the core output is gone or degraded):
  the integration is real; write what changes.
- **Nothing changes:** the integration is not real. Write `not real` in the
  row, and do not present it as satisfying the sponsor requirement. A wrapper
  around one endpoint that nothing depends on is exactly this case.
- **Cannot be determined:** mark `unknown` and state what evidence would
  settle it (e.g. a demo run with the service key removed).

Run the test by actually disabling or stubbing the sponsor call and walking
the demo path, not by reasoning about it. Record the observed difference.

## Build-time versus runtime

| Mode | What it means | How to check |
|---|---|---|
| Build-time | The coding agent used the sponsor tool while developing; the shipped product may never call it | Rules say "may use", "for development", or say nothing about runtime |
| Runtime | The product itself calls the sponsor service while the user uses it | Rules say "in your product", "at runtime", or the judging criteria describe the user flow |
| Unknown | The rules do not state it | Mark unknown, ask the organisers or sponsor booth, record the answer with source and time |

Mock or simulated output is labelled `mock` and never passes a real-use gate.
