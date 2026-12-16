# Paused delivery correction

This interface is disabled by default. The standard daemon does not install a correction environment. The local tests use temporary keys and test providers.

## Activation blocked

The security review of `7fce611` rejected activation. A runner could replace trusted files or control the repository that used publication credentials.

The production reader now rejects a daemon that runs as root. Only root can own the trusted files and their parent directories. The reader rejects group and public write access. Tests use a separate reader for temporary files.

The publication request excludes the working directory, action manifest and process environment. The publisher must use a separate repository and credentials. It must select the remote from trusted configuration and confirm the commit in that repository.

Keep correction disabled until a second review accepts the implementation. Test the publisher, process termination and provider isolation with separate system accounts first.

`ProviderClient` calls a fixed client program. It sends the provider role and digest as arguments and the request on standard input. The client must contact a separate service for each role. Each service must compare the digest with its installed program before execution. Never use a path from the request. If the service fails, refuse the operation. Only the test adapter runs provider programs directly.

The Linux account test uses temporary files and two unprivileged user IDs. It tests file permissions and a changed client program. It does not test the installed services or network restrictions.

## Local integration limits

The process test starts a client and two services under one account. Each service accepts only its assigned role and program. The test stops on an incorrect role, a missing service or a program error.

`correctionLock` uses a separate SQLite file for each feature. The API and engine must share one lock instance and a private directory outside the checkout. Other processes must use the same directory. The store prevents other steps from starting while a publication run is active.

One instance queues requests for the same feature. If another process holds the lock, publication stops immediately. The engine escalates the delivery. It does not retry the publication.

`acpTermination` accepts only an ACP attempt with evidence that the executor stopped the process group. It rejects a bound session, a possible prompt delivery or a pending answer. The store repeats these tests before it records cleanup. A missing record or an OpenCode interrupt gives no proof.

The offline test starts an ACP test process and a child process. The test process does not answer the session request. The test passes the executor's cleanup result to the store. Only then can the signed cleanup request succeed. This test does not establish process isolation on the deployment host.

After correction, the engine starts each agent in a separate session. It omits the old title, parent session and recovery notes. It checks the decision again before it sends the first prompt.

`gitInspection` compares the checkout path, branch and commit with the trusted target and reads the exact remote branch. The local reader must run in isolation without credentials. The remote reader needs independent read access. An unavailable remote gives no proof of absence. The host must still supply independent evidence of prior publication, isolation, approvals, reviews and archive contents.

The offline integration test uses a temporary checkout, a private mirror and a local destination. It rejects a dirty checkout and an existing branch. When the evidence service fails, the publisher sends nothing. After the service returns, the test verifies one push of the exact commit. The test supplies synthetic approval and archive data. It does not verify a project decision or a live merge.

## Commands

Read `revision` and `clarificationUsed` from `GET /v1/features/{id}`. Each feature permits one accepted correction. A refusal consumes no allowance. A correction does not renew attempt or review limits.

Send `POST /v1/features/{id}/correct` with bearer authentication and this JSON envelope:

```json
{
  "requestId": "request-1",
  "expiresAt": 1800000000000,
  "proof": {"keyId": "operator-1", "signature": "<base64>"},
  "payload": {
    "revision": 7,
    "head": "<full local commit SHA>",
    "decision": {
      "version": 1, "project": "<registered project directory>",
      "feature": "<id>", "queue": "<queue entry id>",
      "contract": "<approved package SHA-256>",
      "reference": "<owner decision id>", "revision": 1,
      "scenarios": [{"path": "spec.md", "requirement": "Display", "scenario": "Active"}]
    }
  }
}
```

Use a unique request ID of at most 128 characters. Use Unix milliseconds for expiry. Set the expiry at most 60 seconds ahead. The outer revision identifies the feature. The inner revision identifies the human decision.

