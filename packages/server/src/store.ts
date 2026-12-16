import { randomUUID } from "node:crypto"
import { realpathSync, statSync } from "node:fs"
import type { SignedAdmission } from "./admission.ts"
import { canonical, contentDigest } from "./correction-trust.ts"
import type { AcceptedReview } from "./review.ts"
import type { Decision as OwnerDecision } from "./correction-provider.ts"
import { planCorrection, type WorkflowDef } from "@conductor/core"
import type { Database } from "./database.ts"
import { applyPatch, initialFeatureState } from "./state.ts"
import type { CreateFeatureInput } from "./state.ts"
import { DEFAULT_RETRY_BUDGET, accumulatePausedMs, boundDiagnostic, interpret } from "@conductor/core"
import type {
  Decision,
  FailureClass,
  FailureEnvelope,
  Feedback,
  FeatureState,
  FeatureStatus,
  JobRuntime,
  PipelineEvent,
  QueueEntryState,
  QueueEntryStatus,
  ResourceReason,
  Transition,
} from "@conductor/core"
import type {
  FenceRequest,
  RunCredentialRecord,
  RunnerBindingRecord,
  RunnerCleanupState,
  RunnerFenceRecord,
  RunnerOperationKind,
  RunnerOperationPhase,
  RunnerOperationRecord,
  RunnerSafetyStore,
  RunnerTransport,
} from "./runner-execution.ts"

/**
 * Post-commit change notification — the invalidation signal the API's
 * SSE stream fans out. Deliberately carries no payload beyond the kind
 * and feature id: subscribers refetch authoritative state over REST,
 * the notification itself is never a state carrier.
 */
export interface StoreChange {
  readonly kind: "feature" | "transition" | "run" | "finding" | "run_log"
  readonly featureId: string
}

export interface VerifiedCorrection {
  caller: string
  requestId: string
  payloadDigest: string
  policyDigest: string
  workflowDigest: string
  revision: number
  scenarioDigest?: string
  head: string
  decision: OwnerDecision
  roots: readonly string[]
  publication: readonly { job: string; step: string; operation?: "push" | "create" | "merge" }[]
}

type CorrectionResult = { status: "accepted" | "duplicate"; receipt: VerifiedCorrection } |
  { status: "request_conflict" | "already_corrected" | "unsafe_state" | "stale_revision" }

interface FeatureRow {
  revision: number
  guard_epoch: number
  workflow_digest: string | null
  id: string
  title: string
  slug: string
  project_dir: string
  status: FeatureStatus
  workflow: string | null
  description: string | null
  pr: number | null
  escalation: string | null
  state: string
  feedback: string | null
  paused_at: number | null
  paused_ms: number
  time_created: number
  time_updated: number
}

function toFeatureState(row: FeatureRow): FeatureState {
  return JSON.parse(row.state) as FeatureState
}

function hasWaitingHumanStep(state: FeatureState): boolean {
  return Object.values(state.jobs).some(job =>
    Object.values(job.steps).some(step => step.status === "waiting_human"),
  )
}

/**
 * A feature's interpreter state plus the row metadata the API projects
 * (creation/update timestamps). The timestamps deliberately live OUTSIDE
 * `FeatureState`: the interpreter never writes them, so they are store
 * metadata returned alongside the state, not part of it.
 */
export interface FeatureRecord {
  readonly state: FeatureState
  readonly createdAt: number
  readonly updatedAt: number
}

function toFeatureRecord(row: FeatureRow): FeatureRecord {
  return { state: toFeatureState(row), createdAt: row.time_created, updatedAt: row.time_updated }
}

/** Pause-time accounting row (design.md: "budget clocks store accumulated
 *  paused duration") — lives outside `FeatureState`, same as escalation. */
export interface PauseAccounting {
  /** Set the instant the feature entered `paused`; null while not paused. */
  readonly pausedAt: number | null
  /** Total ms accumulated across every CLOSED pause span so far. */
  readonly pausedMs: number
}

function toPauseAccounting(row: { paused_at: number | null; paused_ms: number }): PauseAccounting {
  return { pausedAt: row.paused_at, pausedMs: row.paused_ms }
}

export interface FeatureFilter {
  activeOnly?: boolean
  projectDir?: string
  statuses?: readonly FeatureStatus[]
}

