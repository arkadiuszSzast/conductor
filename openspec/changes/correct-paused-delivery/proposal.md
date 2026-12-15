## Why

An operator needs to correct obsolete guidance without losing work or starting a second delivery. Resume alone keeps the obsolete guidance.

## What Changes

Add one bounded correction to a paused feature before publication. Keep the queue entry, branch, history and original workflow. Repeat the affected work and checks.

## Capabilities

### New Capabilities

- `paused-delivery-correction`: accept an authorized clarification and repeat local work from a safe point.

### Modified Capabilities

None. Only features with an accepted clarification use the new dispatch, resume, recovery and publication rules. Other features keep their existing behavior.

## Impact

The daemon owns the operation. The interpreter selects work from the existing workflow. The runner receives the correction as data. Human gates retain authority.

Plan an additive schema migration for workflow identity, revision and a unique clarification receipt. Keep queue records intact. Deployment requires separate authorization.

Enable correction only for projects with a verified policy and evidence provider. Older features require independent proof of their original workflow. If proof is missing, keep the feature paused. No opencode-conductor code or format is reused.

Project activation requires a separate change in `gloam-idle` under `tools/agents/paperclip/team`. That change supplies the project policy, Paperclip decision reader, independent evidence provider and offline fixture. The project must pass the fixture with both real providers before activation. Conductor tests use local test providers only.

The registered workflow stays in place. The project policy preserves preparation and repeats the three architecture jobs and their descendants. It requires three architecture votes and owner approvals for a new package.

The offline fixture covers both running after return and several completed actions. It requires the approved `Now: <action>.` line after finished rows on phones and desktops. A `Started` label alone fails.
