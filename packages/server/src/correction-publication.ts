import { randomUUID } from "node:crypto"
import { admissionFailure } from "./admission.ts"
import type { ActionRunContext, PipelineEvent } from "@conductor/core"
import type { ActionHostExecuteResult } from "./action-host.ts"
import { scenarioDigest, type CorrectionEnvironment, type PublicationRequest } from "./correction.ts"
import { canonical } from "./correction-trust.ts"
import type { Store } from "./store.ts"
import { actionBindingsForReconciler, type ResolvedActionBinding } from "./workflow-reservation.ts"

export async function publishCorrected(store: Store, env: CorrectionEnvironment, runId: string,
  binding: ResolvedActionBinding, ctx: ActionRunContext): Promise<ActionHostExecuteResult | null |
    { ok: "repair"; revision: number; event: Extract<PipelineEvent, { kind: "publication.failed_check" }> }> {
  const { featureId, jobId, stepId, inputs } = ctx
  const authority = env.admissionAuthority
  const publish = async () => {
    const receipt = store.deliveryGuard(featureId)
    const current = store.correctionIdentity(featureId)
    const publisher = env.publisher
    if (!publisher || !current || !receipt || !(current.state.admitted || current.state.clarified) || current.state.status !== "running" ||
        current.state.jobs[jobId]?.currentStep !== stepId || current.state.worktree !== ctx.workdir ||
        store.getActiveRunForStep(featureId, jobId, stepId)?.id !== runId) return null
    const { state, project, revision } = current
    const { decision, policyDigest, workflowDigest } = receipt
    const workflow = env.workflow(project)
    if (workflow.state !== "valid" || workflow.snapshot.workflowDigest !== workflowDigest || current.recordedDigest !== workflowDigest ||
        actionBindingsForReconciler(workflow.snapshot.actionBindings).get(jobId, stepId) !== binding) return null
    const loaded = env.providers.load(env.policyPath, workflow.snapshot, policyDigest)
    const boundary = loaded?.policy.boundaries.find(b => b.job === jobId && b.step === stepId)
    if (!loaded || !boundary) return null
    const proof = await env.inspect(state)
    const target = proof?.publication
    if (!proof || !target || !state.branch || proof.clean !== true || proof.isolated !== true || proof.stopped !== true ||
        !["present", "absent"].includes(proof.remote) || proof.unpublished !== (proof.remote === "absent") ||
        target.archiveMatches !== true || target.reviewedHead !== proof.head ||
        typeof target.base !== "string" || !/^[\w][\w./-]*$/.test(target.base) || target.base === state.branch ||
        (target.pr !== null && (!Number.isSafeInteger(target.pr) || target.pr < 1)) ||
        proof.contract !== decision.request.contract || proof.queue !== decision.request.queue ||
        scenarioDigest(proof) !== receipt.scenarioDigest) return null
    const observed = canonical(proof)
    if (boundary.operation === "push") {
      if (inputs.branch !== state.branch || (inputs.remote ?? "origin") !== "origin") return null
      if (proof.remote === "absent") {
        if (target.remoteHead !== null || state.pr !== null || target.pr !== null) return null
      } else if (typeof target.remoteHead !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(target.remoteHead) ||
          target.pr !== state.pr) return null
    } else {
      if (proof.remote !== "present" || proof.unpublished !== false || target.remoteHead !== proof.head) return null
      if (boundary.operation === "create" && (state.pr !== null || target.pr !== null || inputs.head !== state.branch || (inputs.base ?? "main") !== target.base)) return null
      if (boundary.operation === "merge" && (!target.pr || target.pr !== state.pr || Number(inputs.pr) !== target.pr)) return null
    }
    // The publication service owns its repository. Never send the runner's directory or environment.
    const request: PublicationRequest = { feature: featureId, runId, verifiedHead: proof.head,
      verifiedRemoteHead: target.remoteHead, branch: state.branch, base: target.base, pr: target.pr, operation: boundary.operation }
    if (boundary.operation === "create") {
      if (typeof inputs.title !== "string" || typeof (inputs.body ?? "") !== "string" || typeof (inputs.draft ?? false) !== "boolean") return null
      request.title = inputs.title
      request.body = String(inputs.body ?? "")
      request.draft = inputs.draft === true
    }
    if (boundary.operation === "merge") {
      const method = inputs.method ?? "squash"
      if (method !== "squash" && method !== "merge" && method !== "rebase") return null
      if (typeof (inputs.resolve_threads ?? true) !== "boolean" || typeof (inputs.delete_branch ?? true) !== "boolean") return null
      request.method = method
      request.resolveThreads = inputs.resolve_threads !== false
      request.deleteBranch = inputs.delete_branch !== false
    }
    const check = async () => {
      if (!state.admitted) return canonical(await env.providers.resolve(loaded.policy, decision.request, decision.value !== null)) === canonical(decision)
      const failure = authority ? await admissionFailure(store, env, authority, featureId, workflow.snapshot) : "authority_unavailable"
      if (failure) store.stopPublication(featureId, runId, revision, failure)
      return !failure
    }
    if (!await check()) return null
    const verification = randomUUID()
    const evidence = await env.providers.evaluate(loaded.policy, { version: 1, runId: verification, candidate: proof.head,
      decision, scenarios: proof.scenarios })
    if (!evidence) return null
    const latest = await env.inspect(state)
    if (!latest || canonical(latest) !== observed || !await check()) return null
    const registered = env.workflow(project)
    if (canonical(latest) !== observed || registered.state !== "valid" || registered.snapshot !== workflow.snapshot ||
        !env.providers.load(env.policyPath, registered.snapshot, policyDigest) ||
        !store.recordPublicationEvidence(featureId, revision, runId, verification, proof.head, evidence.records)) return null
    if (evidence.failed.length) {
      const gate = loaded.policy.repair
      if (!gate || boundary.operation !== "push" || proof.remote !== "absent" || !proof.unpublished || state.pr !== null) return null
      return { ok: "repair" as const, revision, event: { kind: "publication.failed_check" as const, jobId, stepId, gate,
        reason: `Fix these failed scenarios without changing the approved contract: ${canonical(evidence.failed)}` } }
    }
    const result = await publisher.publish(request)
    if (result.ok !== true) return null
    if (request.operation === "push" && result.outputs.sha !== proof.head) return null
    if (request.operation === "create" && (!Number.isSafeInteger(result.outputs.number) || Number(result.outputs.number) < 1)) return null
    if (request.operation === "merge" && (typeof result.outputs.merged_sha !== "string" ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.outputs.merged_sha))) return null
    return result
  }
  const state = store.getFeature(featureId)
  if (!state?.admitted) return env.exclusive(featureId, publish)
  if (!authority) return null
  return authority.exclusive(state.projectDir, () => env.exclusive(featureId, publish))
}
