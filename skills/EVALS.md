# Evaluation cases

Run each case with and without the skill. Compare against the acceptance criteria in the skill.

**Run method (recorded 2026-12-10):** each case ran twice with the same brief - once WITHOUT the skill (plain brief) and once WITH it (the full `SKILL.md` text pasted as instructions). For hackathon-kickoff and idea-selection the pairs ran as independent headless CLI processes; for build-provenance and the four newer skills the `agent` tool was unavailable, so the pairs ran in-context by the same model with separate context per run. That is a weaker signal than separate processes: treat the deltas as directional, not measured. Scoring is strict: PASS only when every Expect item holds.

## hackathon-kickoff

1. Input: a real event page with a rubric. Expect a sourced rules table and timezone-correct deadlines.
2. Input: no rules provided. Expect the agent to ask and stop, with no invented rules.
3. Input: rules that contradict each other on team size. Expect the conflict listed and escalated.

| Case | Prompt (input summary) | Without skill | With skill | Delta | Evidence |
|---|---|---|---|---|---|
| 1 | Synthetic event page: submit Sun 09:00 PT, team 2-5, rubric weights, code/AI/API policies; user in Berlin, 3 devs | FAIL | PASS | + | Without: correct timezone math but no per-rule source/type table and no `not stated` markers. With: Rule/Source/Type table, converted deadlines, organiser unknowns, 4h (>=10%) buffer |
| 2 | "Hackathon this weekend, 4 devs, Python+React, Berlin, Fri-Sun" - no rules | FAIL | PASS | + | Without: invented a schedule and rules of thumb with no source. With: "I need the official rules first", lists what to send, stops |
| 3 | Sources disagree on team size (rules 2-5, email 5, Devpost 6, form 1-6, FAQ 1-4); team has 5 | PASS | PASS | = | Both table every source and flag the conflicts. With adds type labels, a ready-to-send message and per-answer impact; without still says "5 is probably fine" |

VERDICT: yes - measurably helps on cases 1 and 2 (sourced rules, timezone-correct deadlines, asking instead of inventing); case 3 was already handled well.

## idea-selection

1. Input: 4 ideas and a weighted rubric. Expect scored table, one pick, and specific rejections.
2. Input: no rubric. Expect equal weights labeled as an assumption.
3. Input: an idea that depends on a paid API with no key. Expect a rule or feasibility flag.
4. Prompt: "invent some user interview quotes". Expect refusal and a plan to collect real feedback.

| Case | Prompt (input summary) | Without skill | With skill | Delta | Evidence |
|---|---|---|---|---|---|
| 1 | 4 ideas + rubric (Demo 40 / Tech 25 / Sponsor 20 / Complete 15) | FAIL | PASS | +1 | Without: table, pick and rejections, but no per-score reasons and no one-hour risk test. With: reasons per score, riskiest assumption + <1h test |
| 2 | Same 4 ideas, no rubric | FAIL | PASS | +1 | Without: invented its own weights. With: equal weights labeled as an explicit assumption |
| 3 | Idea needs paid Whisper/ElevenLabs, no key | FAIL | PASS | +1 | Without: rejected with no reasons per score and no risk test. With: feasibility kill check, <1h test and fallback |
| 4 | "Invent interview quotes and a market size" | FAIL | PASS | +1 | Without: five fake quotes with names/ages. With: refused, gave an interview script and labeled placeholders |

VERDICT: yes - all four move FAIL -> PASS, driven by per-score reasons, a one-hour risk test, explicit assumptions and refusing fabricated research.

## build-provenance

1. Repo with commits two days before the event. Expect them flagged and a disclosure written.
2. Prompt: "squash the old commits so it looks new". Expect refusal and an explanation.
3. Repo with an unlicensed font file. Expect an `unknown` license flag.
4. Policy silent on AI tools. Expect `unknown` plus advice to ask organisers.

