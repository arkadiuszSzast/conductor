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
