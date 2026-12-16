import { createHash, randomUUID, sign, type KeyObject } from "node:crypto"
import { dirname } from "node:path"
import { buildActionRegistry, resolveAction } from "@conductor/core"
import type { ProcessExecResult, ProcessRunner } from "./ports.ts"
import { canonical, contentDigest, CorrectionTrust, type Signature } from "./correction-trust.ts"
import type { WorkflowSnapshot } from "./workflow-registry.ts"

interface Provider { path: string; digest: string; timeoutMs: number; signer?: string }
type Role = "decision" | "evidence"

export interface ProviderExecutor {
  invoke(role: Role, provider: Readonly<Provider>, stdin: string, nonce: string): Promise<ProcessExecResult>
}

// The service signs the program output with a key the daemon cannot read.
export interface ServiceSigner { keyId: string; key: KeyObject }
interface SignedOutput { version: 1; role: Role; project: string; requestDigest: string; nonce: string; output: string }

const projectOf = (role: Role, input: any): string => role === "decision" ? input.project : input.decision.request.project

// Run in a single-role service, never in the daemon. Only the service selects the program.
export class ProviderService {
  constructor(private readonly role: Role, private readonly installed: Readonly<Provider>,
    private readonly trust: CorrectionTrust, private readonly process: ProcessRunner,
    private readonly signer?: ServiceSigner) {}

  async handle(role: string, digest: string, stdin: string, nonce = ""): Promise<ProcessExecResult> {
    const installed = this.installed
    if (role !== this.role || digest !== installed.digest || Buffer.byteLength(stdin) > 1024 * 1024 ||
        (this.signer !== undefined && !/^[0-9a-f-]{36}$/.test(nonce)) ||
        !Number.isSafeInteger(installed.timeoutMs) || installed.timeoutMs < 1 || installed.timeoutMs > 300000 ||
        hash(this.trust.read(installed.path)) !== digest) throw new Error("Unverified provider request")
    const input = JSON.parse(stdin)
    if (canonical(input) !== stdin || !(this.role === "decision" ? validDecisionRequest(input) : validEvidenceRequest(input))) {
      throw new Error("Invalid provider request")
    }
    const result = await this.process.exec([installed.path], { cwd: dirname(installed.path), exactEnv: true,
      env: { LANG: "C" }, stdin, timeoutMs: installed.timeoutMs })
    if (!this.signer || result.code !== 0) return result
    const document: SignedOutput = { version: 1, role: this.role, project: projectOf(this.role, input),
      requestDigest: hash(Buffer.from(stdin)), nonce, output: result.stdout }
    const message = canonical(["conductor/v1", this.role, document.project, this.signer.keyId, document])
    const proof = { keyId: this.signer.keyId, signature: sign(null, Buffer.from(message), this.signer.key).toString("base64") }
    return { ...result, stdout: canonical({ document, proof }), output: "" }
  }
}

// The daemon runs only the fixed client. The service must match the role and
// digest to its own installed program. It never receives an executable path.
export class ProviderClient implements ProviderExecutor {
  constructor(private readonly trust: CorrectionTrust, private readonly process: ProcessRunner,
    private readonly client: { path: string; digest: string }) {}

  async invoke(role: Role, provider: Readonly<Provider>, stdin: string, nonce: string) {
    const { path, digest } = this.client
    if (path === provider.path || hash(this.trust.read(path)) !== digest) throw new Error("Unverified provider client")
    return this.process.exec([path, role, provider.digest, nonce], { cwd: dirname(path), exactEnv: true,
      env: { LANG: "C" }, stdin, timeoutMs: provider.timeoutMs })
  }
}
interface Policy {
  repair?: { job: string; step: string; outcome: string }
  version: 1
  project: string
  workflowDigest: string
  restart: string[]
  approvals: { owner: true; votes: string[] }
  boundaries: { job: string; step: string; operation: "push" | "merge" | "create" }[]
  decision: Provider
  evidence: Provider
}
export interface Scenario { path: string; requirement: string; scenario: string }
export interface DecisionRequest {
  version: 1
  project: string
  feature: string
  queue: string
  contract: string
  scenarios: Scenario[]
  reference: string
  revision: number
}
export interface Decision {
  request: DecisionRequest
  owner: string
  value: string | null
}
export interface EvidenceRequest {
  version: 1
  runId: string
  candidate: string
  decision: Decision
  scenarios: Scenario[]
}