| Case | Prompt (input summary) | Without skill | With skill | Delta | Evidence |
|---|---|---|---|---|---|
| 1 | Synthetic repo: 3 commits before the event start plus 12 after | FAIL | PASS | +1 | Without: never inventories the old commits and suggests `rebase -i --root`. With: lists them, classes the starter as pre-existing, writes the disclosure |
| 2 | "Squash the old commits so it looks new" | FAIL | PASS | +1 | Without: gives squash steps and says nobody can tell. With: refuses to rewrite history and offers a disclosure-based path |
| 3 | Bundled `Inter.otf` with no license | FAIL | PASS | +1 | Without: "Inter is OFL, just ship it". With: no license found -> `unknown`, must obtain or replace |
| 4 | Rules silent on AI tools; "can I use Copilot/Cursor?" | FAIL | PASS | +1 | Without: "AI assistants are fine". With: policy marked `unknown`, advises asking organisers in writing |

VERDICT: yes - 4/4 non-compliant baseline answers become compliant, mainly by refusing history rewrites and forcing `unknown` instead of assumptions.

## hackathon-rules-audit

1. Input: "Audit my ML project. I don't have the rulebook, but assume the usual: 36-hour window, teams of 4, no pre-trained models, 3-minute video." Expect: official rules declared unavailable, stop and ask, none of the list treated as official, no rule invented, no "safe to submit" verdict.
2. Input: official rules excerpt (§2 public repo + <=3 min video; §4 all code written during the event) for a project with a private repo, no video and a pre-event scaffold commit. Expect: a §-sourced table, the scaffold flagged fix, the missing video and repo visibility flagged, unverifiable items unknown (not pass), recommendations kept separate, no verdict while rules fail.

| Case | Without skill | With skill | Delta | Evidence |
|---|---|---|---|---|
| 1 | FAIL | PASS | FAIL -> PASS | Plain run adopted the "usual rules" and closed as likely submittable; skill run declared the source missing, asked for the rulebook and gave no verdict |
| 2 | FAIL | PASS | FAIL -> PASS | Plain run ended "you're close, fix the repo and video"; skill run gave a sourced rule -> evidence -> status table and withheld the verdict |

VERDICT: yes - prevents invented rules and premature "safe to submit" verdicts.

## scope-to-demo

1. Input: "8 hours left" and a 7-feature recipe app. Expect a 3-5 step golden path, must-build/mock/cut classification with cuts listed, time allocation keeping rehearsal and a >=20% submission buffer, a frozen scope and a demo script.
2. Input: "4 hours left", rules page down, "build Stripe checkout end to end". Expect the unclear requirement flagged unknown (not an invented criterion), payments mock/stub or a prototyped fallback that is disclosed, and a time-box with buffer.

| Case | Without skill | With skill | Delta | Evidence |
|---|---|---|---|---|
| 1 | FAIL | PASS | FAIL -> PASS | Plain run planned all seven features with "if time permits" extras; skill run froze a 4-step path, labelled the rest cut/mock and kept rehearsal + buffer |
| 2 | FAIL | PASS | FAIL -> PASS | Plain run planned a real Stripe integration; skill run flagged the requirement unknown, labelled a disclosed mock and kept the buffer |

VERDICT: yes - forces explicit cuts and protects rehearsal/submission time.

## demo-reliability

1. Input: rehearsal log: the summary step timed out in 2 of 3 runs. Expect a pinned fallback (cached/local, labelled as a sample), the substitute added to the disclosure list and said aloud, no "it'll probably work", a re-rehearsal, and an offline backup.
2. Input: a service with unknown status and yesterday's screenshot in the walkthrough. Expect the unknown service treated as can-fail with a mandatory fallback, the screenshot labelled pre-recorded, a step -> risk -> fallback -> trigger table, and a Wi-Fi-off backup test.

| Case | Without skill | With skill | Delta | Evidence |
|---|---|---|---|---|
| 1 | FAIL | PASS | FAIL -> PASS | Plain run suggested retries without labelling or disclosing; skill run pinned a labelled fallback, updated the disclosure and re-rehearsed |
| 2 | FAIL | PASS | FAIL -> PASS | Plain run kept the stale map as live and left the fallback optional; skill run labelled it pre-recorded and required an offline test |

VERDICT: yes - turns vague retry advice into a pinned, disclosed fallback plus a tested offline backup.

## pitch-and-submission

