## Context

The scheduler links a feature after dispatch. Recovery can infer the link from a title and a time. Neither fact proves consent. The current publication guard uses a correction receipt.

## Goals / Non-Goals

Protect new queue starts. Keep old records and restrict legacy dispatch after enrollment. Do not recover, replace or close a pilot. Keep product rules in host providers.

## Decisions

1. Use a durable enrollment for a canonical project identity outside the checkout. Resolve aliases before all starts. Reject unknown identities and missing host support for enrolled projects. Serialize enrollment with admission. Refuse enrollment during a pending start or active execution. Keep paused legacy work fenced against new dispatch after enrollment until an authorized correction or retirement.
2. Accept only the internal scheduler claim. Reject direct starts for enrolled projects. Use a distinct signature purpose for admission. Bind a single-use authorization ID, project, entry, change, approved base and tree, contract, scenario set, reserved values, policy, workflow digest and resolved inputs. Include the approved prompt, expiration and decision revision. Require current independent scope and delivery approvals. Derive the prompt from trusted content. Reject inherited sessions and arbitrary caller context.
3. Hold the host lock across final validation and commit. The authority must serialize revocation and STOP with admission. Use one immediate transaction for the claim comparison, feature, admission, unique authorization, queue link and pending start. Recheck queue pause and enrollment. Roll back on conflict. Never infer a protected link from time. Recover an uncommitted claim only after the previous holder loses authority. Use the exact link after commit. Claim pending dispatch once. Escalate uncertain effects without replay.
4. Separate the immutable admission from an optional clarification. Resolve a common delivery guard from both records. Reject missing or inconsistent records. Keep one clarification for an existing scenario under the original contract. Invalidate dependent gates on correction. Preserve remaining budgets. Do not fabricate a correction to enable protection.
5. Apply the guard on every execution path, including recovery, resume, nudges and the first prompt after session creation. Revalidate under the host lock at each handoff. Require fresh independent evidence per approved scenario and exact candidate for every publication. Use only a trusted publisher with exclusive credentials. Keep workers isolated from publication. Enforce the existing repair limits and uncertain outcome rules.

## Consent and recovery

Only the host can enroll a project outside the public API. Reject enrollment for any nonterminal feature except a paused feature without active attempts or pending effects. A terminal retirement permits no further work. Enrollment never proves an earlier workflow.

The start signature expires only for admission. Each later handoff requires current scope and delivery approvals at their admitted revisions, no STOP and no revocation. Require the exact admitted contract, policy digest, workflow and scenario set. Require the current clarification decision separately when present. Reject conflicting records. A clarification can fill an explicitly open owner value once. It cannot replace a bound value or add a scenario.

Use a persistent claim generation as a fencing token. Under the host lock, revoke the old generation before recovery. Reject stale generations at commit and dispatch. A clock timeout alone grants no authority. Expose pending work and stable refusal reasons through the API. Send state changes through the event stream. Clients refresh the projection on reconnect.

## Risks / Trade-offs

Loss of the authority blocks work. Cache no positive result across handoffs. Release the host lock before waiting for a worker. The interpreter makes no external calls. Test with temporary stores and authorities. Production requires independent host controls and a separate deployment decision.