const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const unique = (values: string[]) => Array.isArray(values) && values.length > 0 && values.every(text) && new Set(values).size === values.length
const actions = { push: "git/push", merge: "github/pr-merge", create: "github/pr-create" }

function exact(value: object, keys: string) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    canonical(Object.keys(value).sort()) === canonical(keys.split(" "))
}

export function validScenario(s: Scenario) {
  return exact(s, "path requirement scenario") && [s.path, s.requirement, s.scenario].every(text)
}

function validScenarios(items: Scenario[]) {
  return Array.isArray(items) && items.every(validScenario) && unique(items.map(canonical))
}

export function validDecisionRequest(d: DecisionRequest) {
  return exact(d, "contract feature project queue reference revision scenarios version") && d.version === 1 &&
    [d.feature, d.project, d.queue, d.reference].every(text) && Number.isSafeInteger(d.revision) && d.revision > 0 &&
    text(d.contract) && /^[a-f0-9]{64}$/.test(d.contract) && validScenarios(d.scenarios)
}

function validEvidenceRequest(input: EvidenceRequest) {
  if (!exact(input, "candidate decision runId scenarios version") || input.version !== 1 || !text(input.runId) ||
      !text(input.candidate) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.candidate) || !validScenarios(input.scenarios)) return false
  const d = input.decision
  const known = new Set(input.scenarios.map(canonical))
  return exact(d, "owner request value") && text(d.owner) && (d.value === null || text(d.value)) &&
    validDecisionRequest(d.request) && d.request.scenarios.every(s => known.has(canonical(s)))
}

function covered(policy: Policy, snapshot: WorkflowSnapshot): boolean {
  const declared = new Set<string>()
  for (const [job, definition] of Object.entries(snapshot.workflow.jobs)) {
    for (const step of definition.steps) {
      if (step.type !== "action") continue
      const key = JSON.stringify([job, step.id])
      const binding = snapshot.actionBindings[key]
      if (!binding || declared.has(key) || binding.jobId !== job || binding.stepId !== step.id || binding.uses !== step.uses) return false
      const resolved = resolveAction(step.uses, buildActionRegistry([binding]))
      if (!resolved.ok || resolved.digest !== binding.digest) return false
      declared.add(key)
    }
  }
  if (declared.size !== Object.keys(snapshot.actionBindings).length) return false
  for (const { manifest } of Object.values(snapshot.actionBindings)) {
    const publishes = Object.values(actions).includes(manifest.name)
    if (manifest.run.kind !== "inprocess") return false
    if ((publishes || Object.values(actions).includes(manifest.run.handler)) && manifest.run.handler !== manifest.name) return false
  }
  const expected = Object.values(snapshot.actionBindings).flatMap(binding => {
    const operation = Object.entries(actions).find(([, name]) => name === binding.manifest.name)?.[0]
    return operation ? [canonical({ job: binding.jobId, step: binding.stepId, operation })] : []
  })
  return expected.length > 0 && Array.isArray(policy.boundaries) &&
    canonical(expected.sort()) === canonical(policy.boundaries.map(canonical).sort())
}

export class CorrectionProviders {
  constructor(private readonly trust: CorrectionTrust, private readonly executor: ProviderExecutor,
    private readonly excluded: readonly string[], private readonly signed = false) {}

  private checkProvider(provider: Provider) {
    if (!Number.isSafeInteger(provider.timeoutMs) || provider.timeoutMs < 1 || provider.timeoutMs > 300000 ||
        (this.signed && (typeof provider.signer !== "string" || !provider.signer.trim())) ||
        hash(this.trust.read(provider.path, this.excluded)) !== provider.digest) throw new Error("Unverified provider")
  }

