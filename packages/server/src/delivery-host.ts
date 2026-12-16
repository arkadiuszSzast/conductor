import { isAbsolute } from "node:path"
import { realpathSync } from "node:fs"
import type { FeatureState } from "@conductor/core"
import type { ActionHostExecuteResult } from "./action-host.ts"
import type { Admission, AdmissionAuthority, AdmissionTarget, SignedAdmission } from "./admission.ts"
import { correctionLock } from "./correction-lock.ts"
import { CorrectionProviders, ProviderClient } from "./correction-provider.ts"
import { canonical, CorrectionTrust } from "./correction-trust.ts"
import type { CorrectionEnvironment, DeliveryProof, PublicationRequest } from "./correction.ts"
import { HostChannel } from "./host-channel.ts"
import type { ProcessRunner } from "./ports.ts"
import type { Store } from "./store.ts"
import type { WorkflowRegistry } from "./workflow-registry.ts"

export interface DeliveryHostConfig {
  readonly keys: string
  readonly policy: string
  readonly providerClient: { readonly path: string; readonly digest: string }
  readonly hostClient: { readonly path: string; readonly digest: string }
  readonly signers: { readonly authority: string; readonly executor: string; readonly inspector: string; readonly publisher: string }
  readonly locks: string
  /** Every project, worktree, state and runner home directory. Trusted files never live below them. */
  readonly excluded: readonly string[]
  readonly lockWaitMs?: number
}

const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const bool = (value: unknown) => value === true
const absolute = (path: unknown): path is string => typeof path === "string" && isAbsolute(path)

export function validDeliveryHostConfig(value: unknown): value is DeliveryHostConfig {
  const c = value as DeliveryHostConfig
  return !!c && [c.keys, c.policy, c.locks, c.providerClient?.path, c.hostClient?.path].every(absolute) &&
    [c.providerClient.digest, c.hostClient.digest].every(d => typeof d === "string" && /^[a-f0-9]{64}$/.test(d)) &&
    !!c.signers && ["authority", "executor", "inspector", "publisher"].every(role =>
      typeof (c.signers as Record<string, unknown>)[role] === "string") &&
    new Set(Object.values(c.signers)).size === 4 && Array.isArray(c.excluded) && c.excluded.every(absolute) &&
    c.providerClient.path !== c.hostClient.path
}

// Production composition for protected delivery. Every external fact arrives as a
// reply signed by its own role service; the daemon holds no signing key and no
// publication credential. The host still needs a target-host review before use.
export function deliveryHost(config: DeliveryHostConfig, process: ProcessRunner, now: () => number = Date.now) {
  if (!validDeliveryHostConfig(config)) throw new Error("Invalid delivery host configuration")
  if (!globalThis.process.geteuid || globalThis.process.geteuid() === 0) throw new Error("Protected delivery refuses a root daemon")
  const excluded = config.excluded.map(path => { try { return realpathSync(path) } catch { return path } })
  return (registry: WorkflowRegistry, store: Store): CorrectionEnvironment => {
    const trust = new CorrectionTrust(config.keys, excluded)
    return composeDelivery(registry, store, { trust, policy: config.policy, now,
      channel: new HostChannel(trust, process, config.hostClient, config.signers),
      providers: new CorrectionProviders(trust, new ProviderClient(trust, process, config.providerClient), excluded, true),
      lock: correctionLock(config.locks, config.lockWaitMs ?? 0) })
  }
}

export interface DeliveryParts {
  trust: CorrectionTrust
  policy: string
  channel: Pick<HostChannel, "call">
  providers: CorrectionProviders
  lock: CorrectionEnvironment["exclusive"]
  now(): number
}

// Tests supply fixture trust; production reaches this only through deliveryHost.
export function composeDelivery(registry: WorkflowRegistry, store: Store, parts: DeliveryParts): CorrectionEnvironment {
    const { trust, channel, providers, lock, now } = parts
    const projectOf = (feature: string) => store.getFeature(feature)?.projectDir ?? null
    const ask = async (role: Parameters<HostChannel["call"]>[0], project: string, request: unknown) => {
      try { return await channel.call(role, project, request) } catch { return null }
    }
    const authority: AdmissionAuthority = {
      exclusive: (project, work) => lock(`project:${project}`, work),
      async issue(target: AdmissionTarget) {
        const reply = await ask("authority", target.project, { kind: "issue", target }) as SignedAdmission | null
        return reply && typeof reply === "object" ? reply : null
      },
      async current(record: Admission) {
        return bool(await ask("authority", record.target.project, { kind: "current", record }))
      },
      async revokeClaim(project, queue, generation) {
        return bool(await ask("authority", project, { kind: "revokeClaim", queue, generation }))
      },
      async dispatchLost(project, generation, owner) {
        return bool(await ask("authority", project, { kind: "dispatchLost", generation, owner }))
      },
    }
    const proof = (value: unknown): DeliveryProof | null => {
      const p = value as DeliveryProof | null
      return p && typeof p === "object" && typeof p.head === "string" && sha.test(p.head) &&
        ["absent", "present", "unknown"].includes(p.remote) ? p : null
    }
    const snapshotOf = (state: FeatureState) => ({ id: state.id, projectDir: state.projectDir, branch: state.branch,
      worktree: state.worktree, pr: state.pr, status: state.status })
    return {
      admissionAuthority: authority,
      trust, providers, policyPath: parts.policy, now,
      workflow: path => registry.getStatus(path),
      exclusive: (feature, work) => lock(`feature:${feature}`, work),
      // The inspector reads verified objects in its own mirror; it never trusts the worktree's .git metadata.
      inspect: async state => proof(await ask("inspector", state.projectDir, { kind: "inspect", state: snapshotOf(state) })),
      inspectMerged: async (state, mergeCommit) => sha.test(mergeCommit)
        ? proof(await ask("inspector", state.projectDir, { kind: "merged", state: snapshotOf(state), mergeCommit }))
        : null,
      termination: async target => {
        const project = projectOf(target.feature)
        if (!project) return null
        const reply = await ask("executor", project, { kind: "termination", target }) as Record<string, unknown> | null
        const expected = { ...target, attemptStopped: true, groupStopped: true, credentialsRevoked: true, leaseClosed: true, effects: "none" }
        return reply && canonical(reply) === canonical(expected) ? expected as never : null
      },
      publisher: {
        async publish(request: PublicationRequest): Promise<ActionHostExecuteResult> {
          const project = projectOf(request.feature)
          const reply = project ? await ask("publisher", project, { kind: "publish", request }) as ActionHostExecuteResult | null : null
          return reply && typeof reply === "object" && (reply.ok === true || reply.ok === false) ? reply
            : { ok: false, error: "Cannot confirm publication." }
        },
      },
    }
}
