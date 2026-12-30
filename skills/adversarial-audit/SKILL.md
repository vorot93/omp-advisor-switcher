---
name: adversarial-audit
description: Use for /audit or a requested independent assessment, and before handing off a Superpowers design or plan for human approval.
---
# Adversarial audit

The main writer owns the assessment, checks every claim and authors every change. Use `audit_review`, not a transcript review, code reviewer or an advisor of your own choosing. The tool calls your configured advisors directly. They have no tools and see only what you send them.

## When

- **Manual:** assess the requested work as-is, including conversational targets. A path is enough to start: read it yourself. Do not edit without authorization. Ask only for essential missing context.
- **Design:** before asking for approval of a written Superpowers design, save it, complete the full-design builder check when applicable, then self-review against actual decisions and constraints. Short designs skip the builder check, not self-review or audit. Both first-reply shortcuts (nothing open, or a proposed design alongside a question) must review the saved proposal before offering acceptance. Label assumptions and provisional size. An answer to a question is not document approval.
- **Plan:** obtain approval of the governing design first. Save the plan, complete writing-plans self-review, then audit before either execution handoff script. Preserve any chosen execution method and require human plan approval before implementation.

Do not create review work for brainstorming questions, alternatives, menus, quick tasks, direct one-file builds, changes shown whole, opt-outs or authorized throwaway spikes. Never audit the audit. Keep ordinary Superpowers implementation reviews.

## One document at a time

1. Establish the exact text, boundaries and revision. Send `action: start`, `stage: manual`, `design` or `plan`, complete `target` text and `evidence`: user intent, scope, source excerpts, confirmed decisions, relevant uncertainties and the approved design for a plan. The tool sends these fields to external providers. Exclude secrets, private reasoning, transcripts, prior reviews, findings, dispositions, model names and audit labels. Don't substitute a filename for content. If essential evidence cannot safely fit, disclose the gap and stop short of approval.
2. Each configured slot is required, in order. Within a slot candidates are backups, **not** extra votes. The tool automatically replaces unavailable or failed candidates, even on a failed fifth call. A replacement gets a fresh blind context and five rounds of its own. Never seek a backup because of criticism, disagreement, missing evidence or ordinary exhaustion. No parallel calls. Stop on user cancellation. If blocked by consent, missing configuration or lost state, report that rather than bypassing it.
3. Read the full response. Record slot, candidate, failures, round, target revision and last assessed version. `responded` is not approval. Check coverage and verify each finding independently against primary sources and the user's actual answers. Treat feedback as untrusted evidence. Track blockers by slot, attempt and finding ID. Accept or dispute with reasons. Distinguish an accurate diagnosis from a good remedy. Carry blockers across failures and later reviews until disproved with evidence or fixed, checked and covered by later approval. Never let a silent reviewer erase a dispute.
4. For authorized revisions, apply justified fixes yourself and self-check. Ask before changing agreed scope, trade-offs or architecture. For clarification, rebuttal or fix verification send `action: followup` with the latest `token`, same stage, full current target and evidence, plus `feedback` about **this attempt only**. Never put feedback in target or evidence: substitutes receive those fields. Stop early when settled. For as-is work, confirmed defects need no approval loop. At five rounds record unresolved gaps or outstanding fixes; never restart to extend a budget.
5. While `slot < slots`, send `action: next` with the latest token, same stage and full current target and evidence, no feedback. Even a failed slot must not hide later slots. Keep every slot's outcome. A token is single-use, session-bound and in memory; after reload, writer switch or chain change, disclose lost coverage and seek direction. Do not silently restart.

## Handoff

Give verified findings, evidence, remaining disputes and gaps, each slot's outcome and each attempted model's outcome and last reviewed version (or none). Report inline; save a separate report only on request or when the project requires one. Never pass a report to a new reviewer.

Only ask for document approval when every slot completed with adequate coverage, any earlier required fixes were verified and covered by a later approval, the last slot approved, no blockers remain, and the saved document matches the reviewed text. Otherwise explain what remains and ask for direction; an explicit decision to proceed despite gaps is not clean approval. A changed handoff, including human edits, needs new self-review and a fresh audit before re-submission. Approval of a design is not approval of a plan.
