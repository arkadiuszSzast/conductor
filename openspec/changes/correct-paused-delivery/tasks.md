## 1. Correction boundary

- [x] [core] Define eligibility, affected jobs and the remaining retry budget. Preserve preparation outputs.
- [x] [server] Implement scoped request signatures, key registration, rotation and revocation in protected daemon configuration.
- [x] [server] Build the three versioned interfaces, signed policy loader and isolated provider calls in `packages/server`.
- [x] [server] Record resolved workflow identity at launch. Validate independent launch records for older features.
- [x] [review] Obtain a security review of authorization, provider isolation and publication credentials before activation.
- [x] [db] Plan and test an additive migration for workflow digest, monotonic revision and unique feature and request receipts on temporary data.
- [x] [server] Verify scoped caller authority, owner decision, scenario links, signed policy, original workflow identity and local and remote state.
- [x] [server] Separate cleanup from dispatch. Retire obsolete waits and retries atomically. Reject uncertain effects and stale callbacks.
- [x] [server] Record the correction and state transition atomically. Reject conflicting requests and return the original result for duplicates.

## 2. Repeat affected work

- [x] [runner] Prove attempt termination and credential revocation. Supply the clarification on every later dispatch.
- [x] [test] Add a signed sample policy and executable test providers for decisions and evidence under `packages/server/test`.
- [x] [test] Test the JSON interfaces with valid results and each refusal case. Include timeouts, malformed output and nonzero exits.
- [x] [server] Integrate the independent verifier and validate per-scenario artifacts and clarified values before each publication and merge.
- [x] [server] Bind merge to the reviewed SHA. Repeat affected human gates. Preserve exhausted limits and escalate once.
- [x] [test] Verify old workflows with and without launch evidence, changed policy, runner credentials, competing requests and conflicting request IDs.
- [x] [test] Verify restart, concurrent requests, stale decisions, uncertain execution, exhausted limits and normal resume.
- [x] [test] Test repeated human gates, resume after clarification, cleanup without dispatch and refusal with a live process.
- [x] [test] Test `unauthorized`, `decision_unverified`, revoked keys, missing artifacts and stale evidence after a new commit.
- [x] [test] Replay a missing requirement and missing behavior in isolation. Verify one delivery and one escalation on exhaustion.
- [x] [docs] Document the API, remaining allowance, policy installation, proof requirements and stable refusal codes.
