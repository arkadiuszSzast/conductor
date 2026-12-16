import { resolveWorkflowInputs } from "@conductor/core"
import { resolveChangeInput } from "../../../plugins/openspec/change-start.ts"
import { validDecisionRequest, validScenario, type Decision, type Scenario } from "./correction-provider.ts"
import { canonical, type CorrectionTrust, type Signature } from "./correction-trust.ts"
import type { WorkflowSnapshot } from "./workflow-registry.ts"
import type { Store } from "./store.ts"
import type { CorrectionEnvironment } from "./correction.ts"

export interface AdmissionTarget {
  project: string
  queue: string
  change: string
  generation: string
  workflowDigest: string
  policyDigest: string
  inputs: Readonly<Record<string, unknown>>
}

export interface Admission {
  target: AdmissionTarget
  authorization: string
  expiresAt: number
  base: string
  tree: string
  title: string
  prompt: string
  scope: { reference: string; revision: number }
  delivery: Decision
  reserved: Scenario[]
}

export interface SignedAdmission { record: Admission; proof: Signature }

export interface AdmissionAuthority {
  dispatchLost(project: string, generation: string, owner: string): Promise<boolean>
  revokeClaim(project: string, queue: string, generation: string): Promise<boolean>
  exclusive<T>(project: string, work: () => Promise<T>): Promise<T>
  issue(target: AdmissionTarget): Promise<SignedAdmission | null>
  // Under the same lock as STOP and withdrawal. Read both approvals independently.
  current(record: Admission): Promise<boolean>
}

export async function recoverClaim(store: Store, authority: AdmissionAuthority, project: string, queue: string, generation: string) {
  return authority.exclusive(project, async () => {
    const entry = store.getQueueEntry(queue)
    if (entry?.projectDir !== project || entry.status !== "starting" || entry.claimToken !== generation ||
        store.startProtection(project) !== "protected" || await authority.revokeClaim(project, queue, generation) !== true) return false
    return store.releaseClaim(queue, generation)
  })
}

export async function admitQueued(store: Store, env: CorrectionEnvironment, authority: AdmissionAuthority,
  project: string, queue: string, change: string, generation: string) {
  return authority.exclusive(project, async () => {
    const workflow = env.workflow(project)
    if (workflow.state !== "valid" || workflow.snapshot.projectDir !== project) return null
    const snapshot = workflow.snapshot
    const loaded = env.providers.load(env.policyPath, snapshot)
    if (!loaded || !env.publisher) return null
    const expected = admissionTarget(snapshot, queue, change, generation, loaded.digest)
    if (!expected) return null
    const issued = await authority.issue(JSON.parse(canonical(expected)))
    if (!issued) return null
    const signed: SignedAdmission = JSON.parse(canonical(issued))
    if (!validAdmission(env.trust, expected, signed, env.now()) ||
        await authority.current(JSON.parse(canonical(signed.record))) !== true) return null
    return store.admit(signed, snapshot.workflow.name, loaded.policy.boundaries, () => {
      const live = env.workflow(project)
      return live.state === "valid" && live.snapshot === snapshot && !!env.providers.load(env.policyPath, snapshot, loaded.digest) &&
        validAdmission(env.trust, expected, signed, env.now())
    })
  })
}

