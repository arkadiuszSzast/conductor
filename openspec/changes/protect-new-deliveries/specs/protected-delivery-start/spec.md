## Purpose

Keep each protected delivery under the approved scope from its first instruction through its last publication.

## ADDED Requirements

### Requirement: Authorize each protected start once
The engine SHALL require a current signed authorization for the exact queued delivery before it creates a protected feature. Protection SHALL survive restarts and project aliases.

#### Scenario: A client requests direct work
- **WHEN** a client sends a valid direct `POST /v1/features` for an enrolled project or its alias
- **THEN** the API returns 409 `protected_queue_required` without a feature or work
- **AND** the CLI exits with an error and explains how to use the queue

#### Scenario: A project identity cannot be resolved
- **WHEN** the host cannot establish project identity
- **THEN** the engine refuses admission and direct work with `project_identity_unknown`

#### Scenario: The scheduler cannot prove authority
- **WHEN** authorization is missing, expired or inconsistent with the approval, workflow, policy or inputs
- **THEN** the current claim holder parks the entry as `invalid` with `admission_refused` and sends no work
- **AND** an unavailable authority instead gives `invalid` with `authority_unavailable` and no automatic retry

#### Scenario: STOP wins the race
- **WHEN** STOP takes effect before commit or the scheduler loses its claim
- **THEN** the transaction creates no delivery and the old holder cannot alter a newer claim

#### Scenario: Enrollment overlaps work
- **WHEN** a start is pending or execution is active
- **THEN** the host refuses enrollment without changing current work

#### Scenario: Earlier work is paused at enrollment
- **WHEN** an earlier paused feature lacks an authorized correction after enrollment
- **THEN** it remains paused with `legacy_correction_required` and cannot dispatch or publish
- **AND** retirement ends the feature without recording a merge

#### Scenario: The host loses its provider
- **WHEN** the daemon restarts without the required authority for an enrolled project
- **THEN** the engine refuses new work and publication for that project

#### Scenario: Two schedulers compete
- **WHEN** two schedulers attempt the same authorization
- **THEN** at most one feature starts and its queue link and scope exist before dispatch

#### Scenario: The daemon stops before commit
- **WHEN** admission did not commit
- **THEN** no partial feature or link remains and recovery must revoke the old claim generation before claiming again

#### Scenario: The daemon stops during admission
- **WHEN** the daemon restarts after admission and before dispatch
- **THEN** it uses the original feature and exact link for a pending start
- **AND** an uncertain dispatch yields `escalated` with `dispatch_uncertain` without replay

### Requirement: Show protection to clients
The API SHALL expose enrollment through `GET /v1/projects/workflow` as `protectedStart` and expose queue and feature states through reads and server-sent events.

#### Scenario: An operator opens the project
- **WHEN** the project is enrolled
- **THEN** the panel replaces direct Start Work with queue guidance
- **AND** the panel and CLI show pending dispatch, refusals and escalations with stable reasons after reconnect

### Requirement: Keep the approved scope in force
The engine SHALL require current scope and delivery approvals at their admitted revisions, no revocation and no STOP at each handoff. It SHALL require independent proof for each publication. Admission SHALL preserve the existing clarification limit and repair budget.

#### Scenario: A start signature expires after admission
- **WHEN** only the consumed start signature expires
- **THEN** the delivery can continue under the current approvals

#### Scenario: The owner withdraws approval during session creation
- **WHEN** the session becomes ready after withdrawal
- **THEN** the engine sends no instruction and escalates the feature with `approval_withdrawn`
- **AND** loss of the authority instead escalates with `authority_unavailable`

#### Scenario: The first candidate lacks evidence
- **WHEN** the candidate lacks a result for an approved scenario or changes the contract
- **THEN** the engine blocks publication and escalates with `evidence_missing` or `contract_changed` even without a prior correction

#### Scenario: A confirmed failure precedes the first push
- **WHEN** fresh independent evidence confirms a failure and the repair policy permits another round
- **THEN** the engine uses the existing repair route and requires new evidence after repair

#### Scenario: A clarification follows admission
- **WHEN** the owner clarifies an existing scenario in a paused delivery
- **THEN** the original contract still applies and the engine permits no second clarification

#### Scenario: A correction conflicts with admission
- **WHEN** a correction adds a scenario, replaces a fixed value or changes the contract, workflow or policy digest
- **THEN** the engine rejects the correction without consuming the allowance

#### Scenario: A project remains outside protection
- **WHEN** an unenrolled project starts normally
- **THEN** the existing start and publication rules apply