function featureWhere(filter?: FeatureFilter): { where: string; params: (string | number)[] } {
  const clauses: string[] = []
  const params: (string | number)[] = []
  if (filter?.activeOnly) clauses.push("status IN ('running','paused','waiting_human','escalated')")
  if (filter?.projectDir !== undefined) {
    clauses.push("project_dir = ?")
    params.push(filter.projectDir)
  }
  if (filter?.statuses !== undefined && filter.statuses.length > 0) {
    clauses.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`)
    params.push(...filter.statuses)
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", params }
}

/** D5: `uncertain` is terminal for automatic execution (never an
 *  assertion of failure or success) — a run the safety layer fenced
 *  because a create/prompt/answer effect could not be established. */
export type RunStatus = "running" | "succeeded" | "failed" | "reaped" | "uncertain"

interface RunRow {
  id: string
  feature_id: string
  job_id: string
  step_id: string
  step_type: "agent" | "command" | "action"
  attempt: number
  status: RunStatus
  session_id: string | null
  outputs: string
  reason: string | null
  nudges: number
  completion_event: string | null
  completion_decisions: string | null
  action_handled: number
  metadata: string | null
  pending_state: string | null
  next_observation: number | null
  pending_question: string | null
  asked_at: number | null
  failure_class: FailureClass | null
  failure_source: string | null
  failure_retry_hint_ms: number | null
  paused_ms_at_dispatch: number
  time_started: number
  time_last_activity: number | null
  time_finished: number | null
  recover_notes: string | null
}

/** Resolved action identity recorded on an action run — pins `uses`, the
 *  resolved manifest version and the content digest the run executed
 *  against, independent of what the registry resolves to later. */
export interface RunActionMetadata {
  readonly uses: string
  readonly version: string
  readonly digest: string
}

export interface RunSummary {
  readonly id: string
  readonly featureId: string
  readonly jobId: string
  readonly stepId: string
  readonly stepType: "agent" | "command" | "action"
  readonly attempt: number
  readonly status: RunStatus
  readonly sessionId: string | null
  readonly outputs: Readonly<Record<string, string>>
  readonly reason: string | null
  readonly nudges: number
  readonly metadata: RunActionMetadata | null
  /** Opaque state a durable-pending action asked to see again on its next observation. */
  readonly pendingState: Readonly<Record<string, unknown>> | null
  /** When the reconciler should re-invoke a durable-pending action run. Null while not pending. */
  readonly nextObservation: number | null
  /** Question an interactive agent run asked; null when not waiting for an answer. */
  readonly pendingQuestion: string | null
  readonly askedAt: number | null
  /** The classified failure envelope this run concluded with, if any —
   *  null for a run that succeeded, is still running, or concluded
   *  before the retry-policy failure taxonomy existed. */
  readonly failure: FailureEnvelope | null
  /** The feature's cumulative `paused_ms` at the instant this run was
   *  dispatched — the streak-anchor baseline `planFailureDisposition`
   *  needs for a FIRST attempt (see `retry_episode.feature_paused_ms_at_start`'s
   *  doc comment): there is no other durable record of what the
   *  feature's pause total was at that past instant. */
  readonly pausedMsAtDispatch: number
  readonly timeStarted: number
  /** When this run last showed life — dispatch, accepted log appends,
   *  question flow, nudges. The reaper's TTL measures silence from here,
   *  never age from `timeStarted`. Falls back to `timeStarted` for rows
   *  predating the column. */
  readonly timeLastActivity: number
  readonly timeFinished: number | null
  readonly recoverNotes: string | null
}

function toRunSummary(row: RunRow): RunSummary {
  return {
    id: row.id,
    featureId: row.feature_id,
    jobId: row.job_id,
    stepId: row.step_id,
    stepType: row.step_type,
    attempt: row.attempt,
    status: row.status,
    sessionId: row.session_id,
    outputs: JSON.parse(row.outputs) as Record<string, string>,
    reason: row.reason,
    nudges: row.nudges,
    metadata: row.metadata ? (JSON.parse(row.metadata) as RunActionMetadata) : null,
    pendingState: row.pending_state ? (JSON.parse(row.pending_state) as Record<string, unknown>) : null,
    nextObservation: row.next_observation,
    pendingQuestion: row.pending_question,
    askedAt: row.asked_at,
    failure: toFailureEnvelope(row.failure_class, row.failure_source, row.reason, row.failure_retry_hint_ms),
    pausedMsAtDispatch: row.paused_ms_at_dispatch,
    timeStarted: row.time_started,
    timeLastActivity: row.time_last_activity ?? row.time_started,
    timeFinished: row.time_finished,
    recoverNotes: row.recover_notes,
  }
}

function toFailureEnvelope(
  failureClass: FailureClass | null,
  source: string | null,
  diagnostic: string | null,
  retryHintMs: number | null,
): FailureEnvelope | null {
  if (failureClass === null || source === null) return null
  return {
    class: failureClass,
    diagnostic: diagnostic ?? "",
    source,
    ...(retryHintMs !== null ? { retryHintMs } : {}),
  }
}

export interface TransitionEntry {
  readonly event: PipelineEvent | { kind: "human.clarified"; requestId: string }
  readonly decisions: readonly Decision[]
  readonly time: number
}

export interface FindingCounts {
  readonly new: number
  readonly fixed: number
  readonly dismissed: number
  readonly reopened: number
}

export type RunLogSource = "process" | "action" | "agent" | "tool" | "step"

export interface RunLogEntryInput {
  readonly source: RunLogSource
  readonly text: string
}

export interface RunLogLine {
  readonly seq: number
  readonly time: number
  readonly source: RunLogSource
  readonly text: string
}

export interface RunLogPage {
  readonly lines: readonly RunLogLine[]
  /** Cursor for the next fetch: the highest seq the caller has seen. */
  readonly nextSeq: number
  /** True when more lines exist beyond this page. */
  readonly truncated: boolean
}

/** Per-run size cap for run_log chunk text — enforced at write, drop-oldest. */
const RUN_LOG_CAP_BYTES = 2 * 1024 * 1024
/** run_log change notifications for one run coalesce within this window. */
const RUN_LOG_EMIT_WINDOW_MS = 1_000

export interface FindingView {
  readonly historical?: true
  readonly blocking: boolean | null
  readonly acceptanceTests: readonly string[]
  readonly sourceJobId: string | null
  readonly sourceRunId: string | null
  readonly reviewedHead: string | null
  readonly id: string
  readonly stepId: string
  readonly path: string
  readonly line: number
  readonly severity: string
  readonly tags: string[]
  readonly body: string
  readonly status: "new" | "fixed" | "dismissed" | "reopened"
  readonly resolution: string | null
  readonly threadId: string | null
  readonly synced: boolean
}

// --------------------------------------------------------------- retry episodes

export type RetryEpisodeStatus = "scheduled" | "claimed" | "closed"

interface RetryEpisodeRow {
  id: string
  feature_id: string
  job_id: string
  step_id: string
  status: RetryEpisodeStatus
  attempts: number
  started_at: number
  paused_ms: number
  feature_paused_ms_at_start: number
  next_attempt_at: number | null
  delay_ms: number | null
  schedule_source: "backoff" | "retry_hint" | null
  max_attempts: number
  max_elapsed_ms: number
  last_failure_class: FailureClass | null
  last_failure_source: string | null
  last_failure_diagnostic: string | null
  last_failure_retry_hint_ms: number | null
  last_failure_at: number | null
  recovered_from: string | null
  version: number
  closed_reason: string | null
  time_created: number
  time_updated: number
}

/**
 * A durable retry episode — the persisted counterpart of
 * `RetryEpisodeState`/`FailureRouteDecision` in
 * `packages/core/src/lifecycle.ts`. `attempts`/`startedAt`/`pausedMs`
 * round-trip straight into `decideFailureRoute`'s episode argument; the
 * store never re-derives that arithmetic.
 */
export interface RetryEpisodeRecord {
  readonly id: string
  readonly featureId: string
  readonly jobId: string
  readonly stepId: string
  readonly status: RetryEpisodeStatus
  readonly attempts: number
  readonly startedAt: number
  /** The stale, only-updated-while-this-episode-is-open pause total —
   *  kept for backward-compatible reads, but budget math should use
   *  `featurePausedMsAtStart` plus the feature's CURRENT cumulative
   *  `paused_ms` instead (see that field's doc comment): this column
   *  misses any pause span that happened while the episode was
   *  scheduled-but-not-yet-open or while no episode existed at all. */
  readonly pausedMs: number
  /** Snapshot of the feature's cumulative `paused_ms` at the streak's
   *  anchor time — the anchor run's `pausedMsAtDispatch` for a genuinely
   *  first episode, or copied forward unchanged from the immediately
   *  preceding episode for a chained one (mirrors `startedAt`'s own
   *  inheritance rule). Effective streak pause time = feature's CURRENT
   *  cumulative `paused_ms` − this snapshot, which — unlike `pausedMs`
   *  above — counts every pause span inside the streak exactly once,
   *  including spans during an executing attempt (no open episode row
   *  to fold into). */
  readonly featurePausedMsAtStart: number
  /** Null once claimed or closed — a claimed/closed episode is not "due". */
  readonly nextAttemptAt: number | null
  readonly delayMs: number | null
  readonly scheduleSource: "backoff" | "retry_hint" | null
  readonly maxAttempts: number
  readonly maxElapsedMs: number
  readonly lastFailure: FailureEnvelope | null
  readonly lastFailureAt: number | null
  /** The episode this one was recovered from (retry-budget spec: "old
   *  failure history remains in the timeline"), null for a first episode. */
  readonly recoveredFrom: string | null
  readonly version: number
  readonly closedReason: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

function toRetryEpisodeRecord(row: RetryEpisodeRow): RetryEpisodeRecord {
  return {
    id: row.id,
    featureId: row.feature_id,
    jobId: row.job_id,
    stepId: row.step_id,
    status: row.status,
    attempts: row.attempts,
    startedAt: row.started_at,
    pausedMs: row.paused_ms,
    featurePausedMsAtStart: row.feature_paused_ms_at_start,
    nextAttemptAt: row.next_attempt_at,
    delayMs: row.delay_ms,
    scheduleSource: row.schedule_source,
    maxAttempts: row.max_attempts,
    maxElapsedMs: row.max_elapsed_ms,
    lastFailure: toFailureEnvelope(row.last_failure_class, row.last_failure_source, row.last_failure_diagnostic, row.last_failure_retry_hint_ms),
    lastFailureAt: row.last_failure_at,
    recoveredFrom: row.recovered_from,
    version: row.version,
    closedReason: row.closed_reason,
    createdAt: row.time_created,
    updatedAt: row.time_updated,
  }
}

// --------------------------------------------------------------- resource waits

export type ResourceWaitStatus = "waiting" | "claimed" | "closed"

interface ResourceWaitRow {
  id: string
  feature_id: string
  job_id: string
  step_id: string
  status: ResourceWaitStatus
  reason: ResourceReason
  first_observed_at: number
  latest_observed_at: number
  observation_count: number
  next_observation_at: number | null
  deadline_at: number
  diagnostic: string | null
  version: number
  closed_reason: string | null
  time_created: number
  time_updated: number
}

/**
 * A durable resource-wait observation episode — the persisted
 * counterpart of `ResourceWaitState`/`ResourceWaitRouteDecision` in
 * `packages/core/src/lifecycle.ts`. No executable attempt began for a
 * resource wait (failure-classification spec: "distinct from an
 * attempt failure"), so it never touches a step's retry budget.
 */
export interface ResourceWaitRecord {
  readonly id: string
  readonly featureId: string
  readonly jobId: string
  readonly stepId: string
  readonly status: ResourceWaitStatus
  readonly reason: ResourceReason
  readonly firstObservedAt: number
  readonly latestObservedAt: number
  readonly observationCount: number
  /** Null once claimed or closed. */
  readonly nextObservationAt: number | null
  readonly deadlineAt: number
  readonly diagnostic: string | null
  readonly version: number
  readonly closedReason: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

function toResourceWaitRecord(row: ResourceWaitRow): ResourceWaitRecord {
  return {
    id: row.id,
    featureId: row.feature_id,
    jobId: row.job_id,
    stepId: row.step_id,
    status: row.status,
    reason: row.reason,
    firstObservedAt: row.first_observed_at,
    latestObservedAt: row.latest_observed_at,
    observationCount: row.observation_count,
    nextObservationAt: row.next_observation_at,
    deadlineAt: row.deadline_at,
    diagnostic: row.diagnostic,
    version: row.version,
    closedReason: row.closed_reason,
    createdAt: row.time_created,
    updatedAt: row.time_updated,
  }
}

// --------------------------------------------------------------- answer deliveries

/** D5 adds `submitted` (open but non-reclaimable — a lease cannot resend
 *  it) and `unknown` (terminal for automatic handling; fences the run,
 *  retains notes/question for audit) to the five existing dispositions. */
export type AnswerDeliveryStatus = "pending" | "claimed" | "delivered" | "failed" | "cancelled" | "submitted" | "unknown"

interface AnswerDeliveryRow {
  id: string
  feature_id: string
  run_id: string
  job_id: string
  step_id: string
  question_generation: number
  notes: string
  target_session_id: string | null
  delivery_token: string
  status: AnswerDeliveryStatus
  failure_detail: string | null
  claimed_at: number | null
  lease_expires_at: number | null
  /** Delivery attempts made so far (transient-failure releases increment
   *  this) — the same bounded-retry counter `retry_episode.attempts`
   *  keeps for step retries, mirrored here so a persistently unreachable
   *  session/runner cannot retry forever. */
  attempt_count: number
  /** When this delivery becomes due for its NEXT attempt again — NULL
   *  means due now (a fresh `pending` row, or a `claimed` row whose
   *  lease alone governs due-ness). Set on a transient-failure release
   *  to the class-default backoff's computed delay from acceptance. */
  next_attempt_at: number | null
  /** The finite wall-clock elapsed deadline from acceptance, fixed once
   *  at INSERT time — mirrors `retry_episode.max_elapsed_ms`'s role but
   *  stored as an absolute time since a delivery has no separate
   *  "episode start" from its own acceptance. */
  deadline_at: number | null
  version: number
  time_created: number
  time_updated: number
}

/**
 * A durably accepted human answer awaiting confirmed delivery into its
 * run's live session — the confirmation-of-effect split
 * harden-interactive-answer-delivery adds ahead of the runner prompt:
 * acceptance (this row) commits BEFORE the side effect, delivery
 * confirmation clears the question only after the runner accepts it.
 */
export interface AnswerDeliveryRecord {
  readonly id: string
  readonly featureId: string
  readonly runId: string
  readonly jobId: string
  readonly stepId: string
  /** The asking run's `asked_at` at acceptance — identifies which
   *  question this delivery answers (a run has no explicit generation
   *  counter; `asked_at` already changes each time a new question is
   *  parked). */
  readonly questionGeneration: number
  readonly notes: string
  readonly targetSessionId: string | null
  /** Conductor-generated idempotency marker carried into the prompt. */
  readonly deliveryToken: string
  readonly status: AnswerDeliveryStatus
  readonly failureDetail: string | null
  readonly claimedAt: number | null
  readonly leaseExpiresAt: number | null
  readonly attemptCount: number
  readonly nextAttemptAt: number | null
  readonly deadlineAt: number | null
  readonly version: number
  readonly createdAt: number
  readonly updatedAt: number
}

function toAnswerDeliveryRecord(row: AnswerDeliveryRow): AnswerDeliveryRecord {
  return {
    id: row.id,
    featureId: row.feature_id,
    runId: row.run_id,
    jobId: row.job_id,
    stepId: row.step_id,
    questionGeneration: row.question_generation,
    notes: row.notes,
    targetSessionId: row.target_session_id,
    deliveryToken: row.delivery_token,
    status: row.status,
    failureDetail: row.failure_detail,
    claimedAt: row.claimed_at,
    leaseExpiresAt: row.lease_expires_at,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at,
    deadlineAt: row.deadline_at,
    version: row.version,
    createdAt: row.time_created,
    updatedAt: row.time_updated,
  }
}

// --------------------------------------------------------------- recovery dispatch

export type RecoveryDispatchStatus = "unhandled" | "handled"

interface RecoveryDispatchRow {
  id: string
  feature_id: string
  job_id: string
  step_id: string
  status: RecoveryDispatchStatus
  time_created: number
  time_updated: number
  notes: string | null
}

/**
 * A durable dispatch-intent row for one operator-recovered target — the
 * run-less counterpart of the `run.completion_decisions` outbox. Written
 * in the SAME transaction as `recoverStepTargets`'s DAG repair, so a
 * crash between "feature flipped to running" and "the recovered step's
 * run/wait actually got created" leaves a durable trace the reconciler
 * can replay instead of a `running` feature with no anchor at all.
 */
export interface RecoveryDispatchRecord {
  readonly id: string
  readonly featureId: string
  readonly jobId: string
  readonly stepId: string
  readonly status: RecoveryDispatchStatus
  readonly createdAt: number
  readonly updatedAt: number
  readonly notes: string | null
}

function toRecoveryDispatchRecord(row: RecoveryDispatchRow): RecoveryDispatchRecord {
  return {
    id: row.id,
    featureId: row.feature_id,
    jobId: row.job_id,
    stepId: row.step_id,
    status: row.status,
    createdAt: row.time_created,
    updatedAt: row.time_updated,
    notes: row.notes,
  }
}

export type AcceptAnswerResult =
  | { readonly kind: "accepted"; readonly delivery: AnswerDeliveryRecord }
  | { readonly kind: "already_accepted" }
  | { readonly kind: "not_asking" }
  | { readonly kind: "run_not_active" }

/**
 * `Store.confirmAnswerDelivered`'s discriminated outcome (review fix):
 * `confirmed` is the normal effect-confirmed success; `stale_superseded`
 * is the atomically-cancelled-instead-of-confirmed outcome when the
 * run's open question moved on before this delivery could be confirmed
 * (see the method's doc comment); `not_claimed` covers every other
 * reason the guard failed (delivery no longer claimed, run no longer
 * running, or a repeat call racing an earlier winner).
 */
export type ConfirmAnswerDeliveredResult =
  | { readonly kind: "confirmed" }
  | { readonly kind: "stale_superseded" }
  | { readonly kind: "not_claimed" }

// --------------------------------------------------------------- runner safety

interface RunnerBindingRow {
  run_id: string
  transport: RunnerTransport
  profile_id: string | null
  config_digest: string | null
  directory: string
  daemon_generation: number
  session_ref: string | null
  remote_session_id: string | null
  process_generation: number
  phase: "active" | "fenced" | "concluded"
  time_created: number
  time_updated: number
}

function toRunnerBindingRecord(row: RunnerBindingRow): RunnerBindingRecord {
  return {
    runId: row.run_id,
    transport: row.transport,
    profileId: row.profile_id,
    configDigest: row.config_digest,
    directory: row.directory,
    daemonGeneration: row.daemon_generation,
    sessionRef: row.session_ref,
    remoteSessionId: row.remote_session_id,
    processGeneration: row.process_generation,
    phase: row.phase,
    createdAt: row.time_created,
    updatedAt: row.time_updated,
  }
}

interface RunnerOperationRow {
  id: string
  run_id: string
  kind: RunnerOperationKind
  logical_key: string
  payload_digest: string
  phase: RunnerOperationPhase
  owner_generation: number
  version: number
  stop_reason: string | null
  diagnostic_code: string | null
  diagnostic: string | null
  time_created: number
  time_updated: number
}

function toRunnerOperationRecord(row: RunnerOperationRow): RunnerOperationRecord {
  return {
    id: row.id,
    runId: row.run_id,
    kind: row.kind,
    logicalKey: row.logical_key,
    payloadDigest: row.payload_digest,
    phase: row.phase,
    ownerGeneration: row.owner_generation,
    version: row.version,
    stopReason: row.stop_reason,
    diagnosticCode: row.diagnostic_code,
    diagnostic: row.diagnostic ?? null,
    createdAt: row.time_created,
    updatedAt: row.time_updated,
  }
}

interface RunnerFenceRow {
  run_id: string
  reason_code: RunnerFenceRecord["reasonCode"]
  operation_id: string | null
  cleanup_state: RunnerCleanupState
  created_at: number
  resolved_at: number | null
  resolution_note: string | null
  classification?: "no_effect" | "replay_safe" | "unsafe" | null
  evidence?: string | null
  classified_at?: number | null
}

function toRunnerFenceRecord(row: RunnerFenceRow): RunnerFenceRecord {
  return {
    runId: row.run_id,
    reasonCode: row.reason_code,
    operationId: row.operation_id,
    cleanupState: row.cleanup_state,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolutionNote: row.resolution_note,
    classification: row.classification ?? null,
    evidence: row.evidence ? (JSON.parse(row.evidence) as Record<string, unknown>) : null,
    classifiedAt: row.classified_at ?? null,
  }
}

interface RunCredentialRow {
  id: string
  run_id: string
  attempt: number
  process_generation: number
  token_hash: string
  issued_at: number
  expires_at: number | null
  revoked_at: number | null
  revocation_reason: string | null
}

function toRunCredentialRecord(row: RunCredentialRow): RunCredentialRecord {
  return {
    id: row.id,
    runId: row.run_id,
    attempt: row.attempt,
    processGeneration: row.process_generation,
    tokenHash: row.token_hash,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    revocationReason: row.revocation_reason,
  }
}

export interface QueueSettings {
  readonly projectDir: string
  readonly paused: boolean
  readonly parallelism: number
  /** Null until the first settings write; the defaults apply until then. */
  readonly timeUpdated: number | null
}

export interface QueueEntryRecord {
  readonly id: string
  readonly projectDir: string
  readonly change: string
  readonly position: number
  readonly status: QueueEntryStatus
  readonly reason: string | null
  /** The last `QueueEntryState` the planner produced, as persisted. */
  readonly state: QueueEntryState | null
  readonly featureId: string | null
  readonly claimToken: string | null
  readonly claimedAt: number | null
  readonly timeCreated: number
  readonly timeUpdated: number
}

export interface QueueSnapshot {
  readonly settings: QueueSettings
  /** Live and final (merged/removed) entries, in position order. */
  readonly entries: readonly QueueEntryRecord[]
}

export interface QueueTransitionRecord {
  readonly id: number
  readonly entryId: string
  readonly fromStatus: QueueEntryStatus | null
  readonly toStatus: QueueEntryStatus
  readonly reason: string | null
  readonly time: number
}

export type ChangeQueueErrorCode = "duplicate_entry" | "invalid_order" | "invalid_settings"

export class ChangeQueueError extends Error {
  constructor(
    readonly code: ChangeQueueErrorCode,
    message: string,
    /** The offending entry, when one is known (the live duplicate, an unmovable entry). */
    readonly entryId?: string,
  ) {
    super(message)
    this.name = "ChangeQueueError"
  }
}

export type RemoveQueueEntryResult =
  | { readonly removed: true; readonly entry: QueueEntryRecord }
  | { readonly removed: false; readonly refusal: "not_found" }
  | { readonly removed: false; readonly refusal: "started" | "final"; readonly entry: QueueEntryRecord }

export interface QueueStatusChange {
  readonly entryId: string
  readonly from: QueueEntryStatus
  readonly to: QueueEntryStatus
}

interface QueueEntryRow {
  id: string
  project_dir: string
  change: string
  position: number
  status: QueueEntryStatus
  reason: string | null
  state: string | null
  feature_id: string | null
  claim_token: string | null
  claimed_at: number | null
  time_created: number
  time_updated: number
}

function toQueueEntryRecord(row: QueueEntryRow): QueueEntryRecord {
  return {
    id: row.id,
    projectDir: row.project_dir,
    change: row.change,
    position: row.position,
    status: row.status,
    reason: row.reason,
    state: row.state === null ? null : (JSON.parse(row.state) as QueueEntryState),
    featureId: row.feature_id,
    claimToken: row.claim_token,
    claimedAt: row.claimed_at,
    timeCreated: row.time_created,
    timeUpdated: row.time_updated,
  }
}

const QUEUE_FINAL_STATUSES: ReadonlySet<QueueEntryStatus> = new Set(["merged", "removed"])
/** Entries that have not started: the only ones the operator may reorder or remove without abandoning a feature. */
const QUEUE_UNSTARTED_STATUSES: ReadonlySet<QueueEntryStatus> = new Set(["waiting", "blocked", "invalid"])

function stateReason(state: QueueEntryState): string | null {
  return "reason" in state ? state.reason : null
}

export class WorkerInvocationConflict extends Error {
  constructor() { super("Ask invocation_id already used with a different payload") }
}

export class Store implements RunnerSafetyStore {
  private readonly changeListeners = new Set<(change: StoreChange) => void>()
  private readonly queueListeners = new Set<() => void>()

  onQueueChange(listener: () => void) {
    this.queueListeners.add(listener)
    return () => this.queueListeners.delete(listener)
  }

  private queueChanged() {
    for (const listener of this.queueListeners) {
      try { listener() } catch { /* The transaction already committed. */ }
    }
  }
  /** run id → last run_log emission time; throttles run_log notifications at the source. */
  private readonly runLogEmits = new Map<string, number>()

  constructor(
    private readonly db: Database,
    private readonly clock: { now(): number } = { now: () => Date.now() },
  ) {}

  /**
   * Subscribe to post-commit change notifications. Listeners fire AFTER
   * the mutating transaction has committed — a notified subscriber
   * refetching over the same store always observes the new state. A
   * throwing listener is swallowed: observation must never break a
   * state transition that is already durable.
   */
  onChange(listener: (change: StoreChange) => void): () => void {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  private emit(change: StoreChange): void {
    for (const listener of this.changeListeners) {
      try {
        listener(change)
      } catch {
        // Listeners are projections; a broken one never blocks the store.
      }
    }
  }

  private directoryIdentity(path: string) {
    try {
      const dir = realpathSync(path)
      const stat = statSync(dir, { bigint: true })
      return stat.isDirectory() ? { dir, key: `${stat.dev}:${stat.ino}` } : null
    } catch {
      return null
    }
  }

  // Host only. Enrollment and ordinary starts take the same SQLite write lock.
  enrollProject(path: string): boolean {
    return this.db.transaction(() => {
      const target = this.directoryIdentity(path)
      if (!target) return false
      const prior = this.db.query("SELECT project_dir, directory_id FROM protected_project WHERE project_dir=? OR directory_id=?")
        .get(target.dir, target.key) as { project_dir: string; directory_id: string } | null
      if (prior) return prior.project_dir === target.dir && prior.directory_id === target.key
      const claims = this.db.query("SELECT project_dir FROM change_queue_entry WHERE status='starting'").all() as { project_dir: string }[]
      for (const claim of claims) {
        const identity = this.directoryIdentity(claim.project_dir)
        if (!identity || identity.key === target.key) return false
      }
      const rows = this.db.query("SELECT id, project_dir, status FROM feature").all() as Pick<FeatureRow, "id" | "project_dir" | "status">[]
      for (const row of rows) {
        const identity = this.directoryIdentity(row.project_dir)
        const terminal = row.status === "done" || row.status === "abandoned"
        if (!identity && !terminal) return false
        if (row.project_dir !== target.dir && identity?.key !== target.key) continue
        if ((!terminal && row.status !== "paused") || this.hasOpenExecution(row.id) || this.correctionIntent(row.id).length) return false
      }
      this.db.run("INSERT INTO protected_project VALUES (?, ?, ?)", [target.dir, target.key, this.clock.now()])
      return true
    }).immediate()
  }

  startProtection(path: string, registered: string = path): "ordinary" | "protected" | "unknown" {
    if (!this.db.query("SELECT 1 FROM protected_project LIMIT 1").get()) return "ordinary"
    const target = this.directoryIdentity(path)
    if (!target || target.dir !== registered) return "unknown"
    const rows = this.db.query("SELECT project_dir, directory_id FROM protected_project WHERE project_dir IN (?, ?) OR directory_id=?")
      .all(path, registered, target.key) as { project_dir: string; directory_id: string }[]
    if (!rows.length) return "ordinary"
    return rows.length === 1 && rows[0]!.project_dir === registered && rows[0]!.directory_id === target.key ? "protected" : "unknown"
  }

  startOrdinary(input: CreateFeatureInput, registered: string) {
    return this.db.transaction(() => {
      const protection = this.startProtection(input.projectDir, registered)
      if (protection !== "ordinary") return protection
      return this.createFeature(input)
    }).immediate()
  }

  createFeature(input: CreateFeatureInput): FeatureState {
    const state = this.insertFeature(input, randomUUID())
    this.emit({ kind: "feature", featureId: state.id })
    return state
  }

  private insertFeature(input: CreateFeatureInput, id: string, admitted = false): FeatureState {
    const now = this.clock.now()
    const state: FeatureState = { ...initialFeatureState({ ...input, id }), ...(admitted ? { admitted: true } : {}) }
    this.db.run(
      `INSERT INTO feature (id, slug, project_dir, title, workflow, description, status, pr, escalation, state, feedback, time_created, time_updated${input.workflowDigest == null ? "" : ", workflow_digest"})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${input.workflowDigest == null ? "" : ", ?"})`,
      [
        state.id,
        state.slug,
        state.projectDir,
        state.title,
        state.workflow,
        state.description,
        state.status,
        state.pr,
        null,
        JSON.stringify(state),
        null,
        now,
        now,
        ...(input.workflowDigest == null ? [] : [input.workflowDigest]),
      ],
    )
    return state
  }

  admission(id: string) {
    const row = this.db.query("SELECT * FROM delivery_admission WHERE feature_id=?").get(id) as
      { signed_record: string; dispatch: string; dispatch_owner: string | null; boundaries: string; generation: string; entry_id: string } | null
    return row && { signed: JSON.parse(row.signed_record) as SignedAdmission, dispatch: row.dispatch, owner: row.dispatch_owner,
      publication: JSON.parse(row.boundaries) as VerifiedCorrection["publication"], generation: row.generation, queue: row.entry_id }
  }

  bindCheckout(id: string, runId: string, worktree: string, branch: string): boolean {
    return this.db.transaction(() => {
      const state = this.getFeature(id)
      const run = this.getRunById(runId)
      if (!state?.admitted || state.status !== "running" || state.worktree !== null || state.branch !== null ||
          run?.featureId !== id || run.status !== "running" || run.stepType !== "action" ||
          state.jobs[run.jobId]?.currentStep !== run.stepId || !this.admission(id)) return false
      return !!this.db.query("UPDATE feature SET state=? WHERE id=? RETURNING id").get(JSON.stringify({ ...state, worktree, branch }), id)
    }).immediate()
  }

  deliveryGuard(id: string) {
    const correction = this.clarification(id)
    const start = this.admission(id)
    if (!start) return correction
    const { delivery, reserved, target } = start.signed.record
    return { decision: correction?.decision ?? delivery, publication: start.publication, policyDigest: target.policyDigest,
      workflowDigest: target.workflowDigest, scenarioDigest: contentDigest({ scenarios: delivery.request.scenarios, reserved }) }
  }

  claimDispatch(id: string, owner: string, generation: string, transition: Transition) {
    const claimed = this.db.transaction(() => {
      const state = this.getFeature(id)
      if (!state?.admitted || state.status !== "running" || Object.keys(state.jobs).length ||
          this.getQueueSettings(state.projectDir).paused || this.startProtection(state.projectDir) !== "protected") return false
      if (!this.db.run(`UPDATE delivery_admission SET dispatch='claimed', dispatch_owner=? WHERE feature_id=? AND generation=?
          AND dispatch='pending' AND entry_id IN (SELECT id FROM change_queue_entry WHERE feature_id=? AND status='running')`,
          [owner, id, generation, id]).changes) return false
      this.applyTransitionTx(id, { kind: "feature.start" }, transition)
      return true
    }).immediate()
    if (claimed) this.emit({ kind: "transition", featureId: id })
    return claimed
  }

  settleDispatch(id: string, owner: string, uncertain: boolean) {
    const changed = this.db.transaction(() => {
      if (!this.db.run(`UPDATE delivery_admission SET dispatch=? WHERE feature_id=? AND dispatch_owner=? AND dispatch='claimed'`,
          [uncertain ? "uncertain" : "handled", id, owner]).changes) return false
      if (uncertain) this.escalateOnce(id, "dispatch_uncertain", undefined, false)
      return true
    }).immediate()
    if (changed) this.emit({ kind: "transition", featureId: id })
    return changed
  }

  admit(signed: SignedAdmission, workflow: string, boundaries: VerifiedCorrection["publication"], validate: () => boolean): FeatureState | null {
    const { target, authorization, delivery, title, prompt } = signed.record
    const id = delivery.request.feature
    const state = this.db.transaction(() => {
      const entry = this.getQueueEntry(target.queue)
      if (!entry || entry.status !== "starting" || entry.claimToken !== target.generation || entry.featureId !== null ||
          entry.change !== target.change || entry.projectDir !== target.project || this.getQueueSettings(target.project).paused ||
          this.startProtection(target.project) !== "protected" || this.getFeature(id) ||
          this.db.query("SELECT 1 FROM delivery_admission WHERE authorization=? OR generation=?").get(authorization, target.generation) ||
          !validate()) return null
      const created = this.insertFeature({ projectDir: target.project, title, description: prompt, slug: target.change,
        workflow, workflowDigest: target.workflowDigest, input: target.inputs }, id, true)
      this.db.run(`INSERT INTO delivery_admission (feature_id, entry_id, authorization, generation, signed_record, boundaries, dispatch)
        VALUES (?, ?, ?, ?, ?, ?, 'pending')`, [id, entry.id, authorization, target.generation, JSON.stringify(signed), canonical(boundaries)])
      if (!this.linkEntry(entry.id, target.generation, id)) throw new Error("Lost admission claim")
      return created
    }).immediate()
    if (state) {
      this.emit({ kind: "feature", featureId: state.id })
      this.queueChanged()
    }
    return state
  }

  getFeature(id: string): FeatureState | null {
    const row = this.db.query("SELECT * FROM feature WHERE id = ?").get(id) as FeatureRow | null
    return row ? toFeatureState(row) : null
  }

  /** Feedback snapshot attached by the most recent rerun transition, if any. */
  getFeedback(id: string): Feedback | null {
    const row = this.db.query("SELECT feedback FROM feature WHERE id = ?").get(id) as { feedback: string | null } | null
    return row?.feedback ? (JSON.parse(row.feedback) as Feedback) : null
  }

  listFeatures(filter?: FeatureFilter): FeatureState[] {
    return this.listFeatureRecords(filter).map(record => record.state)
  }

  /** Feature state plus row timestamps — the API's projection read. */
  getFeatureRecord(id: string): FeatureRecord | null {
    const row = this.db.query("SELECT * FROM feature WHERE id = ?").get(id) as FeatureRow | null
    return row ? toFeatureRecord(row) : null
  }

  listFeatureRecords(filter?: FeatureFilter): FeatureRecord[] {
    const { where, params } = featureWhere(filter)
    const rows = this.db.query(`SELECT * FROM feature ${where} ORDER BY time_created DESC`).all(...params) as FeatureRow[]
    return rows.map(toFeatureRecord)
  }

  findFeatureByPr(pr: number): FeatureState | null {
    const row = this.db.query("SELECT * FROM feature WHERE pr = ? AND status NOT IN ('done','abandoned')").get(pr) as FeatureRow | null
    return row ? toFeatureState(row) : null
  }

  /** Escalation reason, tracked outside the core `FeatureState` shape. Null when not escalated. */
  getEscalation(id: string): string | null {
    const row = this.db.query("SELECT escalation FROM feature WHERE id = ?").get(id) as { escalation: string | null } | null
    return row?.escalation ?? null
  }

  /**
   * Applies a `Transition`'s patch to the feature's persisted graph
   * state and appends the audit row in ONE transaction: the invariant
   * every restart-recovery/duplicate-report guarantee depends on.
   */
  applyTransition(featureId: string, event: PipelineEvent, transition: Transition): void {
    this.db.transaction(() => {
      if (event.kind === "human.resumed" && this.legacyStartBlocked(featureId)) throw new Error("legacy_correction_required")
      this.applyTransitionTx(featureId, event, transition)
    }).immediate()
    this.emit({ kind: "transition", featureId })
  }

  legacyStartBlocked(featureId: string): boolean {
    const state = this.getFeature(featureId)
    return !!state && !state.clarified && !state.admitted && this.startProtection(state.projectDir) !== "ordinary"
  }

  markEscalated(featureId: string, reason: string): boolean {
    return this.escalateOnce(featureId, reason)
  }

  stopPublication(featureId: string, runId: string, revision: number, reason = "evidence_missing"): boolean {
    return this.escalateOnce(featureId, reason, { runId, revision })
  }

  private escalateOnce(featureId: string, reason: string, publication?: { runId: string; revision: number }, emit = true): boolean {
    const now = this.clock.now()
    const changed = this.db.transaction(() => {
      const row = this.db.query("SELECT status, state FROM feature WHERE id = ?").get(featureId) as { status: string; state: string } | null
      if (!row || row.status === "escalated" || row.status === "done" || row.status === "abandoned") return false
      if (publication) {
        const { runId, revision } = publication
        const current = this.correctionIdentity(featureId)
        const run = this.getRunById(runId)
        if (row.status !== "running" || current?.revision !== revision || run?.featureId !== featureId || run.status !== "running" ||
            current.state.jobs[run.jobId]?.currentStep !== run.stepId ||
            !this.deliveryGuard(featureId)?.publication.some(b => b.job === run.jobId && b.step === run.stepId)) return false
        const evidence = this.db.query("SELECT records FROM correction_evidence WHERE run_id=?").get(runId) as { records: string } | null
        // A passing record commits before the publisher starts. A crash can hide its result.
        const uncertain = evidence && !JSON.parse(evidence.records).some((record: string) => JSON.parse(record).outcome === "fail")
        if (current.state.admitted) reason = uncertain ? "dispatch_uncertain" : reason
        else reason = uncertain ? "The publication result is unknown. Check the remote repository." : "The checks blocked publication before dispatch."
        this.db.run("UPDATE run SET status=?, reason=?, time_finished=? WHERE id=?", [uncertain ? "uncertain" : "failed", reason, now, runId])
        this.revokeCredentialsForRun(runId, "run_concluded")
      }
      const stateObj = JSON.parse(row.state) as Record<string, unknown>
      stateObj["status"] = "escalated"
      if (stateObj.admitted) {
        // A late worker result cannot resolve an escalation. Keep agent runs for the runner fence.
        for (const active of this.listActiveRuns(featureId)) {
          this.revokeCredentialsForRun(active.id, "run_concluded")
          if (active.stepType !== "agent") {
            this.db.run("UPDATE run SET status='uncertain', reason=?, time_finished=? WHERE id=? AND status='running'",
              [reason, now, active.id])
          }
        }
      }
      this.db.run(
        "UPDATE feature SET status = ?, escalation = ?, state = ?, time_updated = ? WHERE id = ?",
        ["escalated", reason, JSON.stringify(stateObj), now, featureId],
      )
      this.notifyStatusChangeTx(featureId, row.status as FeatureStatus, "escalated", reason)
      this.db.run(
        "INSERT INTO transition_log (feature_id, event, decisions, time_created) VALUES (?, ?, ?, ?)",
        [featureId, JSON.stringify({ kind: "reconcile.repair" }), JSON.stringify([{ kind: "escalate", reason }]), now],
      )
      return true
    })()
    if (changed && emit) this.emit({ kind: "transition", featureId })
    return changed
  }

  setFeatureStatus(featureId: string, status: FeatureStatus): boolean {
    const now = this.clock.now()
    const changed = this.db.transaction(() => {
      const row = this.db.query("SELECT status, state FROM feature WHERE id = ?").get(featureId) as { status: string; state: string } | null
      if (!row || row.status === status) return false
      const stateObj = JSON.parse(row.state) as Record<string, unknown>
      stateObj["status"] = status
      this.db.run(
        "UPDATE feature SET status = ?, state = ?, time_updated = ?, escalation = NULL WHERE id = ?",
        [status, JSON.stringify(stateObj), now, featureId],
      )
      this.notifyStatusChangeTx(featureId, row.status as FeatureStatus, status)
      return true
    })()
    if (changed) this.emit({ kind: "transition", featureId })
    return changed
  }

  /**
   * Operator recovery: put the recovered targets back into a consistent
   * DAG shape so completions land and the cascade can resume. Each
   * target job goes back to running with its step as currentStep (the
   * interpreter's completion guard requires `currentStep === stepId` —
   * without this the recovered run's conclusion is "stale" and dropped)
   * and its attempt counter resets to 0 so the interpreter's budget
   * check starts a fresh episode instead of counting toward the
   * exhausted one (retry-budget spec: "the selected failed step
   * receives a new finite budget"). Jobs skipped by the original
   * failure cascade reset to pending so the cascade re-evaluates them
   * when the recovered jobs conclude.
   *
   * The status/version/idempotency guards that used to run as engine
   * preflight checks are authoritative HERE, inside the same
   * transaction as the mutation: a racing duplicate delivery or a
   * status/version that moved between the engine's read and this call
   * is caught atomically instead of leaving a window where two callers
   * both pass the preflight and both mutate. The engine may still run
   * its own preflight for a fast, cheap rejection message — this
   * transaction is what actually decides.
   */
  recoverStepTargets(
    featureId: string,
    targets: readonly { jobId: string; stepId: string }[],
    options: { readonly expectedVersion?: number; readonly idempotencyKey?: string; readonly notes?: string | null; readonly acknowledgeUncertain?: boolean; readonly cleanupAttested?: boolean } = {},
  ): "recovered" | "duplicate" | "stale_version" | "not_escalated" | "not_found" | "uncertainty_prerequisites" {
    const now = this.clock.now()
    let featureIdForEmit: string | null = null
    const result = this.db.transaction((): "recovered" | "duplicate" | "stale_version" | "not_escalated" | "not_found" | "uncertainty_prerequisites" => {
      const row = this.db.query("SELECT * FROM feature WHERE id = ?").get(featureId) as FeatureRow | null
      if (!row || targets.length === 0) return "not_found"
      if (this.deliveryGuard(featureId)) return "uncertainty_prerequisites"
      if (options.idempotencyKey !== undefined && this.hasRecoverKey(featureId, options.idempotencyKey)) return "duplicate"
      if (row.status !== "escalated") return "not_escalated"
      if (options.expectedVersion !== undefined && options.expectedVersion !== row.time_updated) return "stale_version"

      const fences = targets.flatMap(target => this.listRuns(featureId)
        .filter(run => run.jobId === target.jobId && run.stepId === target.stepId)
        .map(run => this.getFence(run.id)).filter((fence): fence is RunnerFenceRecord => fence !== null && fence.resolvedAt === null))
      if (fences.length > 0 && (options.acknowledgeUncertain !== true || options.expectedVersion === undefined
        || !options.idempotencyKey?.trim() || !options.notes?.trim()
        || fences.some(fence => fence.cleanupState === "unconfirmed" && options.cleanupAttested !== true))) return "uncertainty_prerequisites"
      for (const fence of fences) {
        if (fence.cleanupState === "unconfirmed") this.recordRunnerCleanup(fence.runId, "operator_attested")
        this.resolveFence(fence.runId, options.notes!)
        this.revokeCredentialsForRun(fence.runId, "recovered")
      }
      const state = toFeatureState(row)
      const jobs: Record<string, JobRuntime> = { ...state.jobs }
      const appliedTargets: { jobId: string; stepId: string }[] = []
      for (const target of targets) {
        const runtime = jobs[target.jobId]
        if (!runtime) continue
        const { [target.stepId]: _dropped, ...remainingAttempts } = runtime.attempts
        const { [target.stepId]: _droppedReruns, ...remainingReruns } = runtime.reruns
        jobs[target.jobId] = {
          ...runtime,
          status: "running",
          currentStep: target.stepId,
          attempts: remainingAttempts,
          reruns: remainingReruns,
          steps: { ...runtime.steps, [target.stepId]: { status: "running", outputs: {} } },
        }
        appliedTargets.push(target)
      }
      for (const [jobId, runtime] of Object.entries(jobs)) {
        if (runtime.status === "skipped") {
          jobs[jobId] = { ...runtime, status: "pending", currentStep: null, outputs: {}, steps: {} }
        }
      }
      for (const target of appliedTargets) {
        this.db.run("DELETE FROM feature_attention WHERE feature_id = ? AND job_id = ? AND step_id = ?", [featureId, target.jobId, target.stepId])
        this.db.run(
          "UPDATE healing_episode SET status = 'closed', closed_reason = 'recovered', time_updated = ? WHERE feature_id = ? AND job_id = ? AND step_id = ? AND status IN ('scheduled','claimed')",
          [now, featureId, target.jobId, target.stepId],
        )
      }
      const next: FeatureState = { ...state, status: "running", jobs }
      this.db.run(
        "UPDATE feature SET status = 'running', escalation = NULL, state = ?, time_updated = ? WHERE id = ?",
        [JSON.stringify(next), now, featureId],
      )
      this.db.run(
        "INSERT INTO transition_log (feature_id, event, decisions, time_created) VALUES (?, ?, ?, ?)",
        [
          featureId,
          JSON.stringify({
            kind: "human.recovered",
            ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
            ...(options.notes !== undefined && options.notes !== null ? { notes: options.notes } : {}),
          }),
          JSON.stringify(targets.map(target => ({ kind: "execute_step", jobId: target.jobId, stepId: target.stepId }))),
          now,
        ],
      )
      // Durable dispatch intent for each recovered target, in the SAME
      // commit as the DAG repair above — see `RecoveryDispatchRecord`'s
      // doc comment. A crash right after this transaction still leaves
      // this row for the reconciler to replay instead of a `running`
      // feature with no anchor at all.
      for (const target of appliedTargets) {
        this.db.run(
          "UPDATE recovery_dispatch SET notes_consumed = 1, episode_closed = 1, status = 'handled' WHERE feature_id = ? AND job_id = ? AND step_id = ?",
          [featureId, target.jobId, target.stepId],
        )
        this.db.run(
          `INSERT INTO recovery_dispatch (id, feature_id, job_id, step_id, status, time_created, time_updated, notes)
           VALUES (?, ?, ?, ?, 'unhandled', ?, ?, ?)`,
          [randomUUID(), featureId, target.jobId, target.stepId, now, now, options.notes ?? null],
        )
      }
      featureIdForEmit = featureId
      return "recovered"
    })()
    if (featureIdForEmit !== null) this.emit({ kind: "transition", featureId: featureIdForEmit })
    return result
  }

  /** Whether a recover with this idempotency key already committed for
   *  the feature — the dedup read for retried recover deliveries. */
  hasRecoverKey(featureId: string, idempotencyKey: string): boolean {
    const rows = this.db.query(
      `SELECT event FROM transition_log WHERE feature_id = ? AND event LIKE '%"human.recovered"%'`,
    ).all(featureId) as Array<{ event: string }>
    for (const row of rows) {
      try {
        const event = JSON.parse(row.event) as { kind?: string; idempotencyKey?: string }
        if (event.kind === "human.recovered" && event.idempotencyKey === idempotencyKey) return true
      } catch {
        // Malformed legacy row — never blocks a recover.
      }
    }
    return false
  }

  /** Every unhandled recovery-dispatch row for a feature — what the
   *  reconciler replays before the active-state invariant check runs. */
  getUnhandledRecoveryDispatches(featureId: string): RecoveryDispatchRecord[] {
    const rows = this.db.query(
      `SELECT * FROM recovery_dispatch WHERE feature_id = ? AND status = 'unhandled' ORDER BY time_created ASC`,
    ).all(featureId) as RecoveryDispatchRow[]
    return rows.map(toRecoveryDispatchRecord)
  }

  /** Atomic 0→1 claim, same shape as `markRunActionHandled`: false if the
   *  row was never unhandled or another caller already closed it out. */
  markRecoveryDispatchHandled(id: string): boolean {
    return this.db.run(
      "UPDATE recovery_dispatch SET status = 'handled', time_updated = ? WHERE id = ? AND status = 'unhandled'",
      [this.clock.now(), id],
    ).changes > 0
  }

  getRecoverNotesForTarget(featureId: string, jobId: string, stepId: string): string | null {
    const row = this.db.query(
      `SELECT notes FROM recovery_dispatch
       WHERE feature_id = ? AND job_id = ? AND step_id = ? AND episode_closed = 0
       ORDER BY time_created DESC, rowid DESC LIMIT 1`,
    ).get(featureId, jobId, stepId) as { notes: string | null } | null
    return row?.notes ?? null
  }

  correctionIdentity(feature: string) {
    const row = this.db.query("SELECT * FROM feature WHERE id = ?").get(feature) as FeatureRow | null
    return row && { feature, project: row.project_dir, createdAt: row.time_created, revision: row.revision, epoch: row.guard_epoch,
      recordedDigest: row.workflow_digest, state: toFeatureState(row) }
  }

  clarification(feature: string): VerifiedCorrection | null {
    const row = this.db.query("SELECT receipt FROM feature_clarification WHERE feature_id = ?").get(feature) as { receipt: string } | null
    return row ? JSON.parse(row.receipt) : null
  }

  recordPublicationEvidence(feature: string, revision: number, runId: string, verification: string, candidate: string, records: string[]) {
    return records.length > 0 && this.db.run(`INSERT INTO correction_evidence(run_id, verification_id, candidate, records)
      SELECT r.id, ?, ?, ? FROM run r JOIN feature f ON f.id=r.feature_id LEFT JOIN feature_clarification c ON c.feature_id=f.id
      LEFT JOIN delivery_admission a ON a.feature_id=f.id
      JOIN change_queue_entry q ON q.feature_id=f.id AND q.id=coalesce(a.entry_id,json_extract(c.receipt,'$.decision.request.queue'))
      WHERE f.id=? AND f.revision=? AND f.status='running' AND r.id=? AND r.status='running' AND r.step_type='action'
      AND q.status='running' AND NOT EXISTS (SELECT 1 FROM run WHERE feature_id=f.id AND status='running' AND id!=r.id)
      ON CONFLICT DO NOTHING`, [verification, candidate, JSON.stringify(records), feature, revision, runId]).changes === 1
  }

  correctionIntent(feature: string): Decision[] {
    const row = this.db.query("SELECT dispatch_intent FROM feature_clarification WHERE feature_id=?").get(feature) as { dispatch_intent: string } | null
    return row ? JSON.parse(row.dispatch_intent) : []
  }

  finishCorrectionIntent(feature: string): void {
    this.db.run("UPDATE feature_clarification SET dispatch_intent='[]' WHERE feature_id=?", [feature])
  }

  correctionReplay(feature: string, request: Pick<VerifiedCorrection, "caller" | "requestId" | "payloadDigest">): CorrectionResult | null {
    const prior = this.db.query("SELECT receipt FROM feature_clarification WHERE request_id = ?").get(request.requestId) as { receipt: string } | null
    if (!prior) return this.clarification(feature) ? { status: "already_corrected" } : null
    const receipt: VerifiedCorrection = JSON.parse(prior.receipt)
    return receipt.caller === request.caller && receipt.decision.request.feature === feature && receipt.payloadDigest === request.payloadDigest
      ? { status: "duplicate", receipt } : { status: "request_conflict" }
  }

  hasOpenExecution(feature: string): boolean {
    return !!this.db.query(`SELECT 1 WHERE
      EXISTS (SELECT 1 FROM run r WHERE r.feature_id = ?1 AND (
        r.status='running' OR (r.status='uncertain' AND NOT EXISTS (SELECT 1 FROM runner_fence f WHERE f.run_id=r.id AND
          f.resolved_at IS NOT NULL AND f.cleanup_state='confirmed_terminated' AND f.classification='no_effect')) OR
        r.time_finished IS NULL OR r.pending_question IS NOT NULL OR
        EXISTS (SELECT 1 FROM runner_binding WHERE run_id=r.id AND phase!='concluded') OR
        EXISTS (SELECT 1 FROM runner_operation o WHERE o.run_id=r.id AND o.phase NOT IN ('completed','not_sent')
          AND NOT (o.phase='unknown' AND r.status='uncertain' AND EXISTS (
            SELECT 1 FROM correction_cleanup c JOIN runner_binding b ON b.run_id=c.run_id
            WHERE c.run_id=r.id AND c.attempt=r.attempt AND c.daemon_generation=o.owner_generation
              AND c.daemon_generation=b.daemon_generation AND c.process_generation=b.process_generation))) OR
        EXISTS (SELECT 1 FROM runner_fence WHERE run_id=r.id AND (resolved_at IS NULL OR cleanup_state!='confirmed_terminated')) OR
        EXISTS (SELECT 1 FROM run_credential WHERE run_id=r.id AND revoked_at IS NULL))) OR
      EXISTS (SELECT 1 FROM answer_delivery WHERE feature_id=?1 AND status NOT IN ('delivered','cancelled')) OR
      EXISTS (SELECT 1 FROM recovery_dispatch WHERE feature_id=?1 AND (status='unhandled' OR episode_closed=0)) OR
      EXISTS (SELECT 1 FROM healing_episode WHERE feature_id=?1 AND status!='closed') OR
      EXISTS (SELECT 1 FROM retry_episode WHERE feature_id=?1 AND status='claimed') OR
      EXISTS (SELECT 1 FROM resource_wait WHERE feature_id=?1 AND status='claimed')`).get(feature)
  }

  acceptCorrection(workflow: WorkflowDef, verified: VerifiedCorrection): CorrectionResult {
    const { feature, project, queue } = verified.decision.request
    const result = this.db.transaction((): CorrectionResult => {
      const replay = this.correctionReplay(feature, verified)
      if (replay) return replay
      const current = this.correctionIdentity(feature)
      if (!current || current.revision !== verified.revision) return { status: "stale_revision" }
      const admission = this.admission(feature)
      if (current.state.admitted || admission) {
        if (!admission || !current.state.admitted || admission.dispatch !== "handled") return { status: "unsafe_state" }
        const { target, delivery, reserved } = admission.signed.record
        const allowed = new Set(delivery.request.scenarios.map(canonical))
        const open = new Set(reserved.map(canonical))
        if (queue !== target.queue || verified.workflowDigest !== target.workflowDigest || verified.policyDigest !== target.policyDigest ||
            verified.scenarioDigest !== this.deliveryGuard(feature)?.scenarioDigest || verified.decision.request.contract !== delivery.request.contract ||
            canonical(verified.publication) !== canonical(admission.publication) || !verified.decision.request.scenarios.every(s =>
              allowed.has(canonical(s)) && (verified.decision.value === null || (delivery.value === null && open.has(canonical(s)))))) {
          return { status: "unsafe_state" }
        }
      }
      if (current.project !== project || (current.recordedDigest !== null && current.recordedDigest !== verified.workflowDigest) ||
          !this.db.query(`SELECT 1 FROM change_queue_entry WHERE id=? AND feature_id=? AND project_dir=? AND status='running'`).get(queue, feature, project) ||
          this.hasOpenExecution(feature) || this.getPendingRunAction(feature) || !verified.publication.length || verified.publication.some(({ job, step }) =>
            this.db.query("SELECT 1 FROM run WHERE feature_id=? AND job_id=? AND step_id=?").get(feature, job, step))) {
        return { status: "unsafe_state" }
      }
      const plan = planCorrection(workflow, current.state, verified.roots)
      if (!plan) return { status: "unsafe_state" }
      const now = this.clock.now()
      for (const table of ["retry_episode", "resource_wait"]) {
        this.db.run(`UPDATE ${table} SET status='closed', closed_reason='clarified', version=version+1, time_updated=?
          WHERE feature_id=? AND status IN ('scheduled','waiting')`, [now, feature])
      }
      this.db.run(`INSERT INTO feature_clarification (feature_id, request_id, caller, payload_digest, policy_digest, receipt, dispatch_intent, time_created)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [feature, verified.requestId, verified.caller, verified.payloadDigest, verified.policyDigest,
        JSON.stringify(verified), JSON.stringify(plan.decisions), now])
      this.db.run("UPDATE feature SET workflow_digest=?, feedback=NULL WHERE id=?", [verified.workflowDigest, feature])
      for (const job of Object.keys(plan.patch.jobs ?? {})) {
        this.db.run("UPDATE finding SET historical=1 WHERE feature_id=? AND source_job_id=?", [feature, job])
      }
      this.applyTransitionTx(feature, { kind: "human.clarified", requestId: verified.requestId }, plan)
      return { status: "accepted", receipt: verified }
    })()
    if (result.status === "accepted") this.emit({ kind: "transition", featureId: feature })
    return result
  }

  private applyTransitionTx(featureId: string, event: TransitionEntry["event"], transition: Transition): void {
    const row = this.db.query("SELECT * FROM feature WHERE id = ?").get(featureId) as FeatureRow | null
    if (!row) throw new Error(`conductor: feature ${featureId} not found`)
    const current = toFeatureState(row)
    const patched = applyPatch(current, transition.patch)
    const next = this.withAggregateHumanAttention(featureId, patched)
    const episodes = this.db.query(
      `SELECT d.id, d.job_id, d.step_id, d.notes,
              EXISTS (SELECT 1 FROM run r WHERE r.feature_id = d.feature_id AND r.job_id = d.job_id AND r.step_id = d.step_id
                        AND r.step_type = 'agent' AND r.time_started >= d.time_created) AS delivered_to_agent
       FROM recovery_dispatch d WHERE d.feature_id = ? AND d.episode_closed = 0`,
    ).all(featureId) as Array<{ id: string; job_id: string; step_id: string; notes: string | null; delivered_to_agent: number }>
    const handoffNotes: string[] = []
    for (const episode of episodes) {
      const runtime = next.jobs[episode.job_id]
      const targetConcluded = (event.kind === "step.completed" || event.kind === "step.budget_exhausted")
        && event.jobId === episode.job_id && event.stepId === episode.step_id
        && current.jobs[episode.job_id]?.currentStep === episode.step_id
      const failureRouted = event.kind === "step.failed" && event.jobId === episode.job_id
        && event.stepId === episode.step_id && transition.patch.jobs?.[episode.job_id] !== undefined
        && transition.patch.status !== "running"
      const reset = transition.feedback !== undefined && transition.patch.jobs?.[episode.job_id] !== undefined
      if (targetConcluded || failureRouted || reset || runtime?.currentStep !== episode.step_id
        || runtime.status !== "running" || next.status === "done" || next.status === "abandoned" || next.status === "escalated") {
        this.db.run("UPDATE recovery_dispatch SET episode_closed = 1 WHERE id = ?", [episode.id])
        const targetRoutedRerun = reset && "jobId" in event && event.jobId === episode.job_id
          && "stepId" in event && event.stepId === episode.step_id
        if (targetRoutedRerun && episode.delivered_to_agent === 0 && episode.notes !== null) handoffNotes.push(episode.notes)
      }
    }
    // A recovered action/command target (e.g. a CI wait) cannot act on the
    // operator's notes; when its failure reruns earlier steps, the rerun's
    // entry steps open a fresh episode carrying them so the agent that
    // actually does the fix sees the guidance.
    if (handoffNotes.length > 0) {
      const notes = handoffNotes.join("\n\n")
      for (const decision of transition.decisions) {
        if (decision.kind !== "execute_step") continue
        this.db.run(
          "UPDATE recovery_dispatch SET episode_closed = 1 WHERE feature_id = ? AND job_id = ? AND step_id = ? AND episode_closed = 0",
          [featureId, decision.jobId, decision.stepId],
        )
        this.db.run(
          `INSERT INTO recovery_dispatch (id, feature_id, job_id, step_id, status, time_created, time_updated, notes)
           VALUES (?, ?, ?, ?, 'handled', ?, ?, ?)`,
          [randomUUID(), featureId, decision.jobId, decision.stepId, this.clock.now(), this.clock.now(), notes],
        )
      }
    }
    const now = this.clock.now()
    const escalation = transition.patch.status === "escalated"
      ? escalationReason(transition.decisions)
      : (transition.patch.status !== undefined ? null : undefined)

    const sets: string[] = ["time_updated = ?", "state = ?"]
    const params: (string | number | null)[] = [now, JSON.stringify(next)]
    if (next.status !== current.status || transition.patch.status !== undefined) {
      sets.push("status = ?")
      params.push(next.status)
    }
    if (escalation !== undefined) {
      sets.push("escalation = ?")
      params.push(escalation)
    }
    if (transition.feedback !== undefined) {
      sets.push("feedback = ?")
      params.push(JSON.stringify(transition.feedback))
    }
    // Pause-time accounting (design.md: "budget clocks store accumulated
    // paused duration"): the ONLY place a feature's status flips
    // paused↔other, so it is the single source of truth for both edges
    // of the span — entering sets `paused_at`, leaving folds the closed
    // span into the feature's CUMULATIVE `paused_ms`. Retry-episode
    // budget math reads this cumulative total directly (via
    // `getFeaturePausedMsAsOf`/`RetryEpisodeRecord.featurePausedMsAtStart`)
    // rather than folding the span into any per-episode column — a
    // per-episode fold only ever covered spans while an episode was
    // OPEN (`scheduled`/`claimed`), silently losing every pause during
    // an executing attempt (no open row to fold into). The feature's
    // own cumulative total has no such gap: every pause↔resume edge
    // updates it here, unconditionally, regardless of what episode is
    // or isn't open at the time.
    if (next.status !== current.status) {
      if (next.status === "paused" && row.paused_at === null) {
        sets.push("paused_at = ?")
        params.push(now)
      } else if (current.status === "paused" && row.paused_at !== null) {
        sets.push("paused_at = NULL", "paused_ms = ?")
        params.push(accumulatePausedMs(row.paused_ms, row.paused_at, now))
        this.db.run(
          "UPDATE run SET time_last_activity = MAX(COALESCE(time_last_activity, time_started), time_started) + MAX(0, ? - MAX(COALESCE(time_last_activity, time_started), time_started, ?)) WHERE feature_id = ? AND status = 'running'",
          [now, row.paused_at, featureId],
        )
      }
    }
    params.push(featureId)
    this.db.run(`UPDATE feature SET ${sets.join(", ")} WHERE id = ?`, params as never)
    this.notifyStatusChangeTx(featureId, current.status, next.status, escalation ?? null)
    this.db.run(
      `INSERT INTO transition_log (feature_id, event, decisions, time_created)
       VALUES (?, ?, ?, ?)`,
      [featureId, JSON.stringify(event), JSON.stringify(transition.decisions), now],
    )
  }

  private withAggregateHumanAttention(featureId: string, state: FeatureState): FeatureState {
    if (state.status === "done" || state.status === "abandoned" || state.status === "escalated" || state.status === "paused") {
      return state
    }
    const pendingQuestion = this.db.query(
      "SELECT 1 FROM run WHERE feature_id = ? AND status = 'running' AND pending_question IS NOT NULL LIMIT 1",
    ).get(featureId) !== null
    const status: FeatureStatus = hasWaitingHumanStep(state) || pendingQuestion ? "waiting_human" : "running"
    return status === state.status ? state : { ...state, status }
  }

  /** Pause-time accounting for a feature — null if the feature does not exist. */
  getPauseAccounting(featureId: string): PauseAccounting | null {
    const row = this.db.query("SELECT paused_at, paused_ms FROM feature WHERE id = ?").get(featureId) as
      | { paused_at: number | null; paused_ms: number }
      | null
    return row ? toPauseAccounting(row) : null
  }

  /**
   * The feature's cumulative pause total AS OF `nowMs`, including any
   * currently OPEN pause span (`paused_at` set, not yet folded into
   * `paused_ms`) — retry-episode budget math needs "elapsed excludes
   * ALL paused time", including a span still in progress at the moment
   * a schedule/claim decision is made, not merely spans already closed
   * by a resume. Null if the feature does not exist.
   */
  getFeaturePausedMsAsOf(featureId: string, nowMs: number): number | null {
    const row = this.db.query("SELECT paused_at, paused_ms FROM feature WHERE id = ?").get(featureId) as
      | { paused_at: number | null; paused_ms: number }
      | null
    if (!row) return null
    return row.paused_at !== null ? accumulatePausedMs(row.paused_ms, row.paused_at, nowMs) : row.paused_ms
  }

  setFeatureFields(id: string, fields: Partial<{ sessionId: string | null; pr: number | null }>): void {
    const current = this.getFeature(id)
    if (!current) return
    const next: FeatureState = {
      ...current,
      ...("sessionId" in fields ? { sessionId: fields.sessionId ?? null } : {}),
      ...("pr" in fields ? { pr: fields.pr ?? null } : {}),
    }
    const sets: string[] = ["time_updated = ?", "state = ?"]
    const params: (string | number | null)[] = [this.clock.now(), JSON.stringify(next)]
    if ("pr" in fields) {
      sets.push("pr = ?")
      params.push(next.pr)
    }
    params.push(id)
    this.db.run(`UPDATE feature SET ${sets.join(", ")} WHERE id = ?`, params as never)
    this.emit({ kind: "feature", featureId: id })
  }

  /** Merge named outputs into a step's runtime record (used for the
   *  reserved gate `prompt` output, written when a gate arms). */
  mergeStepOutputs(featureId: string, jobId: string, stepId: string, outputs: Readonly<Record<string, string>>): void {
    const current = this.getFeature(featureId)
    if (!current) return
    const job = current.jobs[jobId]
    if (!job) return
    const step = job.steps[stepId] ?? { status: "pending" as const, outputs: {} }
    const next: FeatureState = {
      ...current,
      jobs: {
        ...current.jobs,
        [jobId]: {
          ...job,
          steps: { ...job.steps, [stepId]: { ...step, outputs: { ...step.outputs, ...outputs } } },
        },
      },
    }
    this.db.run("UPDATE feature SET time_updated = ?, state = ? WHERE id = ?", [this.clock.now(), JSON.stringify(next), featureId])
    this.emit({ kind: "feature", featureId })
  }

  // ------------------------------------------------------------- interactive steps (questions)

  /**
   * Park a running agent run on a human question. Persists the question
   * text, flips the owning feature to `waiting_human` and logs a
   * transition so the timeline stays honest. Guarded by `status = 'running'`.
   * Returns false when the run already concluded — the caller must not
   * park it.
   */
  setRunQuestion(runId: string, question: string): boolean
  setRunQuestion(runId: string, question: string, worker: { authorize: () => void; invocationId: string; payloadDigest: string; disposition: string } | undefined): boolean | string
  setRunQuestion(runId: string, question: string, worker?: { authorize: () => void; invocationId: string; payloadDigest: string; disposition: string }): boolean | string {
    let featureId: string | null = null
    const ok = this.db.transaction(() => {
      worker?.authorize()
      if (worker) {
        const existing = this.db.query("SELECT payload_digest, disposition FROM worker_request_dedup WHERE run_id = ? AND invocation_id = ?").get(runId, worker.invocationId) as { payload_digest: string | null; disposition: string | null } | null
        if (existing) {
          if (existing.payload_digest !== worker.payloadDigest || existing.disposition === null) throw new WorkerInvocationConflict()
          return existing.disposition
        }
      }
      const run = this.db.query("SELECT * FROM run WHERE id = ?").get(runId) as RunRow | undefined
      if (!run || run.status !== "running") return false
      featureId = run.feature_id
      const now = this.clock.now()
      const last = worker ? this.db.query("SELECT MAX(question_generation) AS generation FROM worker_request_dedup WHERE run_id = ?").get(runId) as { generation: number | null } : { generation: null }
      const generation = run.pending_question === question && run.asked_at !== null
        ? run.asked_at : Math.max(now, (run.asked_at ?? 0) + 1, (last.generation ?? 0) + 1)
      if (worker) this.db.run(
        "INSERT INTO worker_request_dedup (run_id, invocation_id, question_generation, time_created, payload_digest, disposition) VALUES (?, ?, ?, ?, ?, ?)",
        [runId, worker.invocationId, generation, now, worker.payloadDigest, worker.disposition],
      )
      if (worker && run.pending_question === question) { featureId = null; return worker.disposition }
      this.db.run(
        "UPDATE run SET pending_question = ?, asked_at = ?, time_last_activity = ? WHERE id = ?",
        [question, generation, now, runId],
      )
      const row = this.db.query("SELECT * FROM feature WHERE id = ?").get(run.feature_id) as FeatureRow | null
      if (!row) return false
      const next = this.withAggregateHumanAttention(run.feature_id, toFeatureState(row))
      this.db.run("UPDATE feature SET time_updated = ?, state = ?, status = ? WHERE id = ?", [now, JSON.stringify(next), next.status, run.feature_id])
      this.notifyStatusChangeTx(run.feature_id, row.status, next.status)
      this.db.run(
        "INSERT INTO transition_log (feature_id, event, decisions, time_created) VALUES (?, ?, ?, ?)",
        [run.feature_id, JSON.stringify({ kind: "run.ask", runId, jobId: run.job_id, stepId: run.step_id }), "[]", now],
      )
      return true
    })()
    if (ok && featureId !== null) this.emit({ kind: "feature", featureId })
    return ok
  }

  /**
   * Clear a pending question after the human answers. The feature returns
   * to `running`; the caller is responsible for forwarding the answer into
   * the session.
   */
  clearRunQuestion(runId: string): boolean {
    let featureId: string | null = null
    const ok = this.db.transaction(() => {
      const run = this.db.query("SELECT * FROM run WHERE id = ?").get(runId) as RunRow | undefined
      if (!run || run.status !== "running" || run.pending_question === null) return false
      featureId = run.feature_id
      const now = this.clock.now()
      this.db.run("UPDATE run SET pending_question = NULL, asked_at = NULL, time_last_activity = ? WHERE id = ?", [now, runId])
      const row = this.db.query("SELECT * FROM feature WHERE id = ?").get(run.feature_id) as FeatureRow | null
      if (!row) return false
      const next = this.withAggregateHumanAttention(run.feature_id, toFeatureState(row))
      this.db.run("UPDATE feature SET time_updated = ?, state = ?, status = ? WHERE id = ?", [now, JSON.stringify(next), next.status, run.feature_id])
      this.notifyStatusChangeTx(run.feature_id, row.status, next.status)
      this.db.run(
        "INSERT INTO transition_log (feature_id, event, decisions, time_created) VALUES (?, ?, ?, ?)",
        [run.feature_id, JSON.stringify({ kind: "run.answer", runId, jobId: run.job_id, stepId: run.step_id }), "[]", now],
      )
      return true
    })()
    if (ok && featureId !== null) this.emit({ kind: "feature", featureId })
    return ok
  }

  // ------------------------------------------------------------- interactive steps (answer delivery)

  /**
   * Accepts a human answer for an asking run as a durable delivery
   * record, BEFORE any runner side effect is attempted — the acceptance
   * half of harden-interactive-answer-delivery's confirmation-of-effect
   * split. Guarded, in ONE transaction: the run is still `running`
   * (`run_not_active` otherwise), it still has a pending question
   * (`not_asking` otherwise), and no other non-terminal delivery already
   * exists for it (`already_accepted` otherwise — a second concurrent or
   * repeated answer request for the same accepted-pending question is
   * rejected, never replaces notes, never becomes a second delivery).
   * `pending_question` is deliberately left untouched: the feature stays
   * `waiting_human` (aggregate human attention still sees the
   * outstanding question) until confirmed delivery clears it.
   */
  acceptAnswer(runId: string, notes: string): AcceptAnswerResult {
    const now = this.clock.now()
    let featureId: string | null = null
    const result = this.db.transaction((): AcceptAnswerResult => {
      const run = this.db.query("SELECT * FROM run WHERE id = ?").get(runId) as RunRow | undefined
      if (!run || run.status !== "running") return { kind: "run_not_active" }
      if (run.pending_question === null) return { kind: "not_asking" }
      const existing = this.db.query(
        "SELECT 1 FROM answer_delivery WHERE run_id = ? AND status IN ('pending','claimed','submitted','unknown') LIMIT 1",
      ).get(runId)
      if (existing) return { kind: "already_accepted" }
      const id = randomUUID()
      const deliveryToken = randomUUID()
      // The finite elapsed deadline for bounded delivery retries is fixed
      // NOW, from acceptance — the class-default transient-retry budget
      // (`DEFAULT_RETRY_BUDGET`, the same conservative-finite default
      // `retry-policy.ts` applies to a step's transient weather classes)
      // bounds how long a persistently unreachable session/runner may
      // keep this delivery pending before it routes through normal run
      // failure instead of retrying forever.
      const deadlineAt = now + DEFAULT_RETRY_BUDGET.maxElapsedMs
      const row = this.db.query(
        `INSERT INTO answer_delivery (
           id, feature_id, run_id, job_id, step_id, question_generation, notes,
           target_session_id, delivery_token, status, attempt_count, next_attempt_at, deadline_at,
           version, time_created, time_updated
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, ?, 0, ?, ?)
         RETURNING *`,
      ).get(
        id, run.feature_id, runId, run.job_id, run.step_id, run.asked_at ?? 0, notes,
        run.session_id, deliveryToken, deadlineAt, now, now,
      ) as AnswerDeliveryRow
      this.db.run(
        "INSERT INTO transition_log (feature_id, event, decisions, time_created) VALUES (?, ?, ?, ?)",
        [run.feature_id, JSON.stringify({ kind: "run.answer_accepted", runId, jobId: run.job_id, stepId: run.step_id }), "[]", now],
      )
      featureId = run.feature_id
      return { kind: "accepted", delivery: toAnswerDeliveryRecord(row) }
    })()
    if (result.kind === "accepted" && featureId !== null) this.emit({ kind: "transition", featureId })
    return result
  }

  getAnswerDelivery(deliveryId: string): AnswerDeliveryRecord | null {
    const row = this.db.query("SELECT * FROM answer_delivery WHERE id = ?").get(deliveryId) as AnswerDeliveryRow | null
    return row ? toAnswerDeliveryRecord(row) : null
  }

  /** The current non-terminal (pending/claimed/submitted) delivery for a
   *  run, if any. `submitted` (D5, ACP-only) is included: it is open
   *  but non-reclaimable — an answering surface must still be able to
   *  see it as "in flight", exactly like pending/claimed. */
  getOpenAnswerDelivery(runId: string): AnswerDeliveryRecord | null {
    const row = this.db.query(
      "SELECT * FROM answer_delivery WHERE run_id = ? AND status IN ('pending','claimed','submitted')",
    ).get(runId) as AnswerDeliveryRow | null
    return row ? toAnswerDeliveryRecord(row) : null
  }

  /**
   * Every delivery due for a (re)attempt: freshly `pending` (or a
   * `pending` row scheduled by `scheduleAnswerDeliveryRetry` whose
   * `next_attempt_at` backoff has elapsed), or `claimed` with an expired
   * lease (a crashed claimant's attempt never confirmed or failed it) —
   * EXCLUDING any feature currently `paused`, mirroring the pause
   * scheduling barrier `listDueRetryEpisodes`/`listDueResourceWaits`
   * already enforce: the runner prompt side effect is never attempted
   * while paused (design.md amendment: pause blocks the immediate/
   * reconcile delivery attempt, not acceptance). A lease-expired
   * `claimed` row is always due regardless of `next_attempt_at` — that
   * column only paces a scheduled RETRY of a `pending` row, never a
   * crash-recovery reclaim.
   */
  listPendingAnswerDeliveries(nowMs: number, limit = 50): AnswerDeliveryRecord[] {
    const rows = this.db.query(
      `SELECT answer_delivery.* FROM answer_delivery
       JOIN feature ON feature.id = answer_delivery.feature_id
       WHERE (
         (answer_delivery.status = 'pending' AND (answer_delivery.next_attempt_at IS NULL OR answer_delivery.next_attempt_at <= ?))
         OR (answer_delivery.status = 'claimed' AND answer_delivery.lease_expires_at <= ?)
       )
       AND feature.status != 'paused'
       ORDER BY answer_delivery.time_created ASC LIMIT ?`,
    ).all(nowMs, nowMs, limit) as AnswerDeliveryRow[]
    return rows.map(toAnswerDeliveryRecord)
  }

  /**
   * Atomically claims one due, unpaused delivery: `pending` (whose
   * scheduled backoff, if any, has elapsed) or a lease-expired `claimed`
   * row → `claimed` with a fresh lease. Two concurrent claimants (an
   * immediate `Engine.answer` attempt racing a reconcile pass, or two
   * reconcile passes) resolve to exactly one winner — the loser sees
   * zero rows affected and gets `null`.
   */
  claimAnswerDelivery(deliveryId: string, nowMs: number, leaseMs: number): AnswerDeliveryRecord | null {
    const row = this.db.query(
      `UPDATE answer_delivery SET status = 'claimed', claimed_at = ?, lease_expires_at = ?, version = version + 1, time_updated = ?
       WHERE id = (
         SELECT answer_delivery.id FROM answer_delivery
         JOIN feature ON feature.id = answer_delivery.feature_id
         WHERE answer_delivery.id = ?
           AND (
             (answer_delivery.status = 'pending' AND (answer_delivery.next_attempt_at IS NULL OR answer_delivery.next_attempt_at <= ?))
             OR (answer_delivery.status = 'claimed' AND answer_delivery.lease_expires_at <= ?)
           )
            AND feature.status IN ('running','waiting_human')
            AND EXISTS (SELECT 1 FROM run r WHERE r.id = answer_delivery.run_id AND r.status = 'running')
            AND NOT EXISTS (SELECT 1 FROM runner_fence f WHERE f.run_id = answer_delivery.run_id)
            AND NOT EXISTS (SELECT 1 FROM runner_operation o WHERE o.run_id = answer_delivery.run_id
              AND o.kind = 'answer' AND o.logical_key = answer_delivery.delivery_token
              AND o.phase != 'not_sent')
        )
        RETURNING *`,
    ).get(nowMs, nowMs + leaseMs, nowMs, deliveryId, nowMs, nowMs) as AnswerDeliveryRow | null
    return row ? toAnswerDeliveryRecord(row) : null
  }

  /**
   * Bounded transient-failure release (review fix: replaces an unbounded
   * immediate-retry-forever release): returns a claimed delivery to
   * `pending`, but — unlike `releaseAnswerDelivery` — increments
   * `attempt_count` and sets `next_attempt_at` to the caller-computed
   * backoff schedule instead of making it immediately due again. The
   * caller (`Engine.attemptAnswerDelivery`) computes that schedule from
   * the SAME `behaviourForClass`/`computeScheduledDelayMs` core
   * primitives a step's own transient retries use — this method only
   * persists the result. Guarded by the delivery still being `claimed`;
   * a delivery concluded/superseded in the gap returns false and the
   * caller's schedule is simply discarded (nothing left to reschedule).
   */
  scheduleAnswerDeliveryRetry(deliveryId: string, nextAttemptAtMs: number): boolean {
    return this.db.run(
      `UPDATE answer_delivery
       SET status = 'pending', claimed_at = NULL, lease_expires_at = NULL,
           attempt_count = attempt_count + 1, next_attempt_at = ?, version = version + 1, time_updated = ?
       WHERE id = ? AND status = 'claimed'`,
      [nextAttemptAtMs, this.clock.now(), deliveryId],
    ).changes > 0
  }

  /** Releases a claimed delivery back to `pending` immediately (a transient
   *  prompt failure) instead of waiting out the full lease — the next
   *  claim (immediate or reconcile) can retry right away. No-op-safe: a
   *  delivery no longer `claimed` returns false. */
  releaseAnswerDelivery(deliveryId: string): boolean {
    return this.db.run(
      "UPDATE answer_delivery SET status = 'pending', claimed_at = NULL, lease_expires_at = NULL, version = version + 1, time_updated = ? WHERE id = ? AND status = 'claimed'",
      [this.clock.now(), deliveryId],
    ).changes > 0
  }

  /**
   * Confirms a claimed delivery's runner prompt succeeded: marks the
   * delivery `delivered`, clears the run's pending question, recalculates
   * aggregate human attention and records the answer transition — all in
   * ONE transaction, the effect-confirmed counterpart of `clearRunQuestion`.
   * Guarded by the delivery still being `claimed` and its run still
   * `running`: a delivery whose run concluded meanwhile returns
   * `not_claimed` instead of resurrecting stale state.
   *
   * Review fix: also guarded by the run's CURRENT open question still
   * being the exact one this delivery answers — `run.asked_at` (refreshed
   * by every `setRunQuestion` call) must still equal
   * `delivery.question_generation`, AND a question must still be pending
   * at all. Without this check, a delivery claimed for question N whose
   * confirmation lands AFTER the agent has already asked question N+1
   * (e.g. the at-least-once redelivered prompt itself prompted a NEW
   * ask before this call ran) would blindly clear `pending_question`/
   * `asked_at` and destroy the NEWER, still-unanswered question. On a
   * mismatch this atomically cancels the now-stale delivery — same
   * terminal disposition `cancelAnswerDelivery` uses, but folded into
   * this same transaction so the check-and-cancel is atomic — and
   * returns `stale_superseded` WITHOUT touching the run's newer question.
   */
  confirmAnswerDelivered(deliveryId: string): ConfirmAnswerDeliveredResult {
    let featureId: string | null = null
    const result = this.db.transaction((): ConfirmAnswerDeliveredResult => {
      const delivery = this.db.query("SELECT * FROM answer_delivery WHERE id = ? AND status IN ('claimed','submitted')").get(deliveryId) as AnswerDeliveryRow | undefined
      if (!delivery) return { kind: "not_claimed" }
      if (this.getRunnerBinding(delivery.run_id)?.transport === "acp"
        && this.findOperation(delivery.run_id, "answer", delivery.delivery_token)?.phase !== "completed") return { kind: "not_claimed" }
      const run = this.db.query("SELECT * FROM run WHERE id = ? AND status = 'running'").get(delivery.run_id) as RunRow | undefined
      if (!run) return { kind: "not_claimed" }
      const now = this.clock.now()
      if (run.pending_question === null || run.asked_at !== delivery.question_generation) {
        this.db.run(
          "UPDATE answer_delivery SET status = 'cancelled', failure_detail = ?, version = version + 1, time_updated = ? WHERE id = ?",
          [boundDiagnostic("the run's question was superseded before this delivery could be confirmed"), now, deliveryId],
        )
        return { kind: "stale_superseded" }
      }
      this.db.run("UPDATE run SET pending_question = NULL, asked_at = NULL, time_last_activity = ? WHERE id = ?", [now, run.id])
      this.db.run(
        "UPDATE answer_delivery SET status = 'delivered', version = version + 1, time_updated = ? WHERE id = ?",
        [now, deliveryId],
      )
      const row = this.db.query("SELECT * FROM feature WHERE id = ?").get(run.feature_id) as FeatureRow | null
      if (!row) return { kind: "not_claimed" }
      const next = this.withAggregateHumanAttention(run.feature_id, toFeatureState(row))
      this.db.run("UPDATE feature SET time_updated = ?, state = ?, status = ? WHERE id = ?", [now, JSON.stringify(next), next.status, run.feature_id])
      this.notifyStatusChangeTx(run.feature_id, row.status, next.status)
      this.db.run(
        "INSERT INTO transition_log (feature_id, event, decisions, time_created) VALUES (?, ?, ?, ?)",
        [run.feature_id, JSON.stringify({ kind: "run.answer", runId: run.id, jobId: run.job_id, stepId: run.step_id }), "[]", now],
      )
      featureId = run.feature_id
      return { kind: "confirmed" }
    })()
    if (result.kind === "confirmed" && featureId !== null) this.emit({ kind: "feature", featureId })
    return result
  }

  /**
   * Terminal delivery failure (confirmed missing session, terminal
   * prompt error): marks the delivery `failed` with a bounded
   * diagnostic, retaining `notes` for audit — the caller routes the run
   * through normal failure conclusion separately (retry/onFail
   * semantics apply there, not here). Guarded by the delivery still
   * being pending/claimed; a second terminal-failure call on an
   * already-terminal row is a no-op.
   */
  failAnswerDelivery(deliveryId: string, detail: string): boolean {
    return this.db.run(
      "UPDATE answer_delivery SET status = 'failed', failure_detail = ?, version = version + 1, time_updated = ? WHERE id = ? AND status IN ('pending','claimed')",
      [boundDiagnostic(detail), this.clock.now(), deliveryId],
    ).changes > 0
  }

  /**
   * Stale-target cancellation: the run concluded or its question was
   * superseded before this delivery could be attempted — retains `notes`
   * for audit, same as `failAnswerDelivery`, but under a distinct
   * disposition (this was never a delivery failure; the target simply
   * stopped accepting delivery).
   */
  cancelAnswerDelivery(deliveryId: string, reason: string): boolean {
    return this.db.run(
      "UPDATE answer_delivery SET status = 'cancelled', failure_detail = ?, version = version + 1, time_updated = ? WHERE id = ? AND status IN ('pending','claimed')",
      [boundDiagnostic(reason), this.clock.now(), deliveryId],
    ).changes > 0
  }

  listAnswerDeliveries(featureId: string): AnswerDeliveryRecord[] {
    const rows = this.db.query(
      "SELECT * FROM answer_delivery WHERE feature_id = ? ORDER BY time_created ASC",
    ).all(featureId) as AnswerDeliveryRow[]
    return rows.map(toAnswerDeliveryRecord)
  }

  /**
   * ACP D5/D7: the local write submitted successfully but is NOT yet
   * confirmed delivered — open (non-reclaimable: a lease expiry must
   * never resend it) until the matching turn response is observed.
   * Guarded to `claimed` so only the current claimant can move it here.
   */
  markAnswerDeliverySubmitted(deliveryId: string): boolean {
    return this.db.run(
      "UPDATE answer_delivery SET status = 'submitted', claimed_at = NULL, lease_expires_at = NULL, version = version + 1, time_updated = ? WHERE id = ? AND status = 'claimed'",
      [this.clock.now(), deliveryId],
    ).changes > 0
  }

  // Native sessions have no receiver-side operation key. Commit before the call to prevent lease replay.
  submitProtectedAnswer(id: string, version: number, now: number): boolean {
    return this.db.run(`UPDATE answer_delivery SET status='submitted', claimed_at=NULL, lease_expires_at=NULL,
      version=version+1, time_updated=? WHERE id=? AND version=? AND status='claimed' AND lease_expires_at>?`,
      [now, id, version, now]).changes > 0
  }

  /**
   * ACP D5/D6: the delivery's outcome cannot be established (lost turn
   * response, restart). Terminal for automatic handling — retains
   * notes/question for audit, never replayed, never fails the step by
   * itself (the caller separately fences the run via
   * `fenceRunnerExecution`, which ALSO marks any open delivery unknown —
   * this standalone method exists for a delivery-only path that has not
   * yet gone through a full run fence, e.g. a restart recovery scan).
   */
  markAnswerDeliveryUnknown(deliveryId: string, detail: string): boolean {
    return this.db.run(
      "UPDATE answer_delivery SET status = 'unknown', failure_detail = ?, version = version + 1, time_updated = ? WHERE id = ? AND status IN ('pending','claimed','submitted')",
      [boundDiagnostic(detail), this.clock.now(), deliveryId],
    ).changes > 0
  }

  insertRun(input: Parameters<Store["claimRun"]>[0]): string {
    const id = this.claimRun(input, null)
    if (!id) throw new Error("A corrected delivery requires a verified revision.")
    return id
  }

  claimRun(input: {
    featureId: string
    jobId: string
    stepId: string
    stepType: "agent" | "command" | "action"
    attempt: number
    sessionId?: string
    metadata?: RunActionMetadata
    binding?: Omit<Parameters<Store["bindRunnerTransport"]>[0], "runId">
  }, revision: number | null, epoch?: number): string | null {
    const id = randomUUID()
    const claim = this.db.transaction(() => {
      // A routine dispatch can race acceptance of a correction on another connection.
      if (revision === null) {
        const state = this.getFeature(input.featureId)
        if (state?.clarified || state?.admitted || this.legacyStartBlocked(input.featureId)) return false
      } else {
        const current = this.correctionIdentity(input.featureId)
        const job = current?.state.jobs[input.jobId]
        // With an epoch the caller checked status and clarification only; parallel steps may advance the revision.
        if (!current || !(current.state.clarified || current.state.admitted) ||
            (epoch === undefined ? current.revision !== revision : current.epoch !== epoch || current.revision < revision) ||
            !["running", "waiting_human"].includes(current.state.status) ||
            job?.status !== "running" || job.currentStep !== input.stepId || job.steps[input.stepId]?.status !== "running" ||
            this.getActiveRunForStep(input.featureId, input.jobId, input.stepId) ||
            this.hasUnresolvedRunnerFence(input.featureId, input.jobId, input.stepId)) return false
        // Hold the publication boundary from the run claim through its conclusion, including after restart.
        const receipt = this.deliveryGuard(input.featureId)
        if (!receipt) return false
        const publishes = (target: { jobId: string; stepId: string }) =>
          receipt.publication.some(b => b.job === target.jobId && b.step === target.stepId)
        const active = this.listActiveRuns(input.featureId)
        if (publishes(input)) {
          if (input.stepType !== "action" || active.length || this.hasUnresolvedRunnerFence(input.featureId)) return false
        } else if (active.some(publishes)) return false
      }
      // Snapshot the feature's CURRENT cumulative `paused_ms` at
      // dispatch time — the streak-anchor baseline a first attempt's
      // pause accounting needs (see `pausedMsAtDispatch`'s doc comment).
      // Read inside the same transaction as the insert so the snapshot
      // is exactly what was true the instant this run's row became
      // durable, never a value that could race a concurrent pause/resume.
      const feature = this.db.query("SELECT paused_ms FROM feature WHERE id = ?").get(input.featureId) as { paused_ms: number } | null
      const now = this.clock.now()
      const recoverNotes = typeof revision === "number" ? null : this.getRecoverNotesForTarget(input.featureId, input.jobId, input.stepId)
      this.db.run(
        `INSERT INTO run (id, feature_id, job_id, step_id, step_type, attempt, session_id, metadata, paused_ms_at_dispatch, time_started, time_last_activity, recover_notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.featureId,
          input.jobId,
          input.stepId,
          input.stepType,
          input.attempt,
          input.sessionId ?? null,
          input.metadata ? JSON.stringify(input.metadata) : null,
          feature?.paused_ms ?? 0,
          now,
          now,
          recoverNotes,
        ],
      )
      if (input.binding) this.bindRunnerTransport({ ...input.binding, runId: id })
      this.db.run(
        "UPDATE recovery_dispatch SET notes_consumed = 1 WHERE feature_id = ? AND job_id = ? AND step_id = ? AND episode_closed = 0",
        [input.featureId, input.jobId, input.stepId],
      )
      return true
    })
    if (!claim.immediate()) return null
    this.emit({ kind: "run", featureId: input.featureId })
    return id
  }

  finishRun(
    runId: string,
    status: "succeeded" | "failed" | "reaped",
    detail?: { outputs?: Readonly<Record<string, string>>; reason?: string; failure?: FailureEnvelope },
  ): void {
    this.db.run(
      "UPDATE run SET status = ?, outputs = ?, reason = ?, failure_class = ?, failure_source = ?, failure_retry_hint_ms = ?, time_finished = ? WHERE id = ?",
      [
        status,
        JSON.stringify(detail?.outputs ?? {}),
        detail?.reason ?? null,
        detail?.failure?.class ?? null,
        detail?.failure?.source ?? null,
        detail?.failure?.retryHintMs ?? null,
        this.clock.now(),
        runId,
      ],
    )
    const featureId = (this.db.query("SELECT feature_id FROM run WHERE id = ?").get(runId) as { feature_id: string } | null)?.feature_id
    if (featureId) this.emit({ kind: "run", featureId })
  }

  /**
   * Records a durable-pending action's next-observation policy on its run
   * row — the run stays `running`, no new row is inserted, and the
   * attempt counter is untouched. Guarded by `WHERE status = 'running'`:
   * if the run concluded meanwhile (e.g. TTL-reaped by a concurrent
   * reconcile pass), this returns false and the caller drops the
   * observation instead of resurrecting a finished run.
   */
  recordPendingObservation(runId: string, state: Readonly<Record<string, unknown>> | null, nextObservation: number): boolean {
    return this.db.run(
      "UPDATE run SET pending_state = ?, next_observation = ?, time_last_activity = ? WHERE id = ? AND status = 'running'",
      [state ? JSON.stringify(state) : null, nextObservation, this.clock.now(), runId],
    ).changes > 0
  }

  /**
   * Claims a run's session id — only while the run is still 'running'. A
   * run can be reaped (TTL, missing session) by the reconciler WHILE a
   * dispatch call is still awaiting session creation for it; when that
   * stale call finally resolves, this guard makes the claim a no-op (0
   * rows affected → false) instead of writing a session id onto an
   * already-concluded run row. Callers MUST check the return value and
   * skip prompting when it is false.
   */
  setRunSession(runId: string, sessionId: string): boolean {
    return this.db.run("UPDATE run SET session_id = ? WHERE id = ? AND status = 'running'", [sessionId, runId]).changes > 0
  }

  /**
   * Atomically concludes a run and applies the feature transition it
   * triggers: closes the crash window between "run finished" and
   * "feature advanced" by making both writes one transaction. The
   * `WHERE status = 'running'` guard is also the single point where a
   * duplicate report (e.g. an agent retries `report()` after a timeout)
   * is caught — the second call sees zero rows affected and returns
   * false without touching the feature or its transition log.
   *
   * Also persists `options.persistDecisions ?? transition.decisions` as
   * `completion_decisions` with `action_handled = 0` — a durable outbox
   * row. If the process crashes between this commit and the engine
   * acting on those decisions, a restarted reconciler can find and
   * finish them instead of leaving the feature stuck on its old current
   * step forever.
   *
   * Three optional pieces of follow-up work happen in the SAME
   * transaction, so a durable failed-run retry never has a crash window
   * between "run concluded" and "its retry disposition recorded" (the
   * atomicity this method exists for):
   *  - `options.followUp` applies a SECOND transition right after the
   *    main one (e.g. a `step.failed` immediately followed by the
   *    `step.budget_exhausted` route it degrades to) — both land in the
   *    transition log from this one commit.
   *  - `options.retrySchedule` calls `scheduleRetry` inside the SAME
   *    transaction the run conclusion and transition(s) commit in
   *    (durable-retries spec: "persist attempt count, budget start, last
   *    failure class/time, computed delay and `next_attempt_at` in the
   *    SAME transaction as the failed attempt's terminal state"). Its
   *    result (`null` when a racing episode already owns the target) is
   *    returned so the caller can decide whether to fall back to
   *    dispatching the kept decisions — callers of THIS retry path
   *    intentionally do not: the owning episode already fires on its own
   *    schedule, so no immediate dispatch is needed.
   */
  concludeRun(
    runId: string,
    status: "succeeded" | "failed" | "reaped",
    detail: { outputs?: Readonly<Record<string, string>>; reason?: string; failure?: FailureEnvelope } | undefined,
    event: PipelineEvent,
    transition: Transition,
    options?: {
      /** Synchronous scoped authorization, inside the conclusion transaction. */
      readonly authorize?: () => void
      readonly publication?: { featureId: string; revision: number }
      readonly review?: AcceptedReview
      readonly persistDecisions?: readonly Decision[]
      readonly retrySchedule?: {
        readonly jobId: string
        readonly stepId: string
        readonly attempts: number
        readonly startedAt: number
        readonly pausedMs?: number
        readonly featurePausedMsAtStart?: number
        readonly nextAttemptAt: number
        readonly delayMs: number
        readonly scheduleSource: "backoff" | "retry_hint"
        readonly maxAttempts: number
        readonly maxElapsedMs: number
        readonly failure: FailureEnvelope
      }
      readonly followUp?: { readonly event: PipelineEvent; readonly transition: Transition }
    },
  ): { readonly claimed: boolean; readonly episode: RetryEpisodeRecord | null } {
    let featureId: string | null = null
    let episode: RetryEpisodeRecord | null = null
    const claimed = this.db.transaction(() => {
      options?.authorize?.()
      if (options?.publication) {
        const { featureId, revision } = options.publication
        const current = this.correctionIdentity(featureId)
        const run = this.getRunById(runId)
        if (current?.revision !== revision || current.state.status !== "running" || run?.featureId !== featureId ||
            current.state.jobs[run.jobId]?.currentStep !== run.stepId) return false
      }
      const result = this.db.run(
        `UPDATE run SET status = ?, outputs = ?, reason = ?, failure_class = ?, failure_source = ?, failure_retry_hint_ms = ?,
                        completion_event = ?, completion_decisions = ?, action_handled = 0, time_finished = ?
         WHERE id = ? AND status = 'running'`,
        [
          status,
          JSON.stringify(detail?.outputs ?? {}),
          detail?.reason ?? null,
          detail?.failure?.class ?? null,
          detail?.failure?.source ?? null,
          detail?.failure?.retryHintMs ?? null,
          JSON.stringify(event),
          JSON.stringify(options?.persistDecisions ?? transition.decisions),
          this.clock.now(),
          runId,
        ],
      )
      if (result.changes === 0) return false
      this.revokeCredentialsForRun(runId, "run_concluded")
      this.db.run("UPDATE runner_binding SET phase = 'concluded', time_updated = ? WHERE run_id = ?", [this.clock.now(), runId])
      this.db.run("UPDATE answer_delivery SET status = 'cancelled', time_updated = ? WHERE run_id = ? AND status IN ('pending','claimed','submitted')", [this.clock.now(), runId])
      const run = this.db.query("SELECT feature_id, job_id, step_id FROM run WHERE id = ?").get(runId) as { feature_id: string; job_id: string; step_id: string } | null
      if (!run) return false
      if (options?.publication && status === "succeeded" && this.deliveryGuard(run.feature_id)?.publication.some(
        boundary => boundary.job === run.job_id && boundary.step === run.step_id && boundary.operation === "create")) {
        const number = detail?.outputs?.number
        const pr = Number(number)
        const state = this.getFeature(run.feature_id)
        if (!Number.isSafeInteger(pr) || pr < 1 || String(pr) !== number || state?.pr !== null ||
            !this.db.query(`UPDATE feature SET pr=?, state=? WHERE id=? AND pr IS NULL RETURNING id`)
              .get(pr, JSON.stringify({ ...state, pr }), run.feature_id)) {
          throw new Error("Cannot bind the confirmed pull request to this delivery.")
        }
      }
      if (status === "succeeded") this.clearAttentionTx(run.feature_id, run.job_id, run.step_id, true)
      if (options?.review) {
        const review = options.review
        for (const finding of review.findings) {
          this.db.run(
            `INSERT INTO finding (id, feature_id, seq, step_id, path, line, severity, tags, body, status, resolution,
              blocking, acceptance_tests, source_job_id, source_run_id, reviewed_head, time_created, time_updated)
             VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET path=excluded.path, line=excluded.line, severity=excluded.severity,
               body=excluded.body, status=excluded.status, resolution=excluded.resolution, blocking=excluded.blocking,
               acceptance_tests=excluded.acceptance_tests, source_run_id=excluded.source_run_id,
               reviewed_head=excluded.reviewed_head, synced=0, time_updated=excluded.time_updated`,
            [`${run.feature_id}:${finding.id}`, run.feature_id, Number(finding.id.slice(1)), review.stepId,
              finding.path, finding.line, finding.severity, finding.body, finding.status, finding.resolution ?? null,
              finding.blocking ? 1 : 0, JSON.stringify(finding.acceptanceTests), review.jobId, runId, review.head, this.clock.now(), this.clock.now()],
          )
        }
      }
      this.applyTransitionTx(run.feature_id, event, transition)
      if (options?.followUp) this.applyTransitionTx(run.feature_id, options.followUp.event, options.followUp.transition)
      if (options?.retrySchedule) {
        const schedule = options.retrySchedule
        episode = this.scheduleRetry({
          featureId: run.feature_id, jobId: schedule.jobId, stepId: schedule.stepId,
          attempts: schedule.attempts, startedAt: schedule.startedAt, pausedMs: schedule.pausedMs,
          featurePausedMsAtStart: schedule.featurePausedMsAtStart,
          nextAttemptAt: schedule.nextAttemptAt, delayMs: schedule.delayMs, scheduleSource: schedule.scheduleSource,
          maxAttempts: schedule.maxAttempts, maxElapsedMs: schedule.maxElapsedMs, failure: schedule.failure,
        })
        // Half the retry budget spent without a success: still retrying,
        // but a human should know (self-healing D4).
        const elapsed = schedule.nextAttemptAt - schedule.startedAt
        if (episode && (schedule.attempts * 2 >= schedule.maxAttempts || elapsed * 2 >= schedule.maxElapsedMs)) {
          this.upsertAttentionTx({
            featureId: run.feature_id, jobId: schedule.jobId, stepId: schedule.stepId, source: "retry",
            consecutiveFailures: schedule.attempts, lastDiagnostic: schedule.failure.diagnostic, nextAttemptAt: schedule.nextAttemptAt,
          })
        }
      }
      featureId = run.feature_id
      return true
    })()
    if (claimed && featureId !== null) {
      this.emit({ kind: "transition", featureId })
      if (options?.review) this.emit({ kind: "finding", featureId })
    }
    return { claimed, episode }
  }

  /**
   * The latest concluded-but-unacted-on decisions for a feature — the
   * durable pending-action outbox `concludeRun` writes. Null once
   * `markRunActionHandled` closes it out (the normal, no-crash path) or
   * when nothing has ever concluded via `concludeRun` for this feature.
   */
  getPendingRunAction(featureId: string): { runId: string; decisions: readonly Decision[] } | null {
    const row = this.db.query(
      `SELECT id, completion_decisions FROM run
       WHERE feature_id = ? AND action_handled = 0 AND completion_decisions IS NOT NULL
       ORDER BY time_finished DESC LIMIT 1`,
    ).get(featureId) as { id: string; completion_decisions: string } | null
    if (!row) return null
    return { runId: row.id, decisions: JSON.parse(row.completion_decisions) as Decision[] }
  }

  /** Atomic 0→1 claim: false if the run was never pending or is already handled. */
  markRunActionHandled(runId: string): boolean {
    return this.db.run("UPDATE run SET action_handled = 1 WHERE id = ? AND action_handled = 0", [runId]).changes > 0
  }

  getActiveRun(featureId: string): RunSummary | null {
    const row = this.db.query(
      `SELECT * FROM run WHERE feature_id = ? AND status = 'running' ORDER BY time_started DESC LIMIT 1`,
    ).get(featureId) as RunRow | null
    return row ? toRunSummary(row) : null
  }

  /** Every currently in-flight run for a feature — a DAG feature can have several at once (fan-out). */
  listActiveRuns(featureId: string): RunSummary[] {
    const rows = this.db.query(
      `SELECT * FROM run WHERE feature_id = ? AND status = 'running' ORDER BY time_started ASC`,
    ).all(featureId) as RunRow[]
    return rows.map(toRunSummary)
  }

  /** The in-flight run (if any) for one exact job+step — used to detect a dispatch that never happened. */
  getActiveRunForStep(featureId: string, jobId: string, stepId: string): RunSummary | null {
    const row = this.db.query(
      `SELECT * FROM run WHERE feature_id = ? AND job_id = ? AND step_id = ? AND status = 'running'
       ORDER BY time_started DESC LIMIT 1`,
    ).get(featureId, jobId, stepId) as RunRow | null
    return row ? toRunSummary(row) : null
  }

  listRuns(featureId: string, limit = 100): RunSummary[] {
    const rows = this.db.query(
      `SELECT * FROM run WHERE feature_id = ? ORDER BY time_started DESC LIMIT ?`,
    ).all(featureId, limit) as RunRow[]
    return rows.map(toRunSummary)
  }

  incrementNudges(runId: string): number {
    this.db.run("UPDATE run SET nudges = nudges + 1, time_last_activity = ? WHERE id = ?", [this.clock.now(), runId])
    const row = this.db.query("SELECT nudges FROM run WHERE id = ?").get(runId) as { nudges: number } | null
    return row?.nudges ?? 0
  }

  /**
   * Marks a run as alive NOW — the reaper's activity clock. Called from
   * every write path that proves the run's session is doing something
   * (log ingestion, question flow, nudge sends). O(1) by PK; guarded to
   * running runs so late signals cannot resurrect a concluded row's
   * timestamp.
   */
  touchRunActivity(runId: string, time: number = this.clock.now()): void {
    this.db.run("UPDATE run SET time_last_activity = ? WHERE id = ? AND status = 'running'", [time, runId])
  }

  /**
   * Newest run id per (jobId, stepId) across a feature's WHOLE run
   * history — one grouped query, immune to any list limit. Backs the
   * detail projection's truncated-output pointer.
   */
  newestRunIdsByStep(featureId: string): ReadonlyMap<string, string> {
    // SQLite's bare-column-with-MAX() semantics: `id` comes from the row
    // holding the per-group MAX(time_started).
    const rows = this.db.query(
      `SELECT job_id, step_id, id, MAX(time_started) FROM run
       WHERE feature_id = ?
       GROUP BY job_id, step_id`,
    ).all(featureId) as Array<{ job_id: string; step_id: string; id: string }>
    const ids = new Map<string, string>()
    for (const row of rows) ids.set(`${row.job_id}\u0000${row.step_id}`, row.id)
    return ids
  }

  getRunById(runId: string): RunSummary | null {
    const row = this.db.query("SELECT * FROM run WHERE id = ?").get(runId) as RunRow | null
    return row ? toRunSummary(row) : null
  }

  // ------------------------------------------------------------- retry episodes

  scheduleRetry(input: {
    featureId: string
    jobId: string
    stepId: string
    attempts: number
    startedAt: number
    pausedMs?: number
    /** Streak-pause baseline (see `RetryEpisodeRecord.featurePausedMsAtStart`'s
     *  doc comment) — the caller (`planFailureDisposition`) computes this
     *  the SAME way it computes `startedAt`: inherited unchanged from the
     *  previous episode when chained, or the anchor run's own
     *  `pausedMsAtDispatch` for a genuinely first episode. Defaults to 0
     *  only for callers (tests) that don't care about pause accounting. */
    featurePausedMsAtStart?: number
    nextAttemptAt: number
    delayMs: number
    scheduleSource: "backoff" | "retry_hint"
    maxAttempts: number
    maxElapsedMs: number
    failure: FailureEnvelope
  }): RetryEpisodeRecord | null {
    const id = randomUUID()
    const now = this.clock.now()
    // The partial unique index on (feature_id, job_id, step_id) WHERE
    // status IN ('scheduled','claimed') enforces "one active attempt per
    // target" (design.md risk: "database uniqueness invariant for one
    // active attempt per target") — a caller racing another scheduler for
    // the same job+step loses this insert and gets null back instead of
    // a duplicate open episode.
    const row = this.db.query(
      `INSERT INTO retry_episode (
         id, feature_id, job_id, step_id, status, attempts, started_at, paused_ms, feature_paused_ms_at_start,
         next_attempt_at, delay_ms, schedule_source, max_attempts, max_elapsed_ms,
         last_failure_class, last_failure_source, last_failure_diagnostic, last_failure_retry_hint_ms, last_failure_at,
         version, time_created, time_updated
       ) VALUES (?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
       ON CONFLICT (feature_id, job_id, step_id) WHERE status IN ('scheduled','claimed') DO NOTHING
       RETURNING *`,
    ).get(
      id, input.featureId, input.jobId, input.stepId,
      input.attempts, input.startedAt, input.pausedMs ?? 0, input.featurePausedMsAtStart ?? 0,
      input.nextAttemptAt, input.delayMs, input.scheduleSource, input.maxAttempts, input.maxElapsedMs,
      input.failure.class, input.failure.source, input.failure.diagnostic, input.failure.retryHintMs ?? null, now,
      now, now,
    ) as RetryEpisodeRow | null
    return row ? toRetryEpisodeRecord(row) : null
  }

  getOpenRetryEpisode(featureId: string, jobId: string, stepId: string): RetryEpisodeRecord | null {
    const row = this.db.query(
      `SELECT * FROM retry_episode WHERE feature_id = ? AND job_id = ? AND step_id = ? AND status IN ('scheduled','claimed')`,
    ).get(featureId, jobId, stepId) as RetryEpisodeRow | null
    return row ? toRetryEpisodeRecord(row) : null
  }

  getRetryEpisode(episodeId: string): RetryEpisodeRecord | null {
    const row = this.db.query("SELECT * FROM retry_episode WHERE id = ?").get(episodeId) as RetryEpisodeRow | null
    return row ? toRetryEpisodeRecord(row) : null
  }

  /**
   * Every `scheduled` episode whose `next_attempt_at` is due, EXCLUDING
   * any feature currently `paused` — the pause scheduling barrier
   * (durable-retries spec: "no attempt starts" during a pause) enforced
   * at the read that feeds claiming, not merely at claim time, so a
   * reconcile pass never even considers a paused feature's due work.
   */
  listDueRetryEpisodes(nowMs: number, limit = 50, featureId?: string): RetryEpisodeRecord[] {
    const rows = this.db.query(
      `SELECT retry_episode.* FROM retry_episode
       JOIN feature ON feature.id = retry_episode.feature_id
       WHERE retry_episode.status = 'scheduled' AND retry_episode.next_attempt_at <= ?
         AND (? IS NULL OR retry_episode.feature_id = ?)
         AND feature.status != 'paused'
       ORDER BY retry_episode.next_attempt_at ASC LIMIT ?`,
    ).all(nowMs, featureId ?? null, featureId ?? null, limit) as RetryEpisodeRow[]
    return rows.map(toRetryEpisodeRecord)
  }

  /**
   * Atomically claims one due, unpaused episode by id: `scheduled` →
   * `claimed`, guarded by the exact due time so a stale claim (the
   * caller read it as due, then a racing claim already moved it) is
   * rejected instead of double-dispatching. Two reconcile passes racing
   * the same episode: one claims it, the other sees zero rows affected
   * (durable-retries spec, "Two reconcile passes see due work").
   */
  claimRetryEpisode(episodeId: string, nowMs: number): RetryEpisodeRecord | null {
    const row = this.db.query(
      `UPDATE retry_episode SET status = 'claimed', version = version + 1, time_updated = ?
       WHERE id = (
         SELECT retry_episode.id FROM retry_episode
         JOIN feature ON feature.id = retry_episode.feature_id
         WHERE retry_episode.id = ? AND retry_episode.status = 'scheduled'
           AND retry_episode.next_attempt_at <= ? AND feature.status != 'paused'
       )
       RETURNING *`,
    ).get(nowMs, episodeId, nowMs) as RetryEpisodeRow | null
    return row ? toRetryEpisodeRecord(row) : null
  }

  /** Closes an open (scheduled or claimed) episode — e.g. once its
   *  attempt has been dispatched, or on escalation. Idempotent-safe:
   *  a second close on an already-closed episode is a no-op. */
  closeRetryEpisode(episodeId: string, reason: string): boolean {
    return this.db.run(
      `UPDATE retry_episode SET status = 'closed', closed_reason = ?, time_updated = ?
       WHERE id = ? AND status IN ('scheduled','claimed')`,
      [reason, this.clock.now(), episodeId],
    ).changes > 0
  }

  /**
   * Operator recovery (retry-budget spec: "recover SHALL … create a new
   * audited episode … old failure history remains in the timeline"):
   * closes the target episode (if still open) and inserts a fresh one
   * chained to it via `recovered_from`, in one transaction. Version-
   * guarded: `expectedVersion` must match the episode's current version
   * or the whole recovery is rejected (stale-target CAS), matching
   * `decideRecover`'s optimistic-concurrency contract in
   * `packages/core/src/lifecycle.ts`.
   */
  recoverRetryEpisode(
    episodeId: string,
    expectedVersion: number,
    input: { startedAt: number; maxAttempts: number; maxElapsedMs: number },
  ): RetryEpisodeRecord | null {
    return this.db.transaction(() => {
      const prior = this.db.query("SELECT * FROM retry_episode WHERE id = ? AND version = ?").get(episodeId, expectedVersion) as RetryEpisodeRow | null
      if (!prior) return null
      const now = this.clock.now()
      if (prior.status !== "closed") {
        this.db.run(
          "UPDATE retry_episode SET status = 'closed', closed_reason = 'recovered', version = version + 1, time_updated = ? WHERE id = ?",
          [now, episodeId],
        )
      }
      const id = randomUUID()
      // A fresh streak (attempts: 0, started_at: input.startedAt — "now",
      // not inherited) gets a fresh pause baseline too: the feature's
      // cumulative paused_ms AT THIS RECOVERY INSTANT, read in the same
      // transaction, mirrors `started_at` resetting to "now" instead of
      // inheriting the recovered episode's stale anchor.
      const feature = this.db.query("SELECT paused_ms FROM feature WHERE id = ?").get(prior.feature_id) as { paused_ms: number } | null
      const row = this.db.query(
        `INSERT INTO retry_episode (
           id, feature_id, job_id, step_id, status, attempts, started_at, paused_ms, feature_paused_ms_at_start,
           max_attempts, max_elapsed_ms, recovered_from, version, time_created, time_updated
         ) VALUES (?, ?, ?, ?, 'scheduled', 0, ?, 0, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT (feature_id, job_id, step_id) WHERE status IN ('scheduled','claimed') DO NOTHING
         RETURNING *`,
      ).get(
        id, prior.feature_id, prior.job_id, prior.step_id, input.startedAt, feature?.paused_ms ?? 0,
        input.maxAttempts, input.maxElapsedMs, episodeId, now, now,
      ) as RetryEpisodeRow | null
      return row ? toRetryEpisodeRecord(row) : null
    })()
  }

  listRetryEpisodes(featureId: string): RetryEpisodeRecord[] {
    const rows = this.db.query(
      "SELECT * FROM retry_episode WHERE feature_id = ? ORDER BY time_created ASC",
    ).all(featureId) as RetryEpisodeRow[]
    return rows.map(toRetryEpisodeRecord)
  }

  // ------------------------------------------------------------- resource waits

  concludeRunForResourceWait(runId: string, input: Parameters<Store["upsertResourceWait"]>[0]): boolean {
    return this.db.transaction(() => {
      const changed = this.db.run(
        `UPDATE run SET status = 'failed', reason = ?, failure_class = 'transient_transport',
         failure_source = 'runner', time_finished = ?, action_handled = 1
         WHERE id = ? AND status = 'running'`,
        [input.diagnostic ?? null, input.observedAt, runId],
      ).changes
      if (changed === 0) return false
      this.db.run(
        `UPDATE resource_wait SET status = 'waiting' WHERE feature_id = ? AND job_id = ? AND step_id = ? AND status = 'claimed'`,
        [input.featureId, input.jobId, input.stepId],
      )
      this.upsertResourceWait(input)
      return true
    })()
  }

  upsertResourceWait(input: {
    featureId: string
    jobId: string
    stepId: string
    reason: ResourceReason
    observedAt: number
    nextObservationAt: number
    deadlineAt: number
    diagnostic?: string
  }): ResourceWaitRecord {
    const id = randomUUID()
    const now = this.clock.now()
    const row = this.db.query(
      `INSERT INTO resource_wait (
         id, feature_id, job_id, step_id, status, reason,
         first_observed_at, latest_observed_at, observation_count, next_observation_at, deadline_at,
         diagnostic, version, time_created, time_updated
       ) VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?, 1, ?, ?, ?, 0, ?, ?)
       ON CONFLICT (feature_id, job_id, step_id) WHERE status IN ('waiting','claimed')
       DO UPDATE SET
         latest_observed_at = excluded.latest_observed_at,
         observation_count = resource_wait.observation_count + 1,
         next_observation_at = excluded.next_observation_at,
         diagnostic = excluded.diagnostic,
         version = resource_wait.version + 1,
         time_updated = excluded.time_updated
       WHERE resource_wait.status = 'waiting'
       RETURNING *`,
    ).get(
      id, input.featureId, input.jobId, input.stepId, input.reason,
      input.observedAt, input.observedAt, input.nextObservationAt, input.deadlineAt,
      input.diagnostic ?? null, now, now,
    ) as ResourceWaitRow | null
    // SQLite returns no row from an upsert whose DO UPDATE ... WHERE guard
    // blocked the write (conflict hit, but the existing row is already
    // 'claimed') — the insert never landed either, since the conflict
    // target itself prevented it. Read back the current (claimed) row so
    // the caller always gets the live state rather than null on a target
    // that unambiguously exists.
    if (row) return toResourceWaitRecord(row)
    return this.getOpenResourceWait(input.featureId, input.jobId, input.stepId)!
  }

  getOpenResourceWait(featureId: string, jobId: string, stepId: string): ResourceWaitRecord | null {
    const row = this.db.query(
      `SELECT * FROM resource_wait WHERE feature_id = ? AND job_id = ? AND step_id = ? AND status IN ('waiting','claimed')`,
    ).get(featureId, jobId, stepId) as ResourceWaitRow | null
    return row ? toResourceWaitRecord(row) : null
  }

  releaseResourceWaitWithoutRun(waitId: string): void {
    this.db.run(
      `UPDATE resource_wait SET status = 'waiting' WHERE id = ? AND status = 'claimed'
       AND NOT EXISTS (SELECT 1 FROM run WHERE run.feature_id = resource_wait.feature_id
         AND run.job_id = resource_wait.job_id AND run.step_id = resource_wait.step_id AND run.status = 'running')`,
      [waitId],
    )
  }

  getResourceWait(waitId: string): ResourceWaitRecord | null {
    const row = this.db.query("SELECT * FROM resource_wait WHERE id = ?").get(waitId) as ResourceWaitRow | null
    return row ? toResourceWaitRecord(row) : null
  }

  /** Every `waiting` row due for re-observation, excluding paused features
   *  — same pause barrier as `listDueRetryEpisodes` (observation must not
   *  advance while paused either, per the durable-retries scheduling
   *  barrier). */
  listDueResourceWaits(nowMs: number, limit = 50): ResourceWaitRecord[] {
    const rows = this.db.query(
      `SELECT resource_wait.* FROM resource_wait
       JOIN feature ON feature.id = resource_wait.feature_id
       WHERE resource_wait.status = 'waiting' AND resource_wait.next_observation_at <= ?
         AND feature.status != 'paused'
       ORDER BY resource_wait.next_observation_at ASC LIMIT ?`,
    ).all(nowMs, limit) as ResourceWaitRow[]
    return rows.map(toResourceWaitRecord)
  }

  /** Atomic due claim, same shape/guarantees as `claimRetryEpisode`. */
  claimResourceWait(waitId: string, nowMs: number): ResourceWaitRecord | null {
    const row = this.db.query(
      `UPDATE resource_wait SET status = 'claimed', version = version + 1, time_updated = ?
       WHERE id = (
         SELECT resource_wait.id FROM resource_wait
         JOIN feature ON feature.id = resource_wait.feature_id
         WHERE resource_wait.id = ? AND resource_wait.status = 'waiting'
           AND resource_wait.next_observation_at <= ? AND feature.status != 'paused'
       )
       RETURNING *`,
    ).get(nowMs, waitId, nowMs) as ResourceWaitRow | null
    return row ? toResourceWaitRecord(row) : null
  }

  /** Closes an open (waiting or claimed) resource wait — the resource became
   *  available and a run was dispatched, or the wait deadline escalated. */
  closeResourceWait(waitId: string, reason: string): boolean {
    return this.db.run(
      `UPDATE resource_wait SET status = 'closed', closed_reason = ?, time_updated = ?
       WHERE id = ? AND status IN ('waiting','claimed')`,
      [reason, this.clock.now(), waitId],
    ).changes > 0
  }

  listResourceWaits(featureId: string): ResourceWaitRecord[] {
    const rows = this.db.query(
      "SELECT * FROM resource_wait WHERE feature_id = ? ORDER BY time_created ASC",
    ).all(featureId) as ResourceWaitRow[]
    return rows.map(toResourceWaitRecord)
  }

  // ------------------------------------------------------------- run logs

  /**
   * Appends a batch of log lines to a run's log in ONE transaction:
   * per-run monotonic seq assignment, the inserts, and the per-run size
   * cap (drop-oldest — the tail always survives) all commit together.
   * Returns the appended seq range. The post-commit `run_log`
   * notification is throttled at the source: successive appends to the
   * same run within one window coalesce into at most one emission, so a
   * chatty producer can never flood SSE subscribers. The append itself
   * is never delayed — only the notification is coalesced.
   *
   * `requireRunning` makes the running-state check part of the SAME
   * transaction as the insert — the atomic authority the HTTP write
   * route relies on (its pre-await status snapshot can go stale while
   * the request body is still being read; a concurrent conclusion must
   * not slip an append through the gap). Returns null without writing
   * when the run is no longer `running`. Daemon-internal producers
   * (process/action capture) stay lenient: their run may legitimately be
   * concluded by a concurrent reaper while output is still settling, and
   * a best-effort narrative keeps that tail rather than dropping it.
   */
  appendRunLog(
    runId: string,
    entries: readonly RunLogEntryInput[],
    options?: { requireRunning?: boolean },
  ): { firstSeq: number; lastSeq: number } | null {
    if (entries.length === 0) return null
    const now = this.clock.now()
    let firstSeq = 0
    const appended = this.db.transaction(() => {
      if (options?.requireRunning) {
        const run = this.db.query("SELECT status FROM run WHERE id = ?").get(runId) as { status: string } | null
        if (run?.status !== "running") return false
      }
      const row = this.db.query("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM run_log WHERE run_id = ?").get(runId) as { maxSeq: number }
      firstSeq = row.maxSeq + 1
      for (const [offset, entry] of entries.entries()) {
        this.db.run(
          "INSERT INTO run_log (run_id, seq, time, source, chunk) VALUES (?, ?, ?, ?, ?)",
          [runId, firstSeq + offset, now, entry.source, entry.text],
        )
      }
      this.enforceRunLogCap(runId)
      this.db.run("UPDATE run SET time_last_activity = ? WHERE id = ? AND status = 'running'", [now, runId])
      return true
    })()
    if (!appended) return null
    this.emitRunLogChange(runId)
    return { firstSeq, lastSeq: firstSeq + entries.length - 1 }
  }

  private enforceRunLogCap(runId: string): void {
    const total = (this.db.query("SELECT COALESCE(SUM(LENGTH(chunk)), 0) AS bytes FROM run_log WHERE run_id = ?").get(runId) as { bytes: number }).bytes
    if (total <= RUN_LOG_CAP_BYTES) return
    let excess = total - RUN_LOG_CAP_BYTES
    const rows = this.db.query("SELECT seq, LENGTH(chunk) AS bytes FROM run_log WHERE run_id = ? ORDER BY seq ASC").all(runId) as Array<{ seq: number; bytes: number }>
    let dropUpTo = 0
    // Never drop the newest line: even when a single oversized chunk
    // exceeds the whole cap, "the tail survives" stays literally true —
    // an append can never erase itself.
    for (const row of rows.slice(0, -1)) {
      if (excess <= 0) break
      dropUpTo = row.seq
      excess -= row.bytes
    }
    if (dropUpTo > 0) this.db.run("DELETE FROM run_log WHERE run_id = ? AND seq <= ?", [runId, dropUpTo])
  }

  private emitRunLogChange(runId: string): void {
    const featureId = (this.db.query("SELECT feature_id FROM run WHERE id = ?").get(runId) as { feature_id: string } | null)?.feature_id
    if (featureId === undefined) return
    const now = this.clock.now()
    const last = this.runLogEmits.get(runId)
    if (last !== undefined && now - last < RUN_LOG_EMIT_WINDOW_MS) return
    this.runLogEmits.set(runId, now)
    // Opportunistic cleanup: stale entries from runs that stopped logging.
    if (this.runLogEmits.size > 1024) {
      for (const [id, at] of this.runLogEmits) {
        if (now - at >= RUN_LOG_EMIT_WINDOW_MS) this.runLogEmits.delete(id)
      }
    }
    this.emit({ kind: "run_log", featureId })
  }

  /** Cursor-incremental read: lines with seq > afterSeq, capped at limit. */
  getRunLog(runId: string, options?: { afterSeq?: number; limit?: number }): RunLogPage {
    const afterSeq = options?.afterSeq ?? 0
    const limit = options?.limit ?? 500
    const rows = this.db.query(
      "SELECT seq, time, source, chunk FROM run_log WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
    ).all(runId, afterSeq, limit + 1) as Array<{ seq: number; time: number; source: RunLogSource; chunk: string }>
    const truncated = rows.length > limit
    const page = truncated ? rows.slice(0, limit) : rows
    const lines = page.map(row => ({ seq: row.seq, time: row.time, source: row.source, text: row.chunk }))
    const nextSeq = lines.length > 0 ? lines[lines.length - 1]!.seq : afterSeq
    return { lines, nextSeq, truncated }
  }

  // ------------------------------------------------------------ findings

  listFindings(featureId: string): FindingView[] {
    const rows = this.db.query("SELECT * FROM finding WHERE feature_id = ? ORDER BY seq").all(featureId) as Array<{
      historical: number
      id: string
      step_id: string
      path: string
      line: number
      severity: string
      tags: string
      body: string
      status: "new" | "fixed" | "dismissed" | "reopened"
      resolution: string | null
      thread_id: string | null
      synced: number
      blocking: number | null
      acceptance_tests: string
      source_job_id: string | null
      source_run_id: string | null
      reviewed_head: string | null
    }>
    return rows.map(row => ({
      ...(row.historical === 1 ? { historical: true as const } : {}),
      blocking: row.blocking === null ? null : row.blocking === 1,
      acceptanceTests: JSON.parse(row.acceptance_tests) as string[],
      sourceJobId: row.source_job_id,
      sourceRunId: row.source_run_id,
      reviewedHead: row.reviewed_head,
      id: row.id.split(":").pop() ?? row.id,
      stepId: row.step_id,
      path: row.path,
      line: row.line,
      severity: row.severity,
      tags: JSON.parse(row.tags) as string[],
      body: row.body,
      status: row.status,
      resolution: row.resolution,
      threadId: row.thread_id,
      synced: row.synced === 1,
    }))
  }

  /** One grouped query for the list projection — never one query per feature. */
  countFindingsByStatus(featureIds: readonly string[]): ReadonlyMap<string, FindingCounts> {
    const counts = new Map<string, FindingCounts>()
    if (featureIds.length === 0) return counts
    const rows = this.db.query(
      `SELECT feature_id, status, COUNT(*) AS total FROM finding
        WHERE historical=0 AND feature_id IN (${featureIds.map(() => "?").join(", ")})
        GROUP BY feature_id, status`,
    ).all(...featureIds) as Array<{ feature_id: string; status: "new" | "fixed" | "dismissed" | "reopened"; total: number }>
    for (const row of rows) {
      const existing = counts.get(row.feature_id) ?? { new: 0, fixed: 0, dismissed: 0, reopened: 0 }
      counts.set(row.feature_id, { ...existing, [row.status]: row.total })
    }
    return counts
  }

  insertFindings(featureId: string, stepId: string, findings: ReadonlyArray<{
    path: string
    line: number
    severity: string
    tags: readonly string[]
    body: string
  }>): string[] {
    const now = this.clock.now()
    const row = this.db.query("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM finding WHERE feature_id = ?").get(featureId) as { maxSeq: number }
    const ids: string[] = []
    this.db.transaction(() => {
      for (const [offset, finding] of findings.entries()) {
        const seq = row.maxSeq + offset + 1
        const id = `F${seq}`
        this.db.run(
          `INSERT INTO finding (id, feature_id, seq, step_id, path, line, severity, tags, body, time_created, time_updated)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [`${featureId}:${id}`, featureId, seq, stepId, finding.path, finding.line, finding.severity, JSON.stringify(finding.tags), finding.body, now, now],
        )
        ids.push(id)
      }
    })()
    if (ids.length > 0) this.emit({ kind: "finding", featureId })
    return ids
  }

  setFindingStatus(featureId: string, shortId: string, status: "new" | "fixed" | "dismissed" | "reopened", resolution?: string): boolean {
    const result = this.db.run(
      `UPDATE finding SET status = ?, resolution = COALESCE(?, resolution), synced = 0, time_updated = ?
       WHERE id = ? AND historical=0`,
      [status, resolution ?? null, this.clock.now(), `${featureId}:${shortId}`],
    )
    if (result.changes > 0) this.emit({ kind: "finding", featureId })
    return result.changes > 0
  }

  // --------------------------------------------------------------- audit

  getTransitions(featureId: string, limit = 50): TransitionEntry[] {
    const rows = this.db.query(
      `SELECT event, decisions, time_created FROM transition_log
       WHERE feature_id = ? ORDER BY time_created DESC LIMIT ?`,
    ).all(featureId, limit) as Array<{ event: string; decisions: string; time_created: number }>
    return rows.map(row => ({
      event: JSON.parse(row.event) as TransitionEntry["event"],
      decisions: JSON.parse(row.decisions) as Decision[],
      time: row.time_created,
    }))
  }

  // ------------------------------------------------------- runner safety (D5)

  /**
   * Persist the transport binding — the caller (`Engine.executeAgent`,
   * task 2.4) MUST call this in the SAME transaction as `insertRun`
   * (design.md D5: "Persist ACP binding at run insertion, BEFORE
   * process/session awaits"). Idempotent: a duplicate call for a run
   * that already has a binding returns the EXISTING row unchanged — the
   * first bind wins, exactly like "existing native attempts record
   * native transport so config changes cannot reroute them" (transport
   * selection is immutable per run, never re-bound).
   */
  bindRunnerTransport(input: {
    readonly runId: string
    readonly transport: RunnerTransport
    readonly profileId?: string
    readonly configDigest?: string
    readonly directory: string
    readonly daemonGeneration: number
  }): RunnerBindingRecord {
    const now = this.clock.now()
    const row = this.db.query(
      `INSERT INTO runner_binding (run_id, transport, profile_id, config_digest, directory, daemon_generation, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET run_id = run_id
       RETURNING *`,
    ).get(
      input.runId, input.transport, input.profileId ?? null, input.configDigest ?? null,
      input.directory, input.daemonGeneration, now, now,
    ) as RunnerBindingRow
    return toRunnerBindingRecord(row)
  }

  getRunnerBinding(runId: string): RunnerBindingRecord | null {
    const row = this.db.query("SELECT * FROM runner_binding WHERE run_id = ?").get(runId) as RunnerBindingRow | null
    return row ? toRunnerBindingRecord(row) : null
  }

  getRunnerBindingBySessionRef(sessionRef: string): RunnerBindingRecord | null {
    const row = this.db.query("SELECT * FROM runner_binding WHERE session_ref = ?").get(sessionRef) as RunnerBindingRow | null
    return row ? toRunnerBindingRecord(row) : null
  }

  /** Running attempts bound to one profile of one transport — the
   *  per-profile concurrency limit for transports without local processes. */
  countRunningBoundRuns(transport: RunnerTransport, profileId: string): number {
    const row = this.db.query(
      `SELECT COUNT(*) AS n FROM runner_binding b JOIN run r ON r.id = b.run_id
       WHERE b.transport = ? AND b.profile_id = ? AND r.status = 'running'`,
    ).get(transport, profileId) as { n: number }
    return row.n
  }

  /** Attach the adapter's opaque session/process identity once `session/new`
   *  actually completes. False when the run has no binding at all (a
   *  programming error upstream — `bindRunnerTransport` must always run
   *  first) or the binding is no longer `active` (already fenced/concluded —
   *  a late completion must not resurrect a fenced binding's session ref). */
  setBindingSessionRef(runId: string, sessionRef: string, remoteSessionId?: string): boolean {
    return this.db.run(
      `UPDATE runner_binding SET session_ref = ?, remote_session_id = COALESCE(?, remote_session_id), time_updated = ?
       WHERE run_id = ? AND phase = 'active'`,
      [sessionRef, remoteSessionId ?? null, this.clock.now(), runId],
    ).changes > 0
  }

  /**
   * Claim a fresh operation row, or return an existing one for the SAME
   * `(runId, kind, logicalKey)` whose payload digest matches (D5:
   * "Duplicate logical keys with matching digest return existing state;
   * differing payloads conflict"). A same-process concurrent duplicate
   * call and a genuine restart-retry both land here and both get the
   * SAME durable operation row — there is exactly one write attempt per
   * logical operation, by construction of `UNIQUE(run_id, kind,
   * logical_key)`.
   */
  claimOperation(input: {
    readonly runId: string
    readonly kind: RunnerOperationKind
    readonly logicalKey: string
    readonly payloadDigest: string
    readonly ownerGeneration: number
  }): RunnerOperationRecord {
    const now = this.clock.now()
    const existing = this.findOperation(input.runId, input.kind, input.logicalKey)
    if (existing) {
      if (existing.payloadDigest !== input.payloadDigest) {
        throw new Error(
          `operation conflict: run ${input.runId} kind ${input.kind} key ${input.logicalKey} already claimed with a different payload`,
        )
      }
      return existing
    }
    const binding = this.getRunnerBinding(input.runId)
    if (!binding || binding.phase !== "active" || binding.daemonGeneration !== input.ownerGeneration
      || this.getRunById(input.runId)?.status !== "running") throw new Error("operation ownership lost")
    if (input.kind !== "create" && this.listRunnerOperations(input.runId).some(op => op.kind !== "create" && ["prepared", "sending", "submitted", "unknown"].includes(op.phase))) throw new Error("unresolved runner turn")
    const id = randomUUID()
    const row = this.db.query(
      `INSERT INTO runner_operation (id, run_id, kind, logical_key, payload_digest, phase, owner_generation, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, 'prepared', ?, ?, ?)
       ON CONFLICT(run_id, kind, logical_key) DO UPDATE SET run_id = run_id
       RETURNING *`,
    ).get(id, input.runId, input.kind, input.logicalKey, input.payloadDigest, input.ownerGeneration, now, now) as RunnerOperationRow
    if (row.payload_digest !== input.payloadDigest) {
      throw new Error(
        `operation conflict: run ${input.runId} kind ${input.kind} key ${input.logicalKey} already claimed with a different payload`,
      )
    }
    return toRunnerOperationRecord(row)
  }

  /**
   * CAS phase transition. Rejects (false) once the row is no longer at
   * `from` (a concurrent caller already moved it) OR is already
   * terminal (`not_sent`/`unknown`) — a fence that races a report
   * committing first must never be able to un-terminate an operation
   * the report path already resolved, and vice versa.
   */
  transitionOperationPhase(
    operationId: string,
    from: RunnerOperationPhase,
    to: RunnerOperationPhase,
    detail?: { readonly stopReason?: string; readonly diagnosticCode?: string; readonly diagnostic?: string; readonly expectedVersion?: number; readonly ownerGeneration?: number },
  ): boolean {
    const allowed: Record<RunnerOperationPhase, readonly RunnerOperationPhase[]> = {
      prepared: ["sending", "not_sent", "unknown"],
      sending: ["submitted", "not_sent", "unknown"],
      submitted: ["completed", "unknown"],
      completed: [], not_sent: [], unknown: [],
    }
    if (!allowed[from].includes(to)) return false
    const current = this.db.query("SELECT version, owner_generation FROM runner_operation WHERE id = ?").get(operationId) as { version: number; owner_generation: number } | null
    if (!current || (detail?.expectedVersion !== undefined && detail.expectedVersion !== current.version)
      || (detail?.ownerGeneration !== undefined && detail.ownerGeneration !== current.owner_generation)) return false
    const result = this.db.run(
      `UPDATE runner_operation SET version = version + 1, phase = ?, stop_reason = COALESCE(?, stop_reason), diagnostic_code = COALESCE(?, diagnostic_code), diagnostic = COALESCE(?, diagnostic), time_updated = ?
       WHERE id = ? AND phase = ? AND phase NOT IN ('completed', 'not_sent', 'unknown')
        AND EXISTS (SELECT 1 FROM runner_binding b JOIN run r ON r.id = b.run_id
          WHERE b.run_id = runner_operation.run_id AND b.phase = 'active' AND r.status = 'running'
          AND b.daemon_generation = runner_operation.owner_generation)`,
      [to, detail?.stopReason ?? null, detail?.diagnosticCode ?? null,
        detail?.diagnostic !== undefined ? boundDiagnostic(detail.diagnostic) : null,
        this.clock.now(), operationId, from],
    )
    return result.changes > 0
  }

  listRunnerOperations(runId: string): readonly RunnerOperationRecord[] {
    return (this.db.query("SELECT * FROM runner_operation WHERE run_id = ? ORDER BY time_created").all(runId) as RunnerOperationRow[]).map(toRunnerOperationRecord)
  }

  getOperation(operationId: string): RunnerOperationRecord | null {
    const row = this.db.query("SELECT * FROM runner_operation WHERE id = ?").get(operationId) as RunnerOperationRow | null
    return row ? toRunnerOperationRecord(row) : null
  }

  findOperation(runId: string, kind: RunnerOperationKind, logicalKey: string): RunnerOperationRecord | null {
    const row = this.db.query(
      "SELECT * FROM runner_operation WHERE run_id = ? AND kind = ? AND logical_key = ?",
    ).get(runId, kind, logicalKey) as RunnerOperationRow | null
    return row ? toRunnerOperationRecord(row) : null
  }

  /** Startup recovery scan (D5/D10): every non-terminal operation whose
   *  owner generation predates the current daemon generation — these
   *  MUST be marked unknown (and their run fenced) before activation can
   *  dispatch any new work. */
  listStaleGenerationOperations(currentGeneration: number): readonly RunnerOperationRecord[] {
    const rows = this.db.query(
      `SELECT * FROM runner_operation WHERE owner_generation < ? AND phase IN ('prepared','sending','submitted')`,
    ).all(currentGeneration) as RunnerOperationRow[]
    return rows.map(toRunnerOperationRecord)
  }

  recordFence(input: FenceRequest & { readonly cleanupState: RunnerCleanupState }): RunnerFenceRecord {
    const now = this.clock.now()
    const row = this.db.query(
      `INSERT INTO runner_fence (run_id, reason_code, operation_id, cleanup_state, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET run_id = run_id
       RETURNING *`,
    ).get(input.runId, input.reasonCode, input.operationId ?? null, input.cleanupState, now) as RunnerFenceRow
    return toRunnerFenceRecord(row)
  }

  hasUnresolvedRunnerFence(featureId: string, jobId?: string, stepId?: string): boolean {
    return this.db.query(`SELECT 1 FROM runner_fence f JOIN run r ON r.id = f.run_id
      WHERE r.feature_id = ? AND f.resolved_at IS NULL
      AND (? IS NULL OR r.job_id = ?) AND (? IS NULL OR r.step_id = ?) LIMIT 1`).get(featureId, jobId ?? null, jobId ?? null, stepId ?? null, stepId ?? null) !== null
  }

  /** Unresolved fences per job/step — the same set `recoverStepTargets`
   *  demands acknowledgement for, so the operator surface can ask for it
   *  up front instead of discovering it from a rejected recover. */
  listUnresolvedFenceTargets(featureId: string): readonly { readonly jobId: string; readonly stepId: string; readonly cleanupState: RunnerCleanupState }[] {
    const rows = this.db.query(`SELECT r.job_id, r.step_id, f.cleanup_state FROM runner_fence f JOIN run r ON r.id = f.run_id
      WHERE r.feature_id = ? AND f.resolved_at IS NULL ORDER BY f.created_at ASC`).all(featureId) as Array<{ job_id: string; step_id: string; cleanup_state: RunnerCleanupState }>
    return rows.map(row => ({ jobId: row.job_id, stepId: row.step_id, cleanupState: row.cleanup_state }))
  }

  /** An unresolved fence that is not queued for healing: unsafe ones
   *  need operator recovery, unclassified ones are still being routed.
   *  Either way a plain resume must not proceed past it. */
  hasBlockingRunnerFence(featureId: string): boolean {
    return this.db.query(`SELECT 1 FROM runner_fence f JOIN run r ON r.id = f.run_id
      WHERE r.feature_id = ? AND f.resolved_at IS NULL
        AND (f.classification IS NULL OR f.classification = 'unsafe') LIMIT 1`).get(featureId) !== null
  }

  attemptReleased(feature: string, runId: string): boolean {
    return !this.db.query(`SELECT 1 WHERE
      EXISTS (SELECT 1 FROM resource_wait WHERE feature_id=?1 AND status='claimed') OR
      EXISTS (SELECT 1 FROM retry_episode WHERE feature_id=?1 AND status='claimed') OR
      EXISTS (SELECT 1 FROM run WHERE feature_id=?1 AND status='running') OR
      EXISTS (SELECT 1 FROM run_credential WHERE run_id=?2 AND revoked_at IS NULL) OR
      EXISTS (SELECT 1 FROM answer_delivery WHERE run_id=?2 AND status NOT IN ('delivered','cancelled'))`).get(feature, runId)
  }

  confirmStoppedAttempt(target: { feature: string; runId: string; attempt: number; daemonGeneration: number; processGeneration: number },
    revision: number, caller: string, requestId: string): boolean {
    const { feature, runId } = target
    const changed = this.db.transaction(() => {
      const identity = this.correctionIdentity(feature)
      if (identity?.revision !== revision || identity.state.status !== "paused") return false
      if (!this.attemptReleased(feature, runId)) return false
      const binding = this.getRunnerBinding(runId)
      if (binding?.transport === "acp") {
        const fence = this.getFence(runId)
        const evidence = fence?.evidence
        if (binding.remoteSessionId !== null || this.getRunById(runId)?.sessionId !== null ||
            fence?.cleanupState !== "confirmed_terminated" || evidence?.sessionBound !== false ||
            evidence.promptLeftPrepared !== false || evidence.pendingAnswerDelivery !== false) return false
      }
      const now = this.clock.now()
      const updated = this.db.run(`UPDATE runner_fence SET cleanup_state='confirmed_terminated', resolved_at=?, resolution_note=?,
        classification='no_effect', classified_at=? WHERE run_id=? AND resolved_at IS NULL AND (classification IS NULL OR classification='no_effect')
        AND EXISTS (SELECT 1 FROM run r JOIN runner_binding b ON b.run_id=r.id WHERE r.id=runner_fence.run_id
          AND r.feature_id=? AND r.attempt=? AND r.status='uncertain' AND r.pending_question IS NULL
          AND b.phase='fenced' AND b.daemon_generation=? AND b.process_generation=?)
        AND NOT EXISTS (SELECT 1 FROM run_credential WHERE run_id=runner_fence.run_id AND revoked_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM answer_delivery WHERE run_id=runner_fence.run_id AND status NOT IN ('delivered','cancelled'))`,
        [now, JSON.stringify({ caller, requestId }), now, runId, feature, target.attempt, target.daemonGeneration, target.processGeneration])
      if (!updated.changes) return false
      // Keep unknown writes in the audit log. Only this verified attempt can retire them.
      this.db.run(`INSERT INTO correction_cleanup(run_id,attempt,daemon_generation,process_generation,caller,request_id,time_created)
        VALUES(?,?,?,?,?,?,?)`, [runId, target.attempt, target.daemonGeneration, target.processGeneration, caller, requestId, now])
      this.db.run("UPDATE runner_binding SET phase='concluded', time_updated=? WHERE run_id=?", [now, runId])
      // Only retire the fence notification that has no effect. Keep any escalation pending.
      this.db.run(`UPDATE run SET action_handled=1 WHERE id=? AND action_handled=0
        AND json_extract(completion_event,'$.kind')='step.execution_unknown'
        AND json_array_length(completion_decisions)=1 AND json_extract(completion_decisions,'$[0].kind')='noop'`, [runId])
      this.db.run("UPDATE feature SET time_updated=? WHERE id=?", [now, feature])
      return true
    })()
    if (changed) this.emit({ kind: "run", featureId: feature })
    return changed
  }

  recordRunnerCleanup(runId: string, state: RunnerCleanupState): void {
    this.db.run("UPDATE runner_fence SET cleanup_state = ? WHERE run_id = ? AND resolved_at IS NULL", [state, runId])
  }

  getFence(runId: string): RunnerFenceRecord | null {
    const row = this.db.query("SELECT * FROM runner_fence WHERE run_id = ?").get(runId) as RunnerFenceRow | null
    return row ? toRunnerFenceRecord(row) : null
  }

  resolveFence(runId: string, note: string): boolean {
    return this.db.run(
      "UPDATE runner_fence SET resolved_at = ?, resolution_note = ? WHERE run_id = ? AND resolved_at IS NULL",
      [this.clock.now(), note, runId],
    ).changes > 0
  }

  issueCredential(input: {
    readonly runId: string
    readonly attempt: number
    readonly processGeneration: number
    readonly tokenHash: string
    readonly issuedAt: number
    readonly expiresAt?: number
  }): RunCredentialRecord {
    const id = randomUUID()
    const issued = this.db.run(
      `INSERT INTO run_credential (id, run_id, attempt, process_generation, token_hash, issued_at, expires_at)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM run WHERE id=? AND status='running' AND attempt=?)`,
      [id, input.runId, input.attempt, input.processGeneration, input.tokenHash, input.issuedAt, input.expiresAt ?? null,
        input.runId, input.attempt],
    )
    if (issued.changes !== 1) throw new Error("The attempt is no longer active.")
    return {
      id, runId: input.runId, attempt: input.attempt, processGeneration: input.processGeneration,
      tokenHash: input.tokenHash, issuedAt: input.issuedAt, expiresAt: input.expiresAt ?? null,
      revokedAt: null, revocationReason: null,
    }
  }

  /** The ONLY lookup path for a credential — by hash, never by id from
   *  an untrusted caller (D8: "no plaintext token in database/
   *  projections"). */
  findCredentialByHash(tokenHash: string): RunCredentialRecord | null {
    const row = this.db.query("SELECT * FROM run_credential WHERE token_hash = ?").get(tokenHash) as RunCredentialRow | null
    return row ? toRunCredentialRecord(row) : null
  }

  revokeCredential(id: string, reason: string): boolean {
    return this.db.run(
      "UPDATE run_credential SET revoked_at = ?, revocation_reason = ? WHERE id = ? AND revoked_at IS NULL",
      [this.clock.now(), reason, id],
    ).changes > 0
  }

  revokeCredentialsForRun(runId: string, reason: string): number {
    return this.db.run(
      "UPDATE run_credential SET revoked_at = ?, revocation_reason = ? WHERE run_id = ? AND revoked_at IS NULL",
      [this.clock.now(), reason, runId],
    ).changes
  }

  // ------------------------------------------------------- worker ask dedup

  /** Audit lookup only. Writes belong to setRunQuestion's guarded transaction. */
  findAskInvocation(runId: string, invocationId: string): { readonly questionGeneration: number } | null {
    const row = this.db.query(
      "SELECT question_generation FROM worker_request_dedup WHERE run_id = ? AND invocation_id = ?",
    ).get(runId, invocationId) as { question_generation: number } | null
    return row ? { questionGeneration: row.question_generation } : null
  }

  /**
   * The atomic uncertainty transaction (D6): records run `uncertain`,
   * marks the operation (if any) `unknown`, marks any open answer
   * delivery `unknown` (retaining its notes/question for audit — never
   * deleted), revokes every credential for the run, records the durable
   * fence, applies the PURE `step.execution_unknown` transition (closing
   * automatic retry scheduling for the target and escalating the
   * feature) and persists the SAME durable completion-decisions outbox
   * `concludeRun` already uses for every other conclusion path — a crash
   * between "run marked uncertain" and "its escalation decisions acted
   * on" replays through the EXACT same `getPendingRunAction`/
   * `markRunActionHandled` outbox as any other run conclusion.
   *
   * Returns `null` when the run is not currently fenceable (already
   * concluded some other way, or a fence already exists) — the caller
   * must treat that as "someone else already resolved this", never
   * retry blindly.
   */
  fenceRunnerExecution(
    request: FenceRequest,
    resolveWorkflow: (projectDir: string) => { readonly workflow: import("@conductor/core").WorkflowDef } | undefined,
    cleanupState: RunnerCleanupState = "unconfirmed",
  ): { readonly fenced: true; readonly fence: RunnerFenceRecord } | { readonly fenced: false; readonly reason: "already_fenced" | "run_not_active" | "unknown_feature" } {
    const now = this.clock.now()
    let result: { readonly fenced: true; readonly fence: RunnerFenceRecord } | { readonly fenced: false; readonly reason: "already_fenced" | "run_not_active" | "unknown_feature" } = {
      fenced: false,
      reason: "run_not_active",
    }
    let featureIdForEmit: string | null = null
    this.db.transaction(() => {
      const run = this.db.query("SELECT * FROM run WHERE id = ?").get(request.runId) as RunRow | undefined
      if (!run) {
        result = { fenced: false, reason: "run_not_active" }
        return
      }
      // Report-versus-fence race: a report already committed (run no
      // longer 'running') wins by transaction ordering — the fence loses
      // cleanly, never overwrites a valid conclusion.
      if (run.status !== "running") {
        result = { fenced: false, reason: "run_not_active" }
        return
      }
      const existingFence = this.db.query("SELECT 1 FROM runner_fence WHERE run_id = ?").get(request.runId)
      if (existingFence) {
        result = { fenced: false, reason: "already_fenced" }
        return
      }
      const feature = this.db.query("SELECT * FROM feature WHERE id = ?").get(run.feature_id) as FeatureRow | undefined
      if (!feature) {
        result = { fenced: false, reason: "unknown_feature" }
        return
      }
      // Execution uncertainty is state-only: workflow configuration must
      // never be a prerequisite for revoking a lost owner's credential.
      const snapshot = resolveWorkflow(feature.project_dir)

      // 0. Pre-fence evidence (self-healing D2): step 2 below collapses every
      //    in-flight operation to `unknown`, erasing whether a prompt ever
      //    left `prepared` — snapshot it first.
      const evidence = this.preFenceEvidenceTx(run)

      // 1. Run → uncertain (terminal for automatic execution, never
      //    "failed" — D6: "not an assertion of failure or success").
      this.db.run(
        `UPDATE run SET status = 'uncertain', reason = ?, time_finished = ? WHERE id = ? AND status = 'running'`,
        [request.diagnostic, now, request.runId],
      )

      this.db.run("UPDATE runner_binding SET phase = 'fenced', time_updated = ? WHERE run_id = ?", [now, request.runId])

      // 2. The operation (if any) → unknown.
      this.db.run(
        `UPDATE runner_operation SET phase = 'unknown', time_updated = ?
         WHERE run_id = ? AND phase IN ('prepared', 'sending', 'submitted')`,
        [now, request.runId],
      )

      // 3. Any open (pending/claimed/submitted) answer delivery → unknown,
      //    notes/question retained for audit — never deleted, never
      //    replayed (no scheduleAnswerDeliveryRetry, no failAnswerDelivery
      //    →step.failed for this case).
      this.db.run(
        `UPDATE answer_delivery SET status = 'unknown', time_updated = ?
         WHERE run_id = ? AND status IN ('pending','claimed','submitted')`,
        [now, request.runId],
      )

      // 4. Revoke every credential for the run.
      this.db.run(
        "UPDATE run_credential SET revoked_at = ?, revocation_reason = ? WHERE run_id = ? AND revoked_at IS NULL",
        [now, `fenced: ${request.reasonCode}`, request.runId],
      )

      // 5. Durable fence record.
      const fenceRow = this.db.query(
        `INSERT INTO runner_fence (run_id, reason_code, operation_id, cleanup_state, created_at, evidence)
         VALUES (?, ?, ?, ?, ?, ?)
         RETURNING *`,
      ).get(request.runId, request.reasonCode, request.operationId ?? null, cleanupState, now, JSON.stringify(evidence)) as RunnerFenceRow

      // 6. Pure workflow transition: the target stays armed awaiting
      //    classification — NO retry/onFail/downstream dispatch. Also
      //    closes any open retry episode for this exact target so a stale
      //    due-schedule can never fire a replacement dispatch later (the
      //    retry/outbox barrier D6 requires).
      const state = toFeatureState(feature)
      const event: PipelineEvent = { kind: "step.execution_unknown", jobId: request.jobId, stepId: request.stepId, reason: request.diagnostic }
      const transition = interpret(snapshot?.workflow ?? { name: state.workflow ?? "unavailable", on: [], inputs: {}, roles: {}, jobs: {} }, state, event)
      this.applyTransitionTx(run.feature_id, event, transition)
      this.db.run("UPDATE run SET completion_event = ?, completion_decisions = ?, action_handled = 0 WHERE id = ?",
        [JSON.stringify(event), JSON.stringify(transition.decisions), request.runId])
      this.db.run(
        `UPDATE retry_episode SET status = 'closed', closed_reason = 'fenced_uncertain', next_attempt_at = NULL, delay_ms = NULL, version = version + 1, time_updated = ?
         WHERE feature_id = ? AND job_id = ? AND step_id = ? AND status IN ('scheduled','claimed')`,
        [now, run.feature_id, request.jobId, request.stepId],
      )
      this.db.run(
        `UPDATE resource_wait SET status = 'closed', closed_reason = 'fenced_uncertain', next_observation_at = NULL, version = version + 1, time_updated = ?
         WHERE feature_id = ? AND job_id = ? AND step_id = ? AND status IN ('waiting','claimed')`,
        [now, run.feature_id, request.jobId, request.stepId],
      )

      featureIdForEmit = run.feature_id
      result = { fenced: true, fence: toRunnerFenceRecord(fenceRow) }
    })()
    if (result.fenced && featureIdForEmit !== null) {
      this.emit({ kind: "run", featureId: featureIdForEmit })
      this.emit({ kind: "transition", featureId: featureIdForEmit })
    }
    return result
  }

  // ------------------------------------------------- self-healing (D1-D4)

  private preFenceEvidenceTx(run: RunRow): PreFenceEvidence {
    const binding = this.db.query("SELECT remote_session_id FROM runner_binding WHERE run_id = ?").get(run.id) as { remote_session_id: string | null } | null
    const createCompleted = this.db.query(
      "SELECT 1 FROM runner_operation WHERE run_id = ? AND kind = 'create' AND phase = 'completed' LIMIT 1",
    ).get(run.id) !== null
    const promptLeftPrepared = this.db.query(
      "SELECT 1 FROM runner_operation WHERE run_id = ? AND kind != 'create' AND phase NOT IN ('prepared','not_sent') LIMIT 1",
    ).get(run.id) !== null
    const pendingAnswerDelivery = this.db.query(
      "SELECT 1 FROM answer_delivery WHERE run_id = ? AND status IN ('pending','claimed','submitted') LIMIT 1",
    ).get(run.id) !== null
    return {
      sessionBound: run.session_id !== null || (binding?.remote_session_id ?? null) !== null || createCompleted,
      promptLeftPrepared,
      pendingAnswerDelivery,
    }
  }

  /** Unresolved fences still awaiting classification, oldest first. */
  listUnclassifiedFences(): readonly RunnerFenceRecord[] {
    const rows = this.db.query(
      "SELECT * FROM runner_fence WHERE resolved_at IS NULL AND classification IS NULL ORDER BY created_at ASC",
    ).all() as RunnerFenceRow[]
    return rows.map(toRunnerFenceRecord)
  }

  /**
   * Persist a fence's classification and route it — one transaction
   * (self-healing D1). `unsafe` applies the escalating
   * `step.fence_classified` transition; a healable classification
   * schedules (or chains) the target's healing episode and, past the
   * attention threshold, records the target as needing attention.
   */
  classifyFenceExecution(
    runId: string,
    input: {
      readonly classification: "no_effect" | "replay_safe" | "unsafe"
      readonly evidence: Readonly<Record<string, unknown>>
      readonly planHealing: (consecutiveFailures: number) => { readonly delayMs: number; readonly attention: boolean }
    },
    resolveWorkflow: (projectDir: string) => { readonly workflow: import("@conductor/core").WorkflowDef } | undefined,
  ): { readonly classified: boolean; readonly healing: HealingEpisodeRecord | null } {
    const now = this.clock.now()
    let featureId: string | null = null
    let healing: HealingEpisodeRecord | null = null
    const classified = this.db.transaction((): boolean => {
      const fence = this.db.query("SELECT * FROM runner_fence WHERE run_id = ?").get(runId) as RunnerFenceRow | null
      if (!fence || fence.resolved_at !== null || (fence.classification ?? null) !== null) return false
      const run = this.db.query("SELECT * FROM run WHERE id = ?").get(runId) as RunRow | null
      if (!run) return false
      const featureRow = this.db.query("SELECT * FROM feature WHERE id = ?").get(run.feature_id) as FeatureRow | null
      if (!featureRow) return false
      featureId = run.feature_id
      this.db.run(
        "UPDATE runner_fence SET classification = ?, evidence = ?, classified_at = ? WHERE run_id = ?",
        [input.classification, JSON.stringify(input.evidence), now, runId],
      )
      const reason = run.reason ?? "ACP execution outcome unknown"
      const event: PipelineEvent = { kind: "step.fence_classified", jobId: run.job_id, stepId: run.step_id, classification: input.classification, reason }
      const snapshot = resolveWorkflow(featureRow.project_dir)
      const state = toFeatureState(featureRow)
      const transition = interpret(snapshot?.workflow ?? { name: state.workflow ?? "unavailable", on: [], inputs: {}, roles: {}, jobs: {} }, state, event)
      if (input.classification === "unsafe") {
        this.clearAttentionTx(run.feature_id, run.job_id, run.step_id)
        this.applyTransitionTx(run.feature_id, event, transition)
        this.db.run("UPDATE run SET completion_event = ?, completion_decisions = ?, action_handled = 0 WHERE id = ?",
          [JSON.stringify(event), JSON.stringify(transition.decisions), runId])
        return true
      }
      this.applyTransitionTx(run.feature_id, event, transition)
      if (state.jobs[run.job_id]?.currentStep !== run.step_id) return true
      const consecutiveFailures = this.priorHealingFailuresTx(run.feature_id, run.job_id, run.step_id) + 1
      const plan = input.planHealing(consecutiveFailures)
      const id = randomUUID()
      const row = this.db.query(
        `INSERT INTO healing_episode (id, feature_id, job_id, step_id, fence_run_id, classification, status,
           consecutive_failures, next_attempt_at, delay_ms, diagnostic, time_created, time_updated)
         VALUES (?, ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING
         RETURNING *`,
      ).get(id, run.feature_id, run.job_id, run.step_id, runId, input.classification, consecutiveFailures,
        now + plan.delayMs, plan.delayMs, boundDiagnostic(reason), now, now) as HealingEpisodeRow | null
      if (!row) return true
      healing = toHealingEpisodeRecord(row)
      if (plan.attention) {
        this.upsertAttentionTx({
          featureId: run.feature_id, jobId: run.job_id, stepId: run.step_id, source: "healing",
          consecutiveFailures, lastDiagnostic: reason, nextAttemptAt: now + plan.delayMs,
        })
      }
      return true
    })()
    if (classified && featureId !== null) this.emit({ kind: "transition", featureId })
    return { classified, healing }
  }

  /** Consecutive failed heals preceding a new fence on the target: the
   *  chain continues while the last heal was dispatched and no run for
   *  the target has succeeded since. */
  private priorHealingFailuresTx(featureId: string, jobId: string, stepId: string): number {
    const last = this.db.query(
      `SELECT consecutive_failures, time_updated FROM healing_episode
       WHERE feature_id = ? AND job_id = ? AND step_id = ? AND status = 'closed' AND closed_reason = 'attempt_dispatched'
       ORDER BY time_updated DESC, rowid DESC LIMIT 1`,
    ).get(featureId, jobId, stepId) as { consecutive_failures: number; time_updated: number } | null
    if (!last) return 0
    const succeededSince = this.db.query(
      `SELECT 1 FROM run WHERE feature_id = ? AND job_id = ? AND step_id = ? AND status = 'succeeded' AND time_finished >= ? LIMIT 1`,
    ).get(featureId, jobId, stepId, last.time_updated) !== null
    return succeededSince ? 0 : last.consecutive_failures
  }

  listHealingEpisodes(featureId: string): readonly HealingEpisodeRecord[] {
    const rows = this.db.query("SELECT * FROM healing_episode WHERE feature_id = ? ORDER BY time_created ASC, rowid ASC").all(featureId) as HealingEpisodeRow[]
    return rows.map(toHealingEpisodeRecord)
  }

  getOpenHealingEpisode(featureId: string, jobId: string, stepId: string): HealingEpisodeRecord | null {
    const row = this.db.query(
      "SELECT * FROM healing_episode WHERE feature_id = ? AND job_id = ? AND step_id = ? AND status IN ('scheduled','claimed')",
    ).get(featureId, jobId, stepId) as HealingEpisodeRow | null
    return row ? toHealingEpisodeRecord(row) : null
  }

  /** Due healing for features that can dispatch: paused features wait
   *  (pause barrier), escalated ones wait for their operator recovery. */
  listDueHealingEpisodes(featureId: string, nowMs: number): readonly HealingEpisodeRecord[] {
    const rows = this.db.query(
      `SELECT h.* FROM healing_episode h JOIN feature f ON f.id = h.feature_id
       WHERE h.feature_id = ? AND h.status = 'scheduled' AND h.next_attempt_at <= ?
         AND f.status IN ('running','waiting_human')
       ORDER BY h.next_attempt_at ASC`,
    ).all(featureId, nowMs) as HealingEpisodeRow[]
    return rows.map(toHealingEpisodeRecord)
  }

  /**
   * Claim a due episode and heal its fence in one transaction: resolve the
   * fence with an audit note, record `system.healed`, close the episode.
   * The caller dispatches the fresh attempt only when this returns true.
   */
  healFencedTarget(episodeId: string, nowMs: number): HealingEpisodeRecord | null {
    let featureId: string | null = null
    let healed: HealingEpisodeRecord | null = null
    this.db.transaction(() => {
      const row = this.db.query(
        `SELECT h.* FROM healing_episode h JOIN feature f ON f.id = h.feature_id
         WHERE h.id = ? AND h.status = 'scheduled' AND h.next_attempt_at <= ? AND f.status IN ('running','waiting_human')`,
      ).get(episodeId, nowMs) as HealingEpisodeRow | null
      if (!row) return
      const fence = this.db.query("SELECT * FROM runner_fence WHERE run_id = ?").get(row.fence_run_id) as RunnerFenceRow | null
      const note = `auto-heal: ${row.classification}: ${row.diagnostic ?? "no diagnostic"}`
      if (fence && fence.resolved_at === null) {
        this.db.run("UPDATE runner_fence SET resolved_at = ?, resolution_note = ? WHERE run_id = ?", [nowMs, note, row.fence_run_id])
      }
      this.db.run("UPDATE run_credential SET revoked_at = ?, revocation_reason = 'healed' WHERE run_id = ? AND revoked_at IS NULL", [nowMs, row.fence_run_id])
      this.db.run(
        "UPDATE healing_episode SET status = 'closed', closed_reason = 'attempt_dispatched', time_updated = ? WHERE id = ?",
        [nowMs, episodeId],
      )
      this.db.run(
        "UPDATE feature_attention SET next_attempt_at = NULL, time_updated = ? WHERE feature_id = ? AND job_id = ? AND step_id = ?",
        [nowMs, row.feature_id, row.job_id, row.step_id],
      )
      this.db.run(
        "INSERT INTO transition_log (feature_id, event, decisions, time_created) VALUES (?, ?, ?, ?)",
        [
          row.feature_id,
          JSON.stringify({
            kind: "system.healed", jobId: row.job_id, stepId: row.step_id, fencedRunId: row.fence_run_id,
            classification: row.classification, consecutiveFailures: row.consecutive_failures, notes: note,
          }),
          JSON.stringify([{ kind: "execute_step", jobId: row.job_id, stepId: row.step_id }]),
          nowMs,
        ],
      )
      this.db.run("UPDATE feature SET time_updated = ? WHERE id = ?", [nowMs, row.feature_id])
      featureId = row.feature_id
      healed = { ...toHealingEpisodeRecord(row), status: "closed", closedReason: "attempt_dispatched" }
    })()
    if (featureId !== null) this.emit({ kind: "transition", featureId })
    return healed
  }

  /** Whether a target still has execution uncertainty that is not yet
   *  routed: an unclassified fence or a scheduled heal (progress anchor). */
  hasPendingFence(featureId: string, jobId?: string, stepId?: string): boolean {
    const unclassified = this.db.query(`SELECT 1 FROM runner_fence f JOIN run r ON r.id = f.run_id
      WHERE r.feature_id = ? AND f.resolved_at IS NULL AND f.classification IS NULL
      AND (? IS NULL OR r.job_id = ?) AND (? IS NULL OR r.step_id = ?) LIMIT 1`)
      .get(featureId, jobId ?? null, jobId ?? null, stepId ?? null, stepId ?? null) !== null
    if (unclassified) return true
    return this.db.query(`SELECT 1 FROM healing_episode WHERE feature_id = ? AND status IN ('scheduled','claimed')
      AND (? IS NULL OR job_id = ?) AND (? IS NULL OR step_id = ?) LIMIT 1`)
      .get(featureId, jobId ?? null, jobId ?? null, stepId ?? null, stepId ?? null) !== null
  }

  // ---- attention (D4)

  listAttention(featureId: string): readonly AttentionRecord[] {
    const rows = this.db.query(
      "SELECT * FROM feature_attention WHERE feature_id = ? ORDER BY time_created ASC",
    ).all(featureId) as AttentionRow[]
    return rows.map(toAttentionRecord)
  }

  upsertAttention(input: AttentionUpsert): void {
    let changed = false
    this.db.transaction(() => { changed = this.upsertAttentionTx(input) })()
    if (changed) this.emit({ kind: "feature", featureId: input.featureId })
  }

  private upsertAttentionTx(input: AttentionUpsert): boolean {
    const now = this.clock.now()
    const before = this.attentionCountTx(input.featureId)
    this.db.run(
      `INSERT INTO feature_attention (feature_id, job_id, step_id, source, consecutive_failures, last_diagnostic, next_attempt_at, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(feature_id, job_id, step_id) DO UPDATE SET source = excluded.source,
         consecutive_failures = excluded.consecutive_failures, last_diagnostic = excluded.last_diagnostic,
         next_attempt_at = excluded.next_attempt_at, time_updated = excluded.time_updated`,
      [input.featureId, input.jobId, input.stepId, input.source, input.consecutiveFailures,
        input.lastDiagnostic === null ? null : boundDiagnostic(input.lastDiagnostic), input.nextAttemptAt, now, now],
    )
    if (before === 0) {
      const status = (this.db.query("SELECT status FROM feature WHERE id = ?").get(input.featureId) as { status: FeatureStatus } | null)?.status
      if (status === "running" || status === "waiting_human") {
        this.recordNotificationTx(input.featureId, "attention", {
          targets: [{ jobId: input.jobId, stepId: input.stepId }],
          consecutiveFailures: input.consecutiveFailures,
          nextAttemptAt: input.nextAttemptAt,
          diagnostic: input.lastDiagnostic,
        })
      }
    }
    return true
  }

  /** Remove a target's attention. `recovered` emits the recovered
   *  notification when the feature's last troubled target clears. */
  clearAttention(featureId: string, jobId: string, stepId: string, recovered: boolean): void {
    let changed = false
    this.db.transaction(() => { changed = this.clearAttentionTx(featureId, jobId, stepId, recovered) })()
    if (changed) this.emit({ kind: "feature", featureId })
  }

  private clearAttentionTx(featureId: string, jobId: string, stepId: string, recovered = false): boolean {
    const removed = this.db.run(
      "DELETE FROM feature_attention WHERE feature_id = ? AND job_id = ? AND step_id = ?",
      [featureId, jobId, stepId],
    ).changes > 0
    if (removed && recovered && this.attentionCountTx(featureId) === 0) {
      this.recordNotificationTx(featureId, "recovered", { targets: [{ jobId, stepId }] })
    }
    return removed
  }

  private attentionCountTx(featureId: string): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM feature_attention WHERE feature_id = ?").get(featureId) as { n: number }).n
  }

  // ---- notifications

  private notificationChannels: readonly NotificationChannelConfig[] = []

  /** Channels the outbox records for. Empty (the default) disables
   *  notifications entirely — nothing is recorded. */
  configureNotifications(channels: readonly NotificationChannelConfig[]): void {
    this.notificationChannels = channels
  }

  private recordNotificationTx(featureId: string, kind: NotificationKind, detail: Readonly<Record<string, unknown>> = {}): void {
    if (this.notificationChannels.length === 0) return
    const feature = this.db.query("SELECT id, title, slug, project_dir, escalation FROM feature WHERE id = ?").get(featureId) as
      | { id: string; title: string; slug: string; project_dir: string; escalation: string | null }
      | null
    if (!feature) return
    const now = this.clock.now()
    const diagnostic = typeof detail["diagnostic"] === "string" ? boundDiagnostic(detail["diagnostic"] as string) : undefined
    const payload: NotificationPayload = {
      kind,
      featureId,
      title: feature.title,
      slug: feature.slug,
      projectDir: feature.project_dir,
      at: now,
      ...detail,
      ...(diagnostic !== undefined ? { diagnostic } : {}),
    }
    const dedupKey = `${kind}:${featureId}:${now}:${randomUUID()}`
    for (const channel of this.notificationChannels) {
      if (channel.events !== undefined && !channel.events.includes(kind)) continue
      this.db.run(
        `INSERT INTO notification_outbox (id, feature_id, kind, channel, dedup_key, payload, status, attempts, next_attempt_at, time_created, time_updated)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
         ON CONFLICT(channel, dedup_key) DO NOTHING`,
        [randomUUID(), featureId, kind, channel.id, dedupKey, JSON.stringify(payload), now, now, now],
      )
    }
  }

  /** Status-edge notifications — called wherever a feature's persisted
   *  status changes, inside the same transaction. */
  private notifyStatusChangeTx(featureId: string, from: FeatureStatus, to: FeatureStatus, reason?: string | null): void {
    if (from === to) return
    if (to === "escalated") this.recordNotificationTx(featureId, "escalated", reason ? { diagnostic: reason } : {})
    else if (to === "waiting_human") this.recordNotificationTx(featureId, "waiting_human", this.humanWaitDetailTx(featureId))
    else if (to === "done") this.recordNotificationTx(featureId, "done")
    if (to === "done" || to === "abandoned") {
      this.db.run("DELETE FROM feature_attention WHERE feature_id = ?", [featureId])
      this.db.run(
        "UPDATE healing_episode SET status = 'closed', closed_reason = ?, time_updated = ? WHERE feature_id = ? AND status IN ('scheduled','claimed')",
        [to, this.clock.now(), featureId],
      )
    }
  }

  private humanWaitDetailTx(featureId: string): Readonly<Record<string, unknown>> {
    const question = this.db.query(
      "SELECT job_id, step_id, pending_question FROM run WHERE feature_id = ? AND status = 'running' AND pending_question IS NOT NULL ORDER BY asked_at DESC LIMIT 1",
    ).get(featureId) as { job_id: string; step_id: string; pending_question: string } | null
    if (question) return { targets: [{ jobId: question.job_id, stepId: question.step_id }], diagnostic: `Question: ${question.pending_question}` }
    const row = this.db.query("SELECT state FROM feature WHERE id = ?").get(featureId) as { state: string } | null
    if (!row) return {}
    const state = JSON.parse(row.state) as FeatureState
    const targets: { jobId: string; stepId: string }[] = []
    for (const [jobId, job] of Object.entries(state.jobs)) {
      for (const [stepId, step] of Object.entries(job.steps)) if (step.status === "waiting_human") targets.push({ jobId, stepId })
    }
    return { targets }
  }

  /** Record a channel test message (bypasses rate limiting). */
  recordTestNotification(channel: string): string {
    const now = this.clock.now()
    const id = randomUUID()
    const payload: NotificationPayload = { kind: "test", featureId: "", title: "Conductor test notification", slug: "test", projectDir: "", at: now }
    this.db.run(
      `INSERT INTO notification_outbox (id, feature_id, kind, channel, dedup_key, payload, status, attempts, next_attempt_at, time_created, time_updated)
       VALUES (?, '', 'test', ?, ?, ?, 'claimed', 0, ?, ?, ?)`,
      [id, channel, `test:${id}`, JSON.stringify(payload), now, now, now],
    )
    return id
  }

  listDueNotifications(nowMs: number, limit = 20): readonly NotificationRecord[] {
    const rows = this.db.query(
      `SELECT * FROM notification_outbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY time_created ASC, rowid ASC LIMIT ?`,
    ).all(nowMs, limit) as NotificationRow[]
    return rows.map(toNotificationRecord)
  }

  /** Atomic pending→claimed with a lease: a crashed sender's claim
   *  becomes due again after `leaseMs`. */
  claimNotification(id: string, nowMs: number, leaseMs: number): NotificationRecord | null {
    const row = this.db.query(
      `UPDATE notification_outbox SET status = 'claimed', attempts = attempts + 1, next_attempt_at = ?, time_updated = ?
       WHERE id = ? AND status = 'pending' AND next_attempt_at <= ? RETURNING *`,
    ).get(nowMs + leaseMs, nowMs, id, nowMs) as NotificationRow | null
    return row ? toNotificationRecord(row) : null
  }

  /** Claimed rows whose lease expired (sender crashed mid-delivery) go back to pending. */
  releaseExpiredNotificationClaims(nowMs: number): number {
    return this.db.run(
      "UPDATE notification_outbox SET status = 'pending', time_updated = ? WHERE status = 'claimed' AND kind != 'test' AND next_attempt_at <= ?",
      [nowMs, nowMs],
    ).changes
  }

  /** The latest sent notification of `kind` for a feature on a channel. */
  lastSentNotificationAt(featureId: string, kind: NotificationKind, channel: string): number | null {
    const row = this.db.query(
      "SELECT MAX(time_sent) AS at FROM notification_outbox WHERE feature_id = ? AND kind = ? AND channel = ? AND status = 'sent'",
    ).get(featureId, kind, channel) as { at: number | null }
    return row.at
  }

  /** Suppressed rows for the feature/channel since its last delivery — folded into the next message. */
  countSuppressedSinceLastSent(featureId: string, channel: string): number {
    const row = this.db.query(
      `SELECT COUNT(*) AS n FROM notification_outbox WHERE feature_id = ? AND channel = ? AND status = 'suppressed'
       AND time_updated > COALESCE((SELECT MAX(time_sent) FROM notification_outbox WHERE feature_id = ? AND channel = ? AND status = 'sent'), 0)`,
    ).get(featureId, channel, featureId, channel) as { n: number }
    return row.n
  }

  markNotificationSent(id: string, nowMs: number): void {
    this.db.run("UPDATE notification_outbox SET status = 'sent', time_sent = ?, time_updated = ?, last_error = NULL WHERE id = ?", [nowMs, nowMs, id])
  }

  markNotificationSuppressed(id: string, nowMs: number): void {
    this.db.run("UPDATE notification_outbox SET status = 'suppressed', time_updated = ? WHERE id = ?", [nowMs, id])
  }

  /** Reschedule a failed delivery, or give up once `giveUp` is set. */
  markNotificationFailed(id: string, nowMs: number, error: string, retryAt: number | null): void {
    this.db.run(
      "UPDATE notification_outbox SET status = ?, next_attempt_at = COALESCE(?, next_attempt_at), last_error = ?, time_updated = ? WHERE id = ?",
      [retryAt === null ? "failed" : "pending", retryAt, boundDiagnostic(error), nowMs, id],
    )
  }

  getNotification(id: string): NotificationRecord | null {
    const row = this.db.query("SELECT * FROM notification_outbox WHERE id = ?").get(id) as NotificationRow | null
    return row ? toNotificationRecord(row) : null
  }

  listNotifications(featureId?: string): readonly NotificationRecord[] {
    const rows = (featureId === undefined
      ? this.db.query("SELECT * FROM notification_outbox ORDER BY time_created ASC, rowid ASC").all()
      : this.db.query("SELECT * FROM notification_outbox WHERE feature_id = ? ORDER BY time_created ASC, rowid ASC").all(featureId)) as NotificationRow[]
    return rows.map(toNotificationRecord)
  }

  // ---- change queue (design D4) ----

  getQueueSettings(projectDir: string): QueueSettings {
    const row = this.db.query("SELECT paused, parallelism, time_updated FROM change_queue WHERE project_dir = ?").get(projectDir) as
      | { paused: number; parallelism: number; time_updated: number }
      | null
    return row
      ? { projectDir, paused: row.paused !== 0, parallelism: row.parallelism, timeUpdated: row.time_updated }
      : { projectDir, paused: false, parallelism: 1, timeUpdated: null }
  }

  getQueue(projectDir: string): QueueSnapshot {
    const rows = this.db
      .query("SELECT * FROM change_queue_entry WHERE project_dir = ? ORDER BY position, rowid")
      .all(projectDir) as QueueEntryRow[]
    return { settings: this.getQueueSettings(projectDir), entries: rows.map(toQueueEntryRecord) }
  }

  getQueueEntry(id: string): QueueEntryRecord | null {
    const row = this.db.query("SELECT * FROM change_queue_entry WHERE id = ?").get(id) as QueueEntryRow | null
    return row ? toQueueEntryRecord(row) : null
  }

  /** Projects with at least one entry that is not `merged`/`removed`. */
  listQueuedProjects(): string[] {
    return (
      this.db
        .query("SELECT DISTINCT project_dir FROM change_queue_entry WHERE status NOT IN ('merged','removed') ORDER BY project_dir")
        .all() as Array<{ project_dir: string }>
    ).map(row => row.project_dir)
  }

  listStartingEntries(): QueueEntryRecord[] {
    return (
      this.db.query("SELECT * FROM change_queue_entry WHERE status = 'starting' ORDER BY claimed_at, rowid").all() as QueueEntryRow[]
    ).map(toQueueEntryRecord)
  }

  getQueueTransitions(entryId: string): QueueTransitionRecord[] {
    return (
      this.db.query("SELECT * FROM change_queue_transition WHERE entry_id = ? ORDER BY id").all(entryId) as Array<{
        id: number
        entry_id: string
        from_status: QueueEntryStatus | null
        to_status: QueueEntryStatus
        reason: string | null
        time: number
      }>
    ).map(row => ({
      id: row.id,
      entryId: row.entry_id,
      fromStatus: row.from_status,
      toStatus: row.to_status,
      reason: row.reason,
      time: row.time,
    }))
  }

  private logQueueTransition(entryId: string, from: QueueEntryStatus | null, to: QueueEntryStatus, reason: string | null, time: number): void {
    this.db.run(
      "INSERT INTO change_queue_transition (entry_id, from_status, to_status, reason, time) VALUES (?, ?, ?, ?, ?)",
      [entryId, from, to, reason, time],
    )
  }

  /**
   * Appends an entry at the end of the project's queue, `waiting` with the
   * given initial state (default: "not yet evaluated") or `blocked`. A second
   * live entry for the same change throws `ChangeQueueError("duplicate_entry")`;
   * `merged`/`removed` entries never conflict.
   */
  addEntry(projectDir: string, change: string, initial?: QueueEntryState): QueueEntryRecord {
    const now = this.clock.now()
    const id = randomUUID()
    if (initial !== undefined && initial.kind !== "waiting" && initial.kind !== "blocked") {
      throw new Error(`a new queue entry starts waiting or blocked, not ${initial.kind}`)
    }
    const state: QueueEntryState = initial ?? {
      kind: "waiting",
      why: "dependencies",
      waitingOn: [],
      reason: "queued; not yet evaluated",
    }
    const status = state.kind
    this.db.transaction(() => {
      const live = this.db
        .query("SELECT id FROM change_queue_entry WHERE project_dir = ? AND change = ? AND status NOT IN ('merged','removed')")
        .get(projectDir, change) as { id: string } | null
      if (live) throw new ChangeQueueError("duplicate_entry", `change "${change}" is already in the queue`, live.id)
      const last = this.db.query("SELECT MAX(position) AS position FROM change_queue_entry WHERE project_dir = ?").get(projectDir) as {
        position: number | null
      }
      this.db.run(
        `INSERT INTO change_queue_entry (id, project_dir, change, position, status, reason, state, time_created, time_updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, projectDir, change, (last.position ?? -1) + 1, status, state.reason, JSON.stringify(state), now, now],
      )
      this.logQueueTransition(id, null, status, state.reason, now)
    }).immediate()
    return this.getQueueEntry(id)!
  }

  /**
   * Marks an entry `removed`. Refused (typed result, nothing written) while
   * it is `starting`, or `running`/`escalated` with a linked feature that is
   * not terminal (`done`/`abandoned`; a feature row that cannot be found
   * counts as non-terminal): the operator must abandon the feature first.
   * The feature status is read in the same transaction as the write.
   */
  removeEntry(id: string): RemoveQueueEntryResult {
    const now = this.clock.now()
    return this.db.transaction((): RemoveQueueEntryResult => {
      const entry = this.getQueueEntry(id)
      if (!entry) return { removed: false, refusal: "not_found" }
      if (QUEUE_FINAL_STATUSES.has(entry.status)) return { removed: false, refusal: "final", entry }
      if (entry.status === "starting") return { removed: false, refusal: "started", entry }
      if (entry.status === "running" || entry.status === "escalated") {
        const feature =
          entry.featureId === null
            ? null
            : (this.db.query("SELECT status FROM feature WHERE id = ?").get(entry.featureId) as { status: FeatureStatus } | null)
        if (feature === null || (feature.status !== "done" && feature.status !== "abandoned")) {
          return { removed: false, refusal: "started", entry }
        }
      }
      this.db.run(
        `UPDATE change_queue_entry SET status = 'removed', reason = NULL, state = ?, claim_token = NULL, time_updated = ? WHERE id = ?`,
        [JSON.stringify({ kind: "removed" } satisfies QueueEntryState), now, id],
      )
      this.logQueueTransition(id, entry.status, "removed", "removed by operator", now)
      return { removed: true, entry: this.getQueueEntry(id)! }
    }).immediate()
  }

  /**
   * Reorders entries that have not started. `orderedIds` must be distinct
   * `waiting`/`blocked`/`invalid` entries of this project; they take the
   * positions they collectively occupy in the new order, everything else
   * (started and final entries, unlisted entries) keeps its position.
   * Anything else throws `ChangeQueueError("invalid_order")` and writes nothing.
   */
  reorder(projectDir: string, orderedIds: readonly string[]): void {
    const now = this.clock.now()
    this.db.transaction(() => {
      if (new Set(orderedIds).size !== orderedIds.length) {
        throw new ChangeQueueError("invalid_order", "order lists the same entry more than once")
      }
      const entries = orderedIds.map(id => {
        const entry = this.getQueueEntry(id)
        if (!entry || entry.projectDir !== projectDir) {
          throw new ChangeQueueError("invalid_order", `entry ${id} is not in this project's queue`, id)
        }
        if (!QUEUE_UNSTARTED_STATUSES.has(entry.status)) {
          throw new ChangeQueueError("invalid_order", `entry ${id} ("${entry.change}") is ${entry.status} and cannot be reordered`, id)
        }
        return entry
      })
      const positions = entries.map(entry => entry.position).sort((a, b) => a - b)
      for (const [index, id] of orderedIds.entries()) {
        this.db.run("UPDATE change_queue_entry SET position = ?, time_updated = ? WHERE id = ?", [positions[index]!, now, id])
      }
    }).immediate()
  }

  setQueueSettings(projectDir: string, patch: { paused?: boolean; parallelism?: number }): QueueSettings {
    if (patch.parallelism !== undefined && (!Number.isInteger(patch.parallelism) || patch.parallelism < 1)) {
      throw new ChangeQueueError("invalid_settings", "parallelism must be an integer of at least 1")
    }
    if (patch.paused !== undefined && typeof patch.paused !== "boolean") {
      throw new ChangeQueueError("invalid_settings", "paused must be a boolean")
    }
    if (patch.paused === undefined && patch.parallelism === undefined) return this.getQueueSettings(projectDir)
    const now = this.clock.now()
    this.db.transaction(() => {
      const current = this.getQueueSettings(projectDir)
      this.db.run(
        `INSERT INTO change_queue (project_dir, paused, parallelism, time_updated) VALUES (?, ?, ?, ?)
         ON CONFLICT(project_dir) DO UPDATE SET paused = excluded.paused, parallelism = excluded.parallelism, time_updated = excluded.time_updated`,
        [projectDir, (patch.paused ?? current.paused) ? 1 : 0, patch.parallelism ?? current.parallelism, now],
      )
    }).immediate()
    return this.getQueueSettings(projectDir)
  }

  /**
   * Persists the planner's next state (status, reason, state JSON) for each
   * entry of the project in one transaction, with one audit row per actual
   * status change. The planner's `starting` for an entry that is not yet
   * claimed is skipped — only `claimEntry` moves an entry into `starting` —
   * and entries that are `starting` or final are never moved by a plan, so a
   * claim or an operator action that landed after the plan was computed is
   * not overwritten. Unknown ids are ignored.
   */
  applyPlannedStates(projectDir: string, states: ReadonlyMap<string, QueueEntryState>): QueueStatusChange[] {
    const now = this.clock.now()
    const changes: QueueStatusChange[] = []
    this.db.transaction(() => {
      for (const [id, state] of states) {
        const entry = this.getQueueEntry(id)
        if (!entry || entry.projectDir !== projectDir) continue
        if (QUEUE_FINAL_STATUSES.has(entry.status)) continue
        if (state.kind === "starting" && entry.status !== "starting") continue
        if (entry.status === "starting" && state.kind !== "starting") continue
        const reason = stateReason(state)
        const serialized = JSON.stringify(state)
        if (state.kind === entry.status && reason === entry.reason && serialized === JSON.stringify(entry.state)) continue
        this.db.run("UPDATE change_queue_entry SET status = ?, reason = ?, state = ?, time_updated = ? WHERE id = ?", [
          state.kind,
          reason,
          serialized,
          now,
          id,
        ])
        if (state.kind !== entry.status) {
          this.logQueueTransition(id, entry.status, state.kind, reason, now)
          changes.push({ entryId: id, from: entry.status, to: state.kind })
        }
      }
    }).immediate()
    return changes
  }

  /** `waiting → starting`, only while the entry is currently `waiting`; false when it is not (or was claimed first). */
  claimEntry(id: string, token: string, now: number = this.clock.now()): boolean {
    const state: QueueEntryState = { kind: "starting", reason: "starting: claimed, feature not created yet" }
    return this.db.transaction(() => {
      const result = this.db.run(
        `UPDATE change_queue_entry SET status = 'starting', reason = ?, state = ?, claim_token = ?, claimed_at = ?, time_updated = ?
         WHERE id = ? AND status = 'waiting'`,
        [state.reason, JSON.stringify(state), token, now, now, id],
      )
      if (result.changes === 0) return false
      this.logQueueTransition(id, "waiting", "starting", state.reason, now)
      return true
    }).immediate() && (this.queueChanged(), true)
  }

  /** `starting → running`, only while the claim token matches. */
  linkEntry(id: string, token: string, featureId: string, now: number = this.clock.now()): boolean {
    const state: QueueEntryState = { kind: "running", reason: "feature running" }
    return this.db.transaction(() => {
      const result = this.db.run(
        `UPDATE change_queue_entry SET status = 'running', reason = ?, state = ?, feature_id = ?, claim_token = NULL, time_updated = ?
         WHERE id = ? AND status = 'starting' AND claim_token = ?`,
        [state.reason, JSON.stringify(state), featureId, now, id, token],
      )
      if (result.changes === 0) return false
      this.logQueueTransition(id, "starting", "running", `linked to feature ${featureId}`, now)
      return true
    }).immediate()
  }

  /**
   * `starting → invalid`, only while the claim token matches: parks a failed
   * start with its state/reason in one transaction (status, state JSON, cleared
   * claim and audit row together), so a crash can never leave a released but
   * not-yet-invalid entry that would be started again.
   */
  failClaim(id: string, token: string, state: QueueEntryState & { kind: "invalid" }, now: number = this.clock.now()): boolean {
    const changed = this.db.transaction(() => {
      const result = this.db.run(
        `UPDATE change_queue_entry SET status = 'invalid', reason = ?, state = ?, claim_token = NULL, claimed_at = NULL, time_updated = ?
         WHERE id = ? AND status = 'starting' AND claim_token = ?`,
        [state.reason, JSON.stringify(state), now, id, token],
      )
      if (result.changes === 0) return false
      this.logQueueTransition(id, "starting", "invalid", state.reason, now)
      return true
    }).immediate()
    if (changed) this.queueChanged()
    return changed
  }

  /** `starting → waiting`, only while the claim token matches; the next plan re-evaluates the entry. */
  releaseClaim(id: string, token: string, now: number = this.clock.now()): boolean {
    return this.db.transaction(() => {
      const result = this.db.run(
        `UPDATE change_queue_entry SET status = 'waiting', reason = 'claim released', state = NULL, claim_token = NULL, claimed_at = NULL, time_updated = ?
         WHERE id = ? AND status = 'starting' AND claim_token = ?`,
        [now, id, token],
      )
      if (result.changes === 0) return false
      this.logQueueTransition(id, "starting", "waiting", "claim released", now)
      return true
    }).immediate() && (this.queueChanged(), true)
  }

  /**
   * The earliest feature in `projectDir` created at/after `since` whose
   * start input names `change` (`change_slug` or `change`) and that no queue
   * entry is already linked to — how restart reconciliation finds the feature
   * a crashed start created.
   */
  findFeatureCreatedForChange(projectDir: string, change: string, since: number): string | null {
    const row = this.db
      .query(
        `SELECT id FROM feature
         WHERE project_dir = ? AND time_created >= ?
           AND (json_extract(state, '$.input.change_slug') = ? OR json_extract(state, '$.input.change') = ?)
           AND NOT EXISTS (SELECT 1 FROM change_queue_entry WHERE change_queue_entry.feature_id = feature.id)
         ORDER BY time_created, rowid LIMIT 1`,
      )
      .get(projectDir, since, change, change) as { id: string } | null
    return row ? row.id : null
  }
}

