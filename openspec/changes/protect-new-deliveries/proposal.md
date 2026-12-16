## Why

An owner needs the approved scope to govern a new delivery from the first instruction through publication. Today the publication guard requires a previous correction. A new delivery can start before the scheduler links the feature to its queue entry.

## What Changes

- Require a signed start record for new work in a protected project.
- Save the feature, queue link and approved scope together before the first instruction.
- Apply the existing publication rules without inventing a correction or spending the right to clarify the scope.

## Capabilities

### New Capabilities

- `protected-delivery-start`: Admit approved work once and enforce the approval through publication.

### Modified Capabilities

Apply `change-queue`, `start-work-from-control-room` and `correct-paused-delivery` before this change. These changes still have open specification files. The following deltas apply only to enrolled projects. The scenarios in `protected-delivery-start` define the exceptions together.

- `change-queue`: Link the feature before dispatch. Replace recovery by time with an exact claim.
- `web-ui` and `workflow-definition`: Replace direct Start Work with queue guidance. Reject direct starts from all clients.
- `paused-delivery-correction`: Extend the guard to admitted work before clarification. Block dispatch of earlier paused work until authorized correction or retirement.

## Impact

The engine, scheduler and store gain an optional host policy and additive SQLite records. The interpreter stays pure. No new behavior comes from opencode-conductor. The workflow format stays the same. The host must enroll gloam-idle separately. Enrollment preserves history and changes permission to resume earlier work.
