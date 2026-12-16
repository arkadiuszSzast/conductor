# Protected delivery starts

Protection requires a host integration. The standard daemon does not install an `AdmissionAuthority`. The test keys and providers do not authorize deployment.

## Enrollment

1. Stop new starts for the project.
2. Check for pending starts, active attempts and effects with an unknown result.
3. Configure the same `CorrectionEnvironment` for the engine and the API.
4. Give the scheduler and the engine access to the same store.
5. From trusted host code, call `Store.enrollProject()` with the canonical project directory.
6. If enrollment fails, resolve the conflict before you try again.
7. Check `protectedStart` in `GET /v1/projects/workflow` after restart and through each project alias.

The host stores the directory identity outside the checkout. If the identity changes, investigate `project_identity_unknown` before you authorize work.

Only the project queue can start a protected delivery. A direct start returns `protected_queue_required`. An earlier paused delivery requires [authorized correction](paused-delivery.md) or retirement. Enrollment cannot establish its original workflow version.

## Host controls

Keep the database, policy, trust files and signing keys outside worker access. Use separate keys for `admit`, `policy`, `correct`, `cleanup` and `launch`.

The host must serialize STOP, withdrawal, admission and each handoff with the same project lock. Acquire the project lock before the feature lock. Use the same feature lock for correction and publication.

The authority must check both approvals at their original revisions. The start signature expires only for admission. Check the clarification separately at each handoff. A clarification cannot replace a fixed value or reset the repair budget.

Isolate the decision service, evidence service, reader and publisher from workers. Only the publisher can use publication credentials. Require independent results for every scenario on the exact commit before each publication.

## Host composition

`deliveryHost(config)` in `@conductor/server` builds the protected delivery from `DaemonConfig.delivery`. `validDeliveryHostConfig` refuses an incomplete configuration. The daemon holds no role key.

- **Role services.** Run the authority, executor, inspector and publisher as separate services, each in its own account and with its own Ed25519 key. Each service listens on a Unix socket. The daemon reaches the sockets only through the pinned host client. The client path and its SHA-256 digest are part of the configuration.
- **Replies.** The daemon accepts a reply only if it is signed by the configured key of that role and bound to the role, the project, the request digest and a fresh nonce.
- **Requests.** Each service accepts only requests that the daemon signed with its request key (`requestKey`), each nonce once and only within 60 s. Store the request key as a PKCS#8 Ed25519 file with mode `0600`, owned by the daemon account and outside every worker root. Register its public key with the `request` operation. A service refuses an unsigned, foreign, stale or replayed request.
- **Lock wait.** Set `lockWaitMs` between 1 and 60000. Two daemons on one store then serialize on the project lock. Contention does not escalate a delivery: a handoff waits and retries, and the scheduler leaves the start for a later tick. The lock directory is private to the daemon account. A STOP process must run as that account to share the lock.
- **Inspector.** The inspector reads only objects that passed `fsck` into its private mirror. It reads a bundle of the candidate branch and never trusts worktree metadata. Before checkout it proves the approved base and the package tree from the mirror.
- **Executor.** Each command runs in its own cgroup. Termination is confirmed only when the cgroup is empty.
- **Authority.** If the authority is unreachable, the delivery escalates with `authority_unavailable`. A signed `false` withdraws the approval. An unreachable authority at start parks the entry as `invalid` with `authority_unavailable`.

The full Idlune rehearsal showed two host duties the daemon cannot perform for you:

- **Fresh remote observation.** Read the remote branch for every inspection. An observation older than the configured age gives `remote: unknown`, and publication refuses with `evidence_missing`.
- **Reviewed head after an archive step.** A workflow can archive the change after review. Accept that commit as reviewed only when its parent was reviewed and it changes nothing outside `openspec/`. The inspector separately proves the archive contents.

Key the in-game evidence by the client tree that was played, not by the commit. An archive commit keeps the tree, so the evidence still applies; any change to the client tree requires new evidence.

Removing the admit key from the trust file escalates every admitted delivery with `contract_changed`, because each handoff verifies the admission signature again. Rotate by adding the new key first. Remove the old key only after the in-flight deliveries end.

After the merge step succeeds, the queue can mark the entry `merged` before cleanup runs. A confirmed merge step with a recorded `merged_sha` keeps the delivery valid for the remaining steps.

## Recovery

Read `GET /v1/projects/queue?dir=…` and the feature detail after reconnect. Use `conductor status --project <directory>` for a project summary.

- `starting`: Revoke the exact claim generation under the project lock before release. A timeout cannot prove loss of ownership.
- `pending`: The feature and its queue link exist. Let reconciliation claim the start once.
- `claimed`: Check the exact dispatch owner. Only `dispatchLost()` can confirm loss. Do not send the instruction again.
- `handled`: The engine processed the start. Check the feature status for the delivery result.
- `invalid`: Check the refusal reason and the authority. The scheduler does not retry the refused start automatically.
- `approval_withdrawn` or `authority_unavailable`: Check STOP, both approval revisions and the trusted services.
- `contract_changed` or `evidence_missing`: Compare the approved package with the candidate. Verify the independent results for that commit.
- `dispatch_uncertain`: Check the process group, credentials and remote state. Preserve the history. Do not retry an uncertain operation.

Retirement does not prove a merge. Dependent changes still require proof of delivery.