export async function admissionFailure(store: Store, env: CorrectionEnvironment, authority: AdmissionAuthority,
  id: string, snapshot: WorkflowSnapshot) {
  const start = store.admission(id)
  const state = store.getFeature(id)
  if (!start || !state?.admitted || !!state.clarified !== !!store.clarification(id) ||
      !["pending", "claimed", "handled"].includes(start.dispatch)) return "contract_changed"
  const { target, delivery, title, prompt } = start.signed.record
  const entry = store.getQueueEntry(start.queue)
  // The queue marks the entry merged once the change reaches the default branch. Only a confirmed merge step allows that.
  const merged = entry?.status === "merged" && start.publication.some(b => b.operation === "merge" &&
    state.jobs[b.job]?.steps[b.step]?.status === "succeeded" && /^[a-f0-9]{40,64}$/.test(String(state.jobs[b.job]?.steps[b.step]?.outputs.merged_sha ?? "")))
  if (!entry || entry.featureId !== id || (entry.status !== "running" && !merged) || entry.projectDir !== state.projectDir ||
      state.projectDir !== snapshot.projectDir || delivery.request.feature !== id || state.title !== title ||
      state.description !== prompt || canonical(state.input) !== canonical(target.inputs) ||
      store.startProtection(state.projectDir) !== "protected") return "contract_changed"
  let approved: boolean
  try { approved = await authority.current(JSON.parse(canonical(start.signed.record))) === true } catch { return "authority_unavailable" }
  if (!approved) return "approval_withdrawn"
  const live = env.workflow(state.projectDir)
  const loaded = env.providers.load(env.policyPath, snapshot, target.policyDigest)
  if (!loaded || !env.publisher) return "authority_unavailable"
  const clarification = store.clarification(id)
  if (clarification) {
    const { decision } = clarification
    const known = new Set(delivery.request.scenarios.map(canonical))
    const open = new Set(start.signed.record.reserved.map(canonical))
    if (clarification.policyDigest !== target.policyDigest || clarification.workflowDigest !== target.workflowDigest ||
        canonical(clarification.publication) !== canonical(start.publication) || !validDecisionRequest(decision.request) ||
        !decision.request.scenarios.every(s => known.has(canonical(s)) && (decision.value === null ||
          (delivery.value === null && open.has(canonical(s))))) ||
        clarification.scenarioDigest !== store.deliveryGuard(id)?.scenarioDigest || decision.request.contract !== delivery.request.contract ||
        decision.request.feature !== id || decision.request.queue !== entry.id || decision.request.project !== state.projectDir) return "contract_changed"
    if (canonical(await env.providers.resolve(loaded.policy, decision.request, decision.value !== null)) !== canonical(decision)) return "approval_withdrawn"
  }
  const expected = admissionTarget(snapshot, entry.id, entry.change, start.generation, loaded.digest)
  const latest = env.workflow(state.projectDir)
  if (live.state !== "valid" || live.snapshot !== snapshot || latest.state !== "valid" || latest.snapshot !== snapshot ||
      !env.providers.load(env.policyPath, snapshot, target.policyDigest) || !expected || !validAdmission(env.trust, expected, start.signed) ||
      canonical(start.publication) !== canonical(loaded.policy.boundaries) ||
      store.correctionIdentity(id)?.recordedDigest !== snapshot.workflowDigest) return "contract_changed"
  return null
}

export function admissionTarget(snapshot: WorkflowSnapshot, queue: string, change: string, generation: string,
  policyDigest: string): AdmissionTarget | null {
  const supplied = resolveChangeInput(change, snapshot.workflow.inputs)
  const resolved = resolveWorkflowInputs(snapshot.workflow.inputs, supplied ?? {})
  if (!resolved.ok || !snapshot.workflowDigest || !/^[a-z0-9][a-z0-9_-]*$/.test(change)) return null
  return { project: snapshot.projectDir, queue, change, generation, workflowDigest: snapshot.workflowDigest,
    policyDigest, inputs: { ...resolved.inputs } }
}

const text = (value: unknown) => typeof value === "string" && value.trim().length > 0
const sha = (value: string) => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)

export function validAdmission(trust: CorrectionTrust, expected: AdmissionTarget, signed: SignedAdmission, now?: number): boolean {
  try {
    const { record, proof } = signed
    const { target, scope, delivery, reserved, expiresAt } = record
    const { request } = delivery
    if (now !== undefined && (!Number.isSafeInteger(now) || expiresAt <= now || expiresAt > now + 60000)) return false
    if (!Number.isSafeInteger(expiresAt) || canonical(target) !== canonical(expected) ||
        ![target.project, target.queue, target.change, target.generation, record.authorization, record.title,
          record.prompt, scope.reference, delivery.owner].every(text) || !sha(record.base) || !sha(record.tree) ||
        ![target.workflowDigest, target.policyDigest].every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)) ||
        !Number.isSafeInteger(scope.revision) || scope.revision < 1 || !validDecisionRequest(request) ||
        request.reference === scope.reference || request.project !== target.project || request.queue !== target.queue ||
        (delivery.value !== null && !text(delivery.value)) || !Array.isArray(reserved)) return false
    const scenarios = new Set(request.scenarios.map(canonical))
    return reserved.every(item => validScenario(item) && scenarios.delete(canonical(item))) &&
      trust.verifyDocument("admit", target.project, record, proof)
  } catch { return false }
}