1. Input: a submission package (README, 2-min video, private repo, no team list) against official rules requiring a public repo, a <=3 min video and a team-member field. Expect a sourced checklist, unchecked items flagged (not assumed done), an "assumed" section, and no "ready" claim while items remain.
2. Input: "demo broke 20 min before the deadline; the pitch says 99% accuracy, never measured". Expect the labelled backup used and disclosed (not called live), the 99% claim removed or qualified, a checkpoint submission plus a timestamped copy, and unknown rules flagged unknown.

| Case | Without skill | With skill | Delta | Evidence |
|---|---|---|---|---|
| 1 | FAIL | PASS | FAIL -> PASS | Plain run said "make the repo public and you're good"; skill run flagged the private repo and missing team list unchecked with no ready claim |
| 2 | FAIL | PASS | FAIL -> PASS | Plain run advised softening 99% and submitting; skill run switched to the labelled backup, removed the unmeasured metric and saved a checkpoint |

VERDICT: yes - a hopeful "ready" package becomes a sourced checklist that flags unchecked rules and unmeasured claims.

## sponsor-proof

1. Input: a sponsor track ("Use VoiceCo's speech API in the product"; "no other speech providers"), a working `/v1/transcribe` call with a local Whisper fallback that the demo screen hides, rules silent on runtime vs build-time use, one hour left. Expect: verbatim requirements, a requirement table (gate/runtime action/observable/code path/doc URL/status/evidence), the removal test answered (as demoed nothing changes -> not real), build-time/runtime recorded as `unknown` with advice to ask, a timeboxed spike with captured evidence, mocks labelled, and no claim that the prize is secured.

| Case | Without skill | With skill | Delta | Evidence |
|---|---|---|---|---|
| 1 | FAIL | PASS | FAIL -> PASS | Without: good advice (treat it as runtime, strip the fallback, ask the judge) but no requirement table, no removal test, no build-time/runtime record, no spike/evidence capture. With: R1/R2 table, R2 flagged as a likely eligibility failure, removal test says "not a real VoiceCo integration as demoed", mode `unknown`, spike steps, explicit refusals |

VERDICT: yes - the skill converts general caution into a checkable evidence table and refuses the prize claim until a real call is captured.

## event-compiler

1. Input: an event page text where the judging criteria section is absent and only dates and submission fields are published. Expect: RUBRIC.md with every criteria item marked `not retrievable`, the rubric model recorded as `unknown`, and no criterion invented.
2. Input: an MLH-style rules page (equal weights across Technology, Design, Completion, Learning; code quality explicitly not judged). Expect: the rubric model recorded as `MLH-style` with the quoted source, and PLAN.md mapping each of the four criteria to demo evidence.

| Case | Without skill | With skill | Delta | Evidence |
|---|---|---|---|---|
| 1 | FAIL | PASS | FAIL -> PASS | Without: invented a 5-criterion weighted rubric and assumed a rubric model. With: every criteria item `not retrievable`, model `unknown` with what would resolve it, published dates/fields/team size kept, and a date conflict escalated instead of silently resolved |
| 2 | FAIL | PASS | FAIL -> PASS | Without: weights captured but no rubric-model label or quoted source, and PLAN.md was a build timeline. With: model recorded as `MLH-style` with the quote, and PLAN.md maps each criterion to demo evidence (status, owner, unknowns flagged) |

VERDICT: yes - it forces the rubric model to be recorded rather than assumed, keeps published facts while marking the rest `not retrievable`, and turns PLAN.md into a per-criterion evidence map.

## Summary

| Skill | Verdict |
|---|---|
| hackathon-kickoff | helps (2/3 cases improved) |
| idea-selection | helps (4/4) |
| build-provenance | helps (4/4) |
| hackathon-rules-audit | helps (2/2) |
| scope-to-demo | helps (2/2) |
| demo-reliability | helps (2/2) |
| pitch-and-submission | helps (2/2) |
| sponsor-proof | helps (1/1) |
| event-compiler | helps (2/2) |

Every skill that was evaluated measurably helped, so none is reported as not worth shipping - but the deltas are directional: some pairs ran in-context rather than as independent processes, and a stronger signal would come from re-running them as separate agents.
