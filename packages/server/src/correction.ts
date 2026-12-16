import type { FeatureState } from "@conductor/core"
import { admissionFailure } from "./admission.ts"
import { canonical, contentDigest, CorrectionTrust, verifyWorkflow, type Signature } from "./correction-trust.ts"
import type { ActionHostExecuteResult } from "./action-host.ts"
import type { CorrectionProviders, DecisionRequest, Scenario } from "./correction-provider.ts"
import { validDecisionRequest, validScenario } from "./correction-provider.ts"
import type { Store } from "./store.ts"
import type { WorkflowStatus } from "./workflow-registry.ts"

export interface DeliveryProof {
  publication?: { reviewedHead: string; remoteHead: string | null; archiveMatches: true; base: string; pr: number | null }
  contract: string
  queue: string
  scenarios: Scenario[]
  reserved: Scenario[]
  launch?: Signature
  head: string
  clean: boolean
  remote: "absent" | "present" | "unknown"
  unpublished: boolean
  isolated: boolean
  stopped: boolean
}

export interface PublicationRequest {
  feature: string
  runId: string
  verifiedHead: string
  verifiedRemoteHead: string | null
  branch: string
  base: string
  operation: "push" | "create" | "merge"
  pr: number | null
  title?: string
  body?: string
  draft?: boolean
  method?: "merge" | "squash" | "rebase"
  resolveThreads?: boolean
  deleteBranch?: boolean
}

export interface CorrectionEnvironment {
  admissionAuthority?: import("./admission.ts").AdmissionAuthority
  publisher?: { publish(request: PublicationRequest): Promise<ActionHostExecuteResult> }
  termination?(target: Attempt): Promise<Termination | null>
  trust: CorrectionTrust
  providers: CorrectionProviders
  policyPath: string
  workflow(project: string): WorkflowStatus
  now(): number
  // The host must hold the execution and publication lock through commit.
  exclusive<T>(feature: string, work: () => Promise<T>): Promise<T>
  inspect(state: FeatureState): Promise<DeliveryProof | null>
  inspectMerged?(state: FeatureState, mergeCommit: string): Promise<DeliveryProof | null>
}

interface Attempt {
  feature: string
  runId: string
  attempt: number
  daemonGeneration: number
  processGeneration: number
}
interface Termination extends Attempt {
  groupStopped: true
  attemptStopped: true
  leaseClosed: true
  credentialsRevoked: true
  effects: "none"
}

// Only the ACP executor records group termination. An interrupt or an operator statement is insufficient.
export function acpTermination(store: Store): NonNullable<CorrectionEnvironment["termination"]> {
  return async target => {
    const binding = store.getRunnerBinding(target.runId)
    const fence = store.getFence(target.runId)
    const run = store.getRunById(target.runId)
    const evidence = fence?.evidence
    if (binding?.transport !== "acp" || binding.phase !== "fenced" || binding.daemonGeneration !== target.daemonGeneration ||
        binding.processGeneration !== target.processGeneration || run?.featureId !== target.feature || run.attempt !== target.attempt ||
        run.status !== "uncertain" || run.sessionId !== null || binding.remoteSessionId !== null ||
        fence?.resolvedAt !== null || fence.cleanupState !== "confirmed_terminated" ||
        evidence?.sessionBound !== false || evidence.promptLeftPrepared !== false || evidence.pendingAnswerDelivery !== false ||
        !store.attemptReleased(target.feature, target.runId)) return null
    return { ...target, attemptStopped: true, groupStopped: true, credentialsRevoked: true, leaseClosed: true, effects: "none" }
  }
}

type Refusal = "unauthorized" | "unsafe_state" | "stale_revision" | "scope_revision_required" | "workflow_unverified" | "decision_unverified"

export async function cleanup(store: Store, env: CorrectionEnvironment, feature: string, body: Record<string, unknown>): Promise<Refusal | "accepted"> {
  const identity = store.correctionIdentity(feature)
  if (!identity || !fields(body, "expiresAt payload proof requestId") || typeof body.requestId !== "string" ||
      !nonempty(body.requestId) || body.requestId.length > 128) return "unauthorized"
  const request = { operation: "cleanup" as const, project: identity.project, feature, requestId: body.requestId,
    expiresAt: body.expiresAt as number, payload: body.payload }
  const authorize = () => env.trust.authorize(request, body.proof as Signature, env.now(), "operator")
  const auth = authorize()
  if (!auth) return "unauthorized"
  try {
    const data = body.payload as { confirmed: boolean; revision: number; runId: string }
    if (!data || !fields(data, "confirmed revision runId") || data.confirmed !== true || !nonempty(data.runId)) return "unsafe_state"
    return await env.exclusive(feature, async () => {
      const current = store.correctionIdentity(feature)
      if (!current || data.revision !== current.revision) return "stale_revision"
      const run = store.getRunById(data.runId)
      const binding = store.getRunnerBinding(data.runId)
      if (!env.termination || current.state.status !== "paused" || run?.featureId !== feature || run.status !== "uncertain" ||
          binding?.phase !== "fenced" || store.getFence(data.runId)?.resolvedAt !== null) return "unsafe_state"
      const target = { feature, runId: data.runId, attempt: run.attempt, daemonGeneration: binding.daemonGeneration,
        processGeneration: binding.processGeneration }
      const result = await env.termination(target)
      if (!result || canonical(result) !== canonical({ ...target, attemptStopped: true, groupStopped: true,
        credentialsRevoked: true, leaseClosed: true, effects: "none" })) return "unsafe_state"
      if (authorize()?.caller !== auth.caller) return "unauthorized"
      return store.confirmStoppedAttempt(target, data.revision, auth.caller, request.requestId) ? "accepted" : "unsafe_state"
    })
  } catch { return "unsafe_state" }
}