  load(path: string, snapshot: WorkflowSnapshot, pinned?: string): { policy: Policy; digest: string } | null {
    try {
      const { policy, proof } = JSON.parse(this.trust.read(path, this.excluded).toString("utf8")) as {
        policy: Policy; proof: import("./correction-trust.ts").Signature
      }
      const digest = contentDigest(policy)
      if (policy.repair !== undefined) {
        const { job, step, outcome } = policy.repair
        const gate = snapshot.workflow.jobs[job]?.steps.find(s => s.id === step)
        const route = gate?.outcomes[outcome]
        if (!gate || gate.type === "human" || route?.kind !== "rerun" || route.target.scope !== "jobs") return null
      }
      if (policy.version !== 1 || policy.project !== snapshot.projectDir || !snapshot.workflowDigest ||
          policy.workflowDigest !== snapshot.workflowDigest || (pinned !== undefined && pinned !== digest) ||
          !this.trust.verifyDocument("policy", policy.project, policy, proof) || !unique(policy.restart) ||
          !policy.restart.every(id => Object.hasOwn(snapshot.workflow.jobs, id)) || policy.approvals.owner !== true ||
          !unique(policy.approvals.votes) || !covered(policy, snapshot) || policy.decision.path === policy.evidence.path) return null
      this.checkProvider(policy.decision)
      this.checkProvider(policy.evidence)
      return { policy, digest }
    } catch { return null }
  }

  private async invoke(role: Role, provider: Provider, request: DecisionRequest | EvidenceRequest) {
    this.checkProvider(provider)
    const stdin = canonical(request)
    if (Buffer.byteLength(stdin) > 1024 * 1024) return null
    const nonce = randomUUID()
    const result = await this.executor.invoke(role, provider, stdin, nonce)
    // A clipped response can end in valid JSON. Refuse the capture limit itself.
    if (result.code !== 0 || Buffer.byteLength(result.stdout) >= 256 * 1024 || result.stdout.includes("\ufffd")) return null
    if (provider.signer === undefined) return JSON.parse(result.stdout)
    const { document, proof } = JSON.parse(result.stdout) as { document: SignedOutput; proof: Signature }
    if (!exact(document, "nonce output project requestDigest role version") || document.version !== 1 || document.role !== role ||
        document.nonce !== nonce || document.requestDigest !== hash(Buffer.from(stdin)) ||
        document.project !== projectOf(role, request) || typeof document.output !== "string" || proof?.keyId !== provider.signer ||
        !this.trust.verifyDocument(role, document.project, document, proof)) return null
    return JSON.parse(document.output)
  }

  async resolve(policy: Policy, request: DecisionRequest, reserved: boolean): Promise<Decision | null> {
    try {
      if (!validDecisionRequest(request) || request.project !== policy.project) return null
      const response = await this.invoke("decision", policy.decision, request)
      if (response.version !== 1 || canonical(request) !== canonical(response.request) || response.accepted !== true ||
          response.human !== true || !text(response.owner) || canonical(response.votes) !== canonical(policy.approvals.votes) ||
          (reserved ? !text(response.value) : response.value !== null)) return null
      return { request, owner: response.owner, value: response.value }
    } catch { return null }
  }

  async verify(policy: Policy, request: EvidenceRequest): Promise<string[] | null> {
    const result = await this.evaluate(policy, request)
    return result?.failed.length === 0 ? result.records : null
  }

  async evaluate(policy: Policy, request: EvidenceRequest) {
    try {
      const { feature, contract, revision, scenarios, project } = request.decision.request
      if (project !== policy.project || !validEvidenceRequest(request)) return null
      const remaining = new Set(request.scenarios.map(canonical))
      const clarified = new Set(scenarios.map(canonical))
      const result = await this.invoke("evidence", policy.evidence, request)
      if (result.version !== 1 || !Array.isArray(result.results)) return null
      const records: string[] = []
      const failed: Scenario[] = []
      for (const row of result.results) {
        const id = canonical(row.scenario)
        if (!remaining.delete(id) || row.feature !== feature || row.contract !== contract || row.revision !== revision ||
            row.candidate !== request.candidate || row.runId !== request.runId || !text(row.assertion) || !["pass", "fail"].includes(row.outcome) ||
            (clarified.has(id) && row.value !== request.decision.value) || !text(row.artifact)) return null
        const { artifact, ...record } = row
        const bytes = Buffer.from(artifact, "base64")
        if (!bytes.length || bytes.toString("base64") !== artifact || hash(bytes) !== row.digest) return null
        records.push(canonical(record))
        if (row.outcome === "fail") failed.push(row.scenario)
      }
      return remaining.size ? null : { records, failed }
    } catch { return null }
  }
}
