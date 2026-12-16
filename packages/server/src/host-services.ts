import { randomUUID } from "node:crypto"
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { DeliveryProof, PublicationRequest } from "./correction.ts"
import type { ProcessRunner } from "./ports.ts"
import { privateDirectory } from "./correction-trust.ts"

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const ref = /^[\w][\w./-]*$/

// Fixed Git invocation for trusted object stores: no config discovery, hooks,
// filters, replacement objects or network protocols.
export function trustedGit(process: ProcessRunner, gitDir: string) {
  const env = { PATH: "/usr/bin:/bin", HOME: "/dev/null", LANG: "C", GIT_DIR: gitDir, GIT_CEILING_DIRECTORIES: gitDir,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0",
    GIT_ATTR_NOSYSTEM: "1" }
  return async (...args: string[]) => {
    const result = await process.exec(["git", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
      "-c", "core.attributesFile=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.file.allow=always",
      "-c", "transfer.fsckObjects=true", "-c", "fetch.fsckObjects=true", "-c", "receive.fsckObjects=true",
      // Concurrent inspections share the mirror; background repacking would race their ref updates.
      "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args],
    { cwd: "/", exactEnv: true, env, timeoutMs: 60000 })
    if (result.code !== 0) throw new Error("Trusted Git command failed")
    return result.stdout
  }
}

// A trusted mirror holds only objects that passed fsck and keeps no links to other stores.
export function trustedMirror(directory: string): boolean {
  try {
    if (!privateDirectory(directory)) return false
    for (const path of ["objects/info/alternates", "objects/info/http-alternates", "info/grafts", "shallow", "commondir"]) {
      if (lstatSync(join(directory, path), { throwIfNoEntry: false })) return false
    }
    const hooks = lstatSync(join(directory, "hooks"), { throwIfNoEntry: false })
    if (hooks && (!hooks.isDirectory() || readdirSync(join(directory, "hooks")).some(name => !name.endsWith(".sample")))) return false
    const config = readFileSync(join(directory, "config"), "utf8").split("\n").map(line => line.trim()).filter(Boolean)
    return config[0] === "[core]" && config.slice(1).every(line =>
      /^(?:repositoryformatversion = [01]|filemode = (?:true|false)|bare = true|logallrefupdates = (?:true|false))$/.test(line) ||
      line === "[extensions]" || line === "objectformat = sha256")
  } catch { return false }
}

export interface InspectionRecord {
  /** Approved scope, from the signed admission or the decision service, never from the checkout. */
  contract: string
  queue: string
  scenarios: DeliveryProof["scenarios"]
  reserved: DeliveryProof["reserved"]
  base: string
  tree: string
  change: string
  publicationBase: string
  /** Head that the review gate approved, from the review record. */
  reviewedHead: string | null
  /** Executor confirmation that no worker can still write the checkout. */
  stopped: boolean
  /** Separate account and no publication credentials for the worker. */
  isolated: boolean
  /** Last remote head the publisher confirmed, and when. */
  remote: { head: string | null; observedAt: number; pr: number | null }
}

// The checkout account produces a bundle of the candidate branch. The inspector
// accepts only objects that pass fsck, and compares them with the approved base and tree.
export async function inspectBundle(git: ReturnType<typeof trustedGit>, mirror: string, bundle: string, branch: string,
  record: InspectionRecord, now: number, maxAgeMs: number,
  contract: (head: string) => Promise<{ scenarios: DeliveryProof["scenarios"]; reserved: DeliveryProof["reserved"]; archiveMatches: boolean } | null>,
): Promise<DeliveryProof | null> {
  if (!ref.test(branch) || !trustedMirror(mirror) || !oid.test(record.base) || !oid.test(record.tree)) return null
  // Each inspection owns its ref, so parallel steps of one delivery never contend for the same ref lock.
  const target = `refs/candidates/${randomUUID()}`
  await git("bundle", "verify", "--quiet", bundle)
  let head: string
  try {
    await git("fetch", "--no-tags", "--no-write-fetch-head", "--force", bundle, `refs/heads/${branch}:${target}`)
    if (!trustedMirror(mirror)) return null
    head = (await git("rev-parse", "--verify", `${target}^{commit}`)).trim()
  } finally {
    await git("update-ref", "-d", target).catch(() => {})
  }
  if (!oid.test(head)) return null
  await git("merge-base", "--is-ancestor", record.base, head)
  if ((await git("rev-parse", `${record.base}:openspec/changes/${record.change}`)).trim() !== record.tree) return null
  const checked = await contract(head)
  if (!checked || JSON.stringify(checked.scenarios) !== JSON.stringify(record.scenarios) ||
      JSON.stringify(checked.reserved) !== JSON.stringify(record.reserved)) return null
  const fresh = now - record.remote.observedAt <= maxAgeMs && record.remote.observedAt <= now
  const remoteHead = record.remote.head
  const remote = fresh ? remoteHead === null ? "absent" : "present" : "unknown"
  const unpublished = remoteHead === null
  return {
    contract: record.contract, queue: record.queue, scenarios: record.scenarios, reserved: record.reserved,
    head, clean: record.stopped, isolated: record.isolated, stopped: record.stopped, unpublished, remote,
    ...(checked.archiveMatches && record.reviewedHead === head && fresh ? { publication: {
      reviewedHead: head, remoteHead, archiveMatches: true as const, base: record.publicationBase, pr: record.remote.pr } } : {}),
  }
}

// Before checkout the inspector proves the approved base and package tree from
// trusted objects only. The candidate head is then the approved base itself.
export async function inspectBase(git: ReturnType<typeof trustedGit>, mirror: string, record: InspectionRecord,
  now: number, maxAgeMs: number): Promise<DeliveryProof | null> {
  if (!trustedMirror(mirror) || !oid.test(record.base) || !oid.test(record.tree) || !/^[a-z0-9][a-z0-9_-]*$/.test(record.change)) return null
  if ((await git("rev-parse", "--verify", `${record.base}^{commit}`)).trim() !== record.base ||
      (await git("rev-parse", `${record.base}:openspec/changes/${record.change}`)).trim() !== record.tree) return null
  const fresh = now - record.remote.observedAt <= maxAgeMs && record.remote.observedAt <= now
  return { contract: record.contract, queue: record.queue, scenarios: record.scenarios, reserved: record.reserved,
    head: record.base, clean: record.stopped, isolated: record.isolated, stopped: record.stopped,
    remote: fresh ? record.remote.head === null ? "absent" : "present" : "unknown", unpublished: record.remote.head === null }
}

// cgroup v2 confirmation for one attempt. populated=0 means no process remains,
// including one that called setsid or double-forked.
export function cgroupEmpty(path: string): boolean {
  try {
    const events = readFileSync(join(path, "cgroup.events"), "utf8")
    return /^populated 0$/m.test(events) && readFileSync(join(path, "cgroup.procs"), "utf8").trim() === ""
  } catch { return false }
}

export function killCgroup(path: string): void {
  writeFileSync(join(path, "cgroup.kill"), "1")
}

export function publicationTargetOk(request: PublicationRequest): boolean {
  return oid.test(request.verifiedHead) && ref.test(request.branch) && ref.test(request.base) && request.branch !== request.base
}

export interface AttemptRecord {
  feature: string
  runId: string
  attempt: number
  daemonGeneration: number
  processGeneration: number
  cgroup: string
  credentialsRevoked: boolean
  leaseClosed: boolean
  effects: "none" | "unknown"
}

// The executor answers for one exact attempt. It kills the attempt's cgroup,
// waits until it is empty and reports only facts it observed itself.
export async function confirmTermination(record: AttemptRecord | null, target: Omit<AttemptRecord, "cgroup" | "credentialsRevoked" | "leaseClosed" | "effects">,
  waitMs = 2000) {
  if (!record || record.feature !== target.feature || record.runId !== target.runId || record.attempt !== target.attempt ||
      record.daemonGeneration !== target.daemonGeneration || record.processGeneration !== target.processGeneration) return null
  try { if (!cgroupEmpty(record.cgroup)) killCgroup(record.cgroup) } catch { return null }
  for (const deadline = Date.now() + waitMs; !cgroupEmpty(record.cgroup); ) {
    if (Date.now() > deadline) return null
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  if (!record.credentialsRevoked || !record.leaseClosed || record.effects !== "none") return null
  return { ...target, attemptStopped: true, groupStopped: true, credentialsRevoked: true, leaseClosed: true, effects: "none" as const }
}
