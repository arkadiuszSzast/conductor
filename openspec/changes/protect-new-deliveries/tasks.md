## 1. Admission

- [x] 1.1 [server][db] Persist enrollment and enforce project identity across aliases and restarts.
- [x] 1.2 [server] Authenticate the exact start and refuse direct starts for enrolled projects.
- [x] 1.3 [db] Save the admission, feature, queue link and pending dispatch in one transaction.
- [x] 1.4 [server] Fence uncommitted claims and escalate uncertain dispatch without replay.
- [x] 1.5 [server] Expose protection, pending starts and refusal reasons in API responses and events.
- [x] 1.6 [web] Replace direct starts with queue guidance and show pending work, refusals and escalations after reconnect.
- [x] 1.7 [cli] Explain refused starts and show protection, pending work and escalation reasons.

## 2. Enforcement

- [x] 2.1 [server] Resolve admission and clarification independently for all execution paths.
- [x] 2.2 [server] Apply evidence and repair rules before each publication.
- [x] 2.3 [test] Exercise races, withdrawal, STOP, missing providers, aliases, precommit crashes, uncertain dispatch, client feedback and legacy behavior.
- [x] 2.4 [test] Prove refusal, repair, clarification and publication with temporary authorities and local repositories.
- [x] 2.5 [docs] Describe enrollment, isolation and failure recovery.
- [x] 2.6 [review] Review the implementation against the approved design and test results. (Independent review: 0 blockers, 5 major and 9 minor findings; majors fixed in f46c721, parallel-step guard in 2e120b8.)