interface Payload {
  revision: number
  head: string
  decision: DecisionRequest
}

const nonempty = (v: unknown) => typeof v === "string" && v.trim().length > 0
const fields = (v: object, names: string) => Object.keys(v).sort().join(" ") === names

export function scenarioDigest({ scenarios, reserved }: DeliveryProof) {
  return contentDigest({ scenarios, reserved })
}

function valid(input: Payload, project: string, feature: string) {
  const { revision, head, decision: d } = input
  return fields(input, "decision head revision") && Number.isSafeInteger(revision) && revision >= 0 &&
    typeof head === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) &&
    validDecisionRequest(d) && d.feature === feature && d.project === project
}

export async function correct(store: Store, env: CorrectionEnvironment, feature: string, body: Record<string, unknown>): Promise<Refusal | ReturnType<Store["acceptCorrection"]>["status"]> {
  const initial = store.correctionIdentity(feature)
  if (!initial || !fields(body, "expiresAt payload proof requestId") || typeof body.requestId !== "string" ||
      !nonempty(body.requestId) || body.requestId.length > 128) return "unauthorized"
  const { project } = initial
  const payload = body.payload as Payload
  const request = { operation: "correct" as const, project, feature, requestId: body.requestId, expiresAt: body.expiresAt as number, payload }
  const authorize = () => env.trust.authorize(request, body.proof as Signature, env.now(), "operator")
  const auth = authorize()
  if (!auth) return "unauthorized"
  try {
    if (!payload || !valid(payload, project, feature)) return "scope_revision_required"
    const apply = () => env.exclusive(feature, async (): Promise<Refusal | ReturnType<Store["acceptCorrection"]>["status"]> => {
      if (authorize()?.caller !== auth.caller) return "unauthorized"
      const identity = { ...auth, requestId: request.requestId }
      const replay = store.correctionReplay(feature, identity)
      if (replay) return replay.status
      const current = store.correctionIdentity(feature)
      if (!current || current.revision !== payload.revision) return "stale_revision"
      if (current.state.status !== "paused" || current.state.pr !== null || !current.state.worktree || !current.state.branch) return "unsafe_state"
      const workflow = env.workflow(project)
      if (workflow.state !== "valid") return "workflow_unverified"
      const { snapshot } = workflow
      const loaded = env.providers.load(env.policyPath, snapshot)
      if (!loaded || snapshot.projectDir !== project) return "workflow_unverified"
      const { policy, digest } = loaded
      const proof = await env.inspect(current.state)
      if (!proof || proof.clean !== true || proof.unpublished !== true || proof.isolated !== true || proof.stopped !== true ||
          proof.remote !== "absent" || proof.head !== payload.head) return "unsafe_state"
      const observed = canonical(proof)
      if (!verifyWorkflow(env.trust, current, snapshot.workflowDigest, policy.workflowDigest, proof.launch)) return "workflow_unverified"
      const d = payload.decision
      if (proof.queue !== d.queue || proof.contract !== d.contract) return "decision_unverified"
      const known = new Set(proof.scenarios.map(canonical))
      if (!proof.scenarios.every(validScenario) || known.size !== proof.scenarios.length ||
          d.scenarios.some(s => !known.has(canonical(s)))) return "scope_revision_required"
      const reserved = new Set(proof.reserved.map(canonical))
      if (reserved.size !== proof.reserved.length || [...reserved].some(id => !known.has(id))) return "scope_revision_required"
      const count = d.scenarios.filter(s => reserved.has(canonical(s))).length
      if (count && count !== d.scenarios.length) return "scope_revision_required"
      const decision = await env.providers.resolve(policy, d, count > 0)
      if (!decision) return "decision_unverified"
      const latestProof = await env.inspect(current.state)
      if (!latestProof || canonical(latestProof) !== observed) return "unsafe_state"
      if (canonical(await env.providers.resolve(policy, d, count > 0)) !== canonical(decision)) return "decision_unverified"
      if (canonical(latestProof) !== observed) return "unsafe_state"
      if (current.state.admitted) {
        const authority = env.admissionAuthority
        if (!authority || await admissionFailure(store, env, authority, feature, snapshot)) return "decision_unverified"
        const start = store.admission(feature)!.signed.record
        if (start.delivery.request.contract !== d.contract || scenarioDigest(proof) !== store.deliveryGuard(feature)?.scenarioDigest ||
            (decision.value !== null && start.delivery.value !== null)) return "scope_revision_required"
      }
      const latest = env.workflow(project)
      if (latest.state !== "valid" || latest.snapshot !== snapshot || !env.providers.load(env.policyPath, snapshot, digest) ||
          !verifyWorkflow(env.trust, current, snapshot.workflowDigest, policy.workflowDigest, proof.launch)) return "workflow_unverified"
      if (authorize()?.caller !== auth.caller) return "unauthorized"
      return store.acceptCorrection(snapshot.workflow, { ...identity, decision, head: payload.head, revision: payload.revision,
        scenarioDigest: scenarioDigest(proof),
        roots: policy.restart, publication: policy.boundaries, policyDigest: digest, workflowDigest: policy.workflowDigest }).status
    })
    if (!initial.state.admitted) return await apply()
    return env.admissionAuthority ? await env.admissionAuthority.exclusive(project, apply) : "decision_unverified"
  } catch { return "unsafe_state" }
}
