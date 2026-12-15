## Purpose

Apply a verified clarification to paused local work and preserve the original delivery identity.

## ADDED Requirements

### Requirement: Correct only eligible local work
The daemon SHALL accept at most one authorized clarification per paused feature before publication. It SHALL preserve the approved scope.

#### Scenario: Missing behavior in an existing scenario
- **WHEN** the decision, contract, workflow, feature revision and branch head match and all local work has stopped safely
- **AND** the clarification identifies existing scenarios and only supplies values the contract reserves for the owner
- **THEN** the same feature repeats affected work with the clarification and keeps its queue entry, commits and history

#### Scenario: Missing requirement or new behavior
- **WHEN** a clarification adds a scenario, changes a requirement or needs a package edit
- **THEN** the daemon returns `scope_revision_required` and keeps the feature paused for a new plan review
- **AND** only the human owner can resolve disputed scope

#### Scenario: Unverified authority
- **WHEN** the caller lacks project permission or the daemon cannot verify human acceptance of the exact decision
- **THEN** the daemon refuses with `unauthorized` or `decision_unverified` and starts no work

#### Scenario: Unknown workflow
- **WHEN** the original workflow cannot be proven or the signed policy does not cover it
- **THEN** the daemon returns `workflow_unverified` and keeps the feature paused

#### Scenario: Proven older workflow
- **WHEN** independent launch evidence identifies the unchanged workflow and all other checks pass
- **THEN** the daemon records that identity and repeats local work under the verified policy

#### Scenario: Interrupted operation
- **WHEN** the daemon independently confirms termination of the attempt and its process group, credential revocation, lease closure and known effects
- **AND** an authorized operator confirms cleanup
- **THEN** the daemon records cleanup without starting work
- **AND** acceptance of a later clarification prevents obsolete retries and callbacks from running

#### Scenario: Cleanup lacks proof
- **WHEN** an operator confirms cleanup but the executor cannot prove that all processes stopped or any other cleanup evidence is missing
- **THEN** the daemon retains the fence and pause without dispatch

#### Scenario: Unsafe or stale request
- **WHEN** evidence is missing, scope changes, a revision differs, an operation is uncertain, a gate awaits a person or publication has started
- **THEN** the daemon rejects the request without dispatch or state changes

#### Scenario: Replay after a lost response
- **WHEN** the same authorized caller repeats an accepted request after a restart
- **THEN** the daemon returns the recorded outcome without starting duplicate work

#### Scenario: Request ID reused with different content
- **WHEN** an authorized caller reuses a request ID with a different payload
- **THEN** the daemon returns `request_conflict` without dispatch

#### Scenario: Competing requests
- **WHEN** two different corrections target the same paused revision
- **THEN** at most one succeeds and the other receives a conflict

### Requirement: Trusted project inputs
The daemon SHALL use three versioned interfaces. It SHALL refuse incomplete or untrusted inputs.

#### Scenario: Policy resolution
- **WHEN** the daemon supplies the project and resolved workflow digest to the policy loader
- **THEN** the loader returns signed JSON with the version, project, snapshot digest, restart jobs, approval rules, publication boundaries and provider digests
- **AND** an invalid signature, changed content or uncovered publication path blocks acceptance and corrected dispatch

#### Scenario: Decision resolution
- **WHEN** the daemon supplies project, feature, queue entry, contract digest, scenario IDs and decision reference with revision
- **THEN** the read-only provider returns those bindings, human owner, current acceptance and any reserved value
- **AND** missing, revoked or mismatched approval blocks acceptance, corrected dispatch and publication

#### Scenario: Evidence resolution
- **WHEN** the daemon submits a fresh run ID, feature, approved package, verified decision and candidate SHA to the independent provider
- **THEN** each result binds the run, feature, contract digest, decision revision and SHA to one scenario ID, assertion, outcome and artifact digest
- **AND** the daemon blocks publication for missing, duplicate, stale or failed results or artifacts that do not match their digests

### Requirement: Recheck the corrected delivery
The daemon SHALL invalidate affected decisions and require fresh checks and approvals within the existing limits.

#### Scenario: Human gates repeat
- **WHEN** a clarification restarts work
- **THEN** each human gate at or after the restart point requires a new human verdict
- **AND** earlier approvals remain valid only for unchanged targets and the same approved package

#### Scenario: The candidate omits required behavior
- **WHEN** the candidate changes the approved contract or lacks fresh passing evidence for any scenario or clarified value on its exact commit
- **THEN** the daemon blocks publication and merge and uses only remaining automatic fix attempts
- **AND** automatic fixes consume no additional clarification allowance

#### Scenario: Fix attempts exhausted
- **WHEN** the corrected feature exhausts its fix attempts
- **THEN** it enters `escalated` once and retains the clarification
- **AND** resume, recovery and further clarification cannot reset the limit or dispatch obsolete work

#### Scenario: Reviewed head changes
- **WHEN** the candidate differs from the commit that passed the checks and reviews
- **THEN** the system blocks the merge

#### Scenario: Resume after clarification
- **WHEN** a corrected feature resumes after another pause with attempts available
- **THEN** every subsequent dispatch uses the accepted clarification and remaining budget, even after restart or recovery
- **AND** obsolete advice cannot replace the clarification

#### Scenario: Ordinary resume
- **WHEN** an operator resumes a feature that never accepted a clarification
- **THEN** the feature follows its existing resume rules
- **AND** its dispatch, recovery and publication rules stay unchanged