interface PreFenceEvidence {
  readonly sessionBound: boolean
  readonly promptLeftPrepared: boolean
  readonly pendingAnswerDelivery: boolean
  readonly [key: string]: unknown
}

interface HealingEpisodeRow {
  id: string
  feature_id: string
  job_id: string
  step_id: string
  fence_run_id: string
  classification: "no_effect" | "replay_safe"
  status: "scheduled" | "claimed" | "closed"
  consecutive_failures: number
  next_attempt_at: number
  delay_ms: number
  diagnostic: string | null
  closed_reason: string | null
  time_created: number
  time_updated: number
}

export interface HealingEpisodeRecord {
  readonly id: string
  readonly featureId: string
  readonly jobId: string
  readonly stepId: string
  readonly fenceRunId: string
  readonly classification: "no_effect" | "replay_safe"
  readonly status: "scheduled" | "claimed" | "closed"
  readonly consecutiveFailures: number
  readonly nextAttemptAt: number
  readonly delayMs: number
  readonly diagnostic: string | null
  readonly closedReason: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

function toHealingEpisodeRecord(row: HealingEpisodeRow): HealingEpisodeRecord {
  return {
    id: row.id, featureId: row.feature_id, jobId: row.job_id, stepId: row.step_id, fenceRunId: row.fence_run_id,
    classification: row.classification, status: row.status, consecutiveFailures: row.consecutive_failures,
    nextAttemptAt: row.next_attempt_at, delayMs: row.delay_ms, diagnostic: row.diagnostic, closedReason: row.closed_reason,
    createdAt: row.time_created, updatedAt: row.time_updated,
  }
}

interface AttentionRow {
  feature_id: string
  job_id: string
  step_id: string
  source: "healing" | "retry"
  consecutive_failures: number
  last_diagnostic: string | null
  next_attempt_at: number | null
  time_created: number
  time_updated: number
}

export interface AttentionRecord {
  readonly featureId: string
  readonly jobId: string
  readonly stepId: string
  readonly source: "healing" | "retry"
  readonly consecutiveFailures: number
  readonly lastDiagnostic: string | null
  readonly nextAttemptAt: number | null
  readonly since: number
  readonly updatedAt: number
}

export interface AttentionUpsert {
  readonly featureId: string
  readonly jobId: string
  readonly stepId: string
  readonly source: "healing" | "retry"
  readonly consecutiveFailures: number
  readonly lastDiagnostic: string | null
  readonly nextAttemptAt: number | null
}

function toAttentionRecord(row: AttentionRow): AttentionRecord {
  return {
    featureId: row.feature_id, jobId: row.job_id, stepId: row.step_id, source: row.source,
    consecutiveFailures: row.consecutive_failures, lastDiagnostic: row.last_diagnostic,
    nextAttemptAt: row.next_attempt_at, since: row.time_created, updatedAt: row.time_updated,
  }
}

export type NotificationKind = "attention" | "recovered" | "escalated" | "waiting_human" | "done" | "test"

export const NOTIFICATION_EVENT_KINDS = ["attention", "recovered", "escalated", "waiting_human", "done"] as const

export interface NotificationChannelConfig {
  readonly id: string
  /** Absent: every event kind. */
  readonly events?: readonly NotificationKind[]
}

export interface NotificationPayload {
  readonly kind: NotificationKind
  readonly featureId: string
  readonly title: string
  readonly slug: string
  readonly projectDir: string
  readonly at: number
  readonly targets?: readonly { readonly jobId: string; readonly stepId: string }[]
  readonly diagnostic?: string | null
  readonly consecutiveFailures?: number
  readonly nextAttemptAt?: number | null
  readonly [key: string]: unknown
}

interface NotificationRow {
  id: string
  feature_id: string
  kind: NotificationKind
  channel: string
  dedup_key: string
  payload: string
  status: "pending" | "claimed" | "sent" | "suppressed" | "failed"
  attempts: number
  next_attempt_at: number
  last_error: string | null
  time_created: number
  time_updated: number
  time_sent: number | null
}

export interface NotificationRecord {
  readonly id: string
  readonly featureId: string
  readonly kind: NotificationKind
  readonly channel: string
  readonly payload: NotificationPayload
  readonly status: "pending" | "claimed" | "sent" | "suppressed" | "failed"
  readonly attempts: number
  readonly nextAttemptAt: number
  readonly lastError: string | null
  readonly createdAt: number
  readonly sentAt: number | null
}

function toNotificationRecord(row: NotificationRow): NotificationRecord {
  return {
    id: row.id, featureId: row.feature_id, kind: row.kind, channel: row.channel,
    payload: JSON.parse(row.payload) as NotificationPayload, status: row.status, attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at, lastError: row.last_error, createdAt: row.time_created, sentAt: row.time_sent,
  }
}

function escalationReason(decisions: readonly Decision[]): string | null {
  const escalation = decisions.find((decision): decision is Extract<Decision, { kind: "escalate" }> => decision.kind === "escalate")
  return escalation?.reason ?? null
}