The provider reads the approved value. The caller cannot supply instructions or change requirements. The daemon requires a clean checkout, an absent remote branch and no previous publication attempt. It also checks the queue, workflow, approvals and execution state.

HTTP 200 returns `{featureId, requestId, accepted: true}`. Acceptance records work for the reconciler. It does not confirm delivery. If the response is lost, sign the same payload and request ID again as the same caller.

For `POST /v1/features/{id}/cleanup`, replace the payload with `{"confirmed":true,"revision":7,"runId":"<run id>"}`. Use the cleanup key. The executor must confirm termination of the attempt and process group, credential revocation, lease closure and no effects. An interrupt alone is insufficient. Cleanup keeps the feature paused. Read the new revision before correction.

## Trust and policy installation

Before activation, obtain a security review and test both project providers in isolation. Keep all files outside the project and its worktrees. Deny runners access to private keys and publication credentials.

1. Install a protected JSON key file with `version: 1` and a `keys` array. Each entry contains `id`, `principal`, `project`, `operation` and `spki` (base64 DER public key).
2. Use a separate Ed25519 key for each project, caller and operation: `correct`, `cleanup`, `launch` or `policy`.
3. Install separate decision and evidence executables. Record each absolute `path`, SHA-256 `digest` and `timeoutMs` (1–300000).
4. Install a protected JSON file with `policy` and `proof`. Sign the policy object. See `packages/server/correction-trust.test.ts` for an executable example.
5. To rotate a key, register its replacement first. Remove the old entry to revoke it. Sign the same policy content again after rotation.

Policy version 1 binds `project`, `workflowDigest`, `restart` jobs, `approvals` (`owner: true` and `votes`), `decision`, `evidence` and `boundaries`. Each boundary names a `job`, `step` and `operation` (`push`, `create` or `merge`). The daemon pins the policy digest at acceptance.

Sign the UTF-8 bytes of canonical JSON `["conductor/v1", operation, project, keyId, data]`. Sort object keys by UTF-16 code unit. Preserve array order. Use compact JSON and safe integers. Encode signatures in base64. For commands, `data` contains `feature`, `requestId`, `expiresAt` and `payloadDigest` (lowercase SHA-256 of canonical payload bytes).

For older features, the independent launch signature covers `{version:1, feature, createdAt, workflowDigest}`. The digest identifies the original workflow bytes, action versions and manifest digests. The current checkout cannot prove the original version.

The host must supply the same trusted environment to the API and engine. It must serialize execution and publication.

Parallel jobs update the feature row, so its `revision` changes often. A handoff, a run claim, a human gate and a resume compare the guard epoch instead. The epoch changes only with the status, the escalation or a newly accepted clarification. A publication claim still requires the exact `revision`. It must independently verify the approved package, scenario list, archive, remote state and reviewed commit. Only the separate publisher can write to the remote repository.

The verifier must return fresh evidence for every approved scenario on each publication attempt. Each record binds the feature, contract, decision revision, candidate SHA, verification ID, scenario, assertion, result and artifact digest. The daemon checks the artifact bytes and the clarified value. A changed commit requires new evidence.

For a failed check before the first push, the optional `repair` field selects an existing review route. Set `job`, `step` and `outcome` to identify a job rerun. The daemon uses the remaining rounds of that route. Missing or invalid evidence cannot authorize a repair.

## Refusals

`unauthorized` (401) indicates missing authority or a disabled interface. `invalid_json` (400) indicates an invalid request body. These conflicts return HTTP 409:

- `workflow_unverified`: The daemon cannot prove the original workflow or verify the policy.
- `decision_unverified`: The owner decision or its link to the package and queue is invalid.
- `scope_revision_required`: The request does not match the approved scenarios. Review the scope before proceeding.
- `unsafe_state`: The daemon cannot confirm safe execution or cleanup.
- `stale_revision`: The feature changed. Read the current state again.
- `request_conflict`: The request ID belongs to another caller, payload or feature.
- `already_corrected`: The feature used its allowance.
