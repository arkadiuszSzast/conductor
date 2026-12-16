## Context

Resume continues the current step. A review can therefore inherit a technical decision that conflicts with the approved scope.

## Goals / Non-Goals

Repeat local work in the same feature. Keep the approved contract, original commits, queue position and audit history. Exclude new business scope and published changes.

## Decisions

Use a separate authenticated correction command. Ordinary resume cannot distinguish a clarification from a routine pause. A second feature can duplicate delivery and lose the QA link.

Correction is an API command. The clarification is its durable payload. Only acceptance activates the new dispatch, resume, recovery and publication rules for that feature. Return stable error codes and expose clarification use in feature detail. Keep existing web statuses.

The administrator registers a separate public key per caller, project and operation in protected daemon configuration. The caller generates and keeps the private key outside runner access. Require a short-lived signature over the operation, project, feature, request ID, expiry and canonical payload digest. Keep existing transport authentication. Reject runner credentials and the shared bearer alone. No new bearer tokens or token database are necessary.

The administrator installs distinct policy and caller keys outside the checkout. Rotate keys by installing replacements before removal. Revoke compromised keys immediately. Revalidate trust before each use. Block work on revoked policy signatures until a trusted key signs the same policy content.

`packages/server` owns the three interfaces and the signed policy loader. It calls external decision and evidence providers through fixed, administrator-installed executables. Use versioned JSON over standard input and output. Reject unknown versions, malformed results, timeouts and nonzero exits. Keep credentials separate from candidate code. `packages/core` receives validated data only.

The read-only decision provider resolves the current human decision against the approved package and queue entry. Require an unambiguous chain to the original package. Revalidate before acceptance, every corrected dispatch and every publication. Stop on revocation or uncertainty.

Accept only existing scenario identifiers and an optional value for a choice the requirement explicitly reserves for the owner. Derive the value from the verified decision. Reject free text instructions. Refer ambiguity to the owner. Package changes require the normal plan review and project approvals. This command cannot substitute a new package on the paused feature.

At creation, record the SHA-256 of the canonical snapshot of workflow bytes, resolved action versions and manifest digests. This record alone changes no dispatch behavior. Compare the snapshot at acceptance and before every corrected dispatch. For older features, require a trusted launch record or a complete registration audit proving one snapshot throughout execution. A name, current checkout or timestamp alone cannot establish identity.

The administrator signs canonical policy JSON outside the worktree. Pin its content digest on acceptance. Only the daemon can publish corrected work. Isolate runners from publication credentials. Refuse correction if any path can bypass the daemon. Guard every push and merge, including retries on supported older workflows. Do not replace a live registry entry.

Serialize correction with dispatch. Check active leases, unfinished commands, unresolved effects, approval waits and publication history. Reject uncertain state. The pure interpreter invalidates affected results and downstream approvals. Keep the original preparation outputs and retry limits. Preserve old findings as history.

Require a clean worktree, expected head, absent remote branch and no previous publication attempt. Reject unavailable remote evidence. Reject pending answer_delivery, recovery_dispatch, active resource claims and live commands. Resolve outstanding human questions through their normal gate first.

An open runner fence blocks correction. For cleanup, the daemon queries the trusted executor for termination of the exact attempt and its entire process group. It also requires revoked attempt credentials, no live lease and known effects. Operator confirmation is additional. Record cleanup without dispatch. If the executor cannot prove termination, retain the fence and pause.

Use a monotonically increasing feature revision for all state changes. In one transaction, check the expected revision, close obsolete retry_episode and resource_wait entries, and clear affected current steps. Reject stale callbacks by revision and run identity. Invalidate all decisions from the restart boundary onward. Require a new human verdict at each repeated human gate. Retain earlier approvals only for the same package and still-valid targets.

In that transaction, store the clarification, transition and dispatch intent. Enforce separate unique constraints on feature ID and request ID. Store a canonical payload digest and receipt only for acceptance. Refusals reserve no ID. After authorization, resolve duplicates against the original caller, target and payload before revision checks. Reconcile the same dispatch intent after restart. Keep the queue entry and position. Return to running.

Every subsequent dispatch loads the clarification from the receipt, even after pause, recovery or restart. Supply it as data to each affected role. Exclude conflicting advice from active inputs. Preserve the remaining attempt counts.

Before each push and merge, the daemon invokes an independent, policy-pinned verifier on the exact candidate. It reads scenarios from the approved package. Identify each by path, requirement and scenario heading. Reject ambiguous identifiers. For each scenario, record feature, contract digest, decision revision, candidate SHA, verification run ID, assertion, result and artifact digest. Require fresh passing evidence for every scenario, including the clarified value. Reject missing artifacts, nonzero exits and prose alone. Require new evidence after archive or fixes change the SHA. Check the original package against the archive and require the remote merge to match the reviewed and tested SHA atomically.

## Risks / Trade-offs

One accepted clarification consumes the feature allowance. Automatic fixes use only the remaining workflow rounds. Exhaustion leaves the feature escalated with the clarification intact. Block ordinary resume and recovery from resetting exhausted limits. Missing legacy evidence can prevent recovery of the pilot.
