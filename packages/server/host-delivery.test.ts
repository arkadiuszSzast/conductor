import { afterEach, expect, test } from "bun:test"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Daemon } from "./src/daemon.ts"
import { CorrectionProviders, ProviderService } from "./src/correction-provider.ts"
import { canonical } from "./src/correction-trust.ts"
import { correctionLock } from "./src/correction-lock.ts"
import { composeDelivery, validDeliveryHostConfig, deliveryHost } from "./src/delivery-host.ts"
import { HostChannel, serveHostRole } from "./src/host-channel.ts"
import { cgroupEmpty, confirmTermination, inspectBase, inspectBundle, trustedGit, trustedMirror } from "./src/host-services.ts"
import { callRole, roleClientProgram, serveRole } from "./src/role-socket.ts"
import { publishFromMirror } from "./src/correction-publisher.ts"
import { realProcessRunner } from "./src/process.ts"
import { FixtureTrust } from "./test/correction/fixture-trust.ts"
import type { Admission } from "./src/admission.ts"
import type { ProcessRunner } from "./src/ports.ts"

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function pair(id: string, operation: string, principal: string, project: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  return { entry: { id, principal, project, operation, spki: publicKey.export({ type: "spki", format: "der" }).toString("base64") },
    signer: { keyId: id, key: privateKey },
    proof(data: unknown) {
      return { keyId: id, signature: sign(null, Buffer.from(canonical(["conductor/v1", operation, project, id, data])), privateKey).toString("base64") }
    } }
}

async function git(cwd: string, ...args: string[]) {
  const result = await realProcessRunner.exec(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    { cwd, exactEnv: true, env: { PATH: "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" } })
  if (result.code !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
}

test("the factory rejects incomplete configuration and a root daemon", () => {
  const config = { keys: "/k", policy: "/p", locks: "/l", excluded: ["/w"], lockWaitMs: 5000, requestKey: { id: "daemon", path: "/r" }, providerClient: { path: "/a", digest: "a".repeat(64) },
    hostClient: { path: "/b", digest: "b".repeat(64) }, signers: { authority: "1", executor: "2", inspector: "3", publisher: "4" } }
  expect(validDeliveryHostConfig(config)).toBe(true)
  for (const bad of [{ ...config, keys: "k" }, { ...config, signers: { ...config.signers, publisher: "1" } },
    { ...config, hostClient: config.providerClient }, { ...config, excluded: ["w"] }, { ...config, lockWaitMs: 0 },
    { ...config, requestKey: { id: "daemon", path: "r" } }]) expect(validDeliveryHostConfig(bad)).toBe(false)
  if (process.geteuid?.() === 0) expect(() => deliveryHost(config, realProcessRunner)).toThrow("root daemon")
})

test("role sockets refuse a squatted path and an unverified reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "role-"))
  dirs.push(dir)
  chmodSync(dir, 0o755)
  const path = join(dir, "authority.sock")
  const server = serveRole(path, async request => ({ code: 0, stdout: request.stdin }))
  try {
    const uid = process.geteuid!()
    expect((await callRole(path, uid, { args: [], stdin: "x" }, 2000)).stdout).toBe("x")
    await expect(callRole(path, uid + 1, { args: [], stdin: "x" }, 2000)).rejects.toThrow("Untrusted")
    chmodSync(dir, 0o777)
    await expect(callRole(path, uid, { args: [], stdin: "x" }, 2000)).rejects.toThrow("Untrusted")
  } finally { server.stop(true) }
})

test("the inspector accepts only fsck-checked objects that extend the approved base and package", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inspect-"))
  dirs.push(dir)
  const work = join(dir, "work")
  await git(dir, "init", "-q", "-b", "main", work)
  mkdirSync(join(work, "openspec/changes/sample"), { recursive: true })
  writeFileSync(join(work, "openspec/changes/sample/proposal.md"), "approved\n")
  await git(work, "add", ".")
  await git(work, "commit", "-qm", "base")
  const base = await git(work, "rev-parse", "HEAD")
  const tree = await git(work, "rev-parse", "HEAD:openspec/changes/sample")
  await git(work, "checkout", "-qb", "candidate")
  writeFileSync(join(work, "code.txt"), "change\n")
  await git(work, "add", ".")
  await git(work, "commit", "-qm", "candidate")
  const head = await git(work, "rev-parse", "HEAD")
  const bundle = join(dir, "candidate.bundle")
  await git(work, "bundle", "create", bundle, "candidate", "main")
  const mirror = join(dir, "mirror.git")
  await git(dir, "init", "-q", "--bare", mirror)
  chmodSync(dir, 0o700)
  chmodSync(mirror, 0o700)
  expect(trustedMirror(mirror)).toBe(true)
  const reader = trustedGit(realProcessRunner, mirror)
  const scenarios = [{ path: "spec.md", requirement: "display", scenario: "active" }]
  const record = { contract: "c".repeat(64), queue: "q", scenarios, reserved: [], base, tree, change: "sample", publicationBase: "main",
    reviewedHead: head, stopped: true, isolated: true, remote: { head: null, observedAt: 1000, pr: null } }
  const contract = async () => ({ scenarios, reserved: [], archiveMatches: true })
  const proof = await inspectBundle(reader, mirror, bundle, "candidate", record, 1500, 1000, contract)
  expect(proof).toMatchObject({ head, remote: "absent", unpublished: true, publication: { reviewedHead: head, remoteHead: null } })
  expect((await inspectBundle(reader, mirror, bundle, "candidate", record, 5000, 1000, contract))?.publication).toBeUndefined()
  expect((await inspectBundle(reader, mirror, bundle, "candidate", record, 5000, 1000, contract))?.remote).toBe("unknown")
  expect(await inspectBundle(reader, mirror, bundle, "candidate", { ...record, tree: base }, 1500, 1000, contract)).toBeNull()
  expect(await inspectBundle(reader, mirror, bundle, "candidate", record, 1500, 1000, async () => null)).toBeNull()
  const parallel = await Promise.all(Array.from({ length: 8 }, () => inspectBundle(reader, mirror, bundle, "candidate", record, 1500, 1000, contract)))
  expect(parallel.map(result => result?.head)).toEqual(Array(8).fill(head))
  expect(await git(mirror, "for-each-ref", "refs/candidates")).toBe("")
  writeFileSync(join(mirror, "objects/info/alternates"), join(work, ".git/objects") + "\n")
  expect(trustedMirror(mirror)).toBe(false)
  expect(await inspectBundle(reader, mirror, bundle, "candidate", record, 1500, 1000, contract)).toBeNull()
  rmSync(join(mirror, "objects/info/alternates"))
  const corrupt = join(dir, "corrupt.bundle")
  const bytes = await Bun.file(bundle).bytes()
  bytes[bytes.length - 30] = bytes[bytes.length - 30]! ^ 0xff
  writeFileSync(corrupt, bytes)
  const fresh = join(dir, "fresh.git")
  await git(dir, "init", "-q", "--bare", fresh)
  chmodSync(fresh, 0o700)
  await expect(inspectBundle(trustedGit(realProcessRunner, fresh), fresh, corrupt, "candidate", record, 1500, 1000, contract)).rejects.toThrow()
  expect(await git(fresh, "for-each-ref")).toBe("")
  const blob = Buffer.from(await git(work, "hash-object", "-w", "--stdin"), "hex")
  const entry = Buffer.concat([Buffer.from("100644 a\0"), blob])
  const input = join(dir, "tree")
  writeFileSync(input, Buffer.concat([entry, entry]))
  const badTree = await git(work, "hash-object", "-t", "tree", "-w", "--literally", input)
  const bad = await git(work, "commit-tree", badTree, "-p", head, "-m", "duplicate entry")
  await git(work, "update-ref", "refs/heads/candidate", bad)
  const hostile = join(dir, "hostile.bundle")
  await git(work, "bundle", "create", hostile, "candidate", "main")
  await expect(inspectBundle(trustedGit(realProcessRunner, fresh), fresh, hostile, "candidate", record, 1500, 1000, contract)).rejects.toThrow()
  expect(await git(fresh, "for-each-ref")).toBe("")
})

test("cgroup confirmation requires an empty group", () => {
  const dir = mkdtempSync(join(tmpdir(), "cgroup-"))
  dirs.push(dir)
  writeFileSync(join(dir, "cgroup.events"), "populated 1\nfrozen 0\n")
  writeFileSync(join(dir, "cgroup.procs"), "123\n")
  expect(cgroupEmpty(dir)).toBe(false)
  writeFileSync(join(dir, "cgroup.events"), "populated 0\nfrozen 0\n")
  writeFileSync(join(dir, "cgroup.procs"), "")
  expect(cgroupEmpty(dir)).toBe(true)
  expect(cgroupEmpty(join(dir, "missing"))).toBe(false)
})

async function hostFixture() {
  const dir = mkdtempSync(join(tmpdir(), "host-"))
  dirs.push(dir)
  chmodSync(dir, 0o700)
  const project = join(dir, "project")
  const worktree = join(dir, "candidate")
  mkdirSync(join(project, "openspec/changes/sample"), { recursive: true })
  writeFileSync(join(project, "openspec/changes/sample/.openspec.yaml"), "schema: spec-driven\n")
  writeFileSync(join(project, "openspec/changes/sample/proposal.md"), "## Why\nShow the line.\n")
  writeFileSync(join(project, "conductor.yaml"), `name: protected
on: [manual]
inputs:
  change_slug: { type: string, required: true }
roles: {}
jobs:
  work:
    steps:
      - id: checkout
        action:
          uses: git/worktree@v1
          with: { branch: delivery, base: main, dir: ${worktree} }
      - id: build
        command:
          run: ["build {{ inputs.change_slug }}"]
      - id: send
        action:
          uses: git/push@v1
          with: { branch: delivery }
`)
  await git(dir, "init", "-q", "-b", "main", project)
  await git(project, "add", ".")
  await git(project, "commit", "-qm", "approved package")
  const origin = join(dir, "origin.git")
  await git(dir, "clone", "-q", "--bare", project, origin)
  await git(project, "remote", "add", "origin", origin)
  const base = await git(project, "rev-parse", "HEAD")
  const tree = await git(project, "rev-parse", "HEAD:openspec/changes/sample")
  const destination = join(dir, "destination.git")
  await git(dir, "init", "-q", "--bare", destination)
  const publisherMirror = join(dir, "publisher.git")
  const inspectorMirror = join(dir, "inspector.git")
  for (const path of [publisherMirror, inspectorMirror]) { await git(dir, "init", "-q", "--bare", path); chmodSync(path, 0o700) }

  const keys = {
    policy: pair("policy", "policy", "admin", project), decision: pair("decision", "decision", "paperclip", project),
    evidence: pair("evidence", "evidence", "qa", project), authority: pair("authority", "authority", "approvals", project),
    admit: pair("admit", "admit", "approvals", project), executor: pair("executor", "executor", "executor", project),
    inspector: pair("inspector", "inspector", "reader", project), publisher: pair("publisher", "publisher", "publisher", project),
    daemon: pair("daemon", "request", "daemon", project),
  }
  writeFileSync(join(dir, "trust.json"), JSON.stringify({ version: 1, keys: Object.values(keys).map(k => k.entry) }))
  const trust = new FixtureTrust(dir)
  function program(name: string, code: string) {
    const path = join(dir, name)
    const bytes = `#!${process.execPath}\n${code}`
    writeFileSync(path, bytes, { mode: 0o700 })
    return { path, digest: createHash("sha256").update(bytes).digest("hex"), timeoutMs: 3000 }
  }
  const scenarios = [{ path: "specs/view/spec.md", requirement: "Away summary", scenario: "Running action" }]
  const state = { refused: 0, stop: false, issued: 0, verdict: "pass", evidenceRuns: [] as string[], pushes: [] as string[],
    remote: { head: null as string | null, observedAt: Date.now(), pr: null as number | null } }
  const decision = program("decision.js", `const request = JSON.parse(await Bun.stdin.text())
console.log(JSON.stringify({ version: 1, request, accepted: true, human: true, owner: "owner", votes: ["system", "ddd", "frontend"], value: null }))`)
  const evidence = program("evidence.js", `import { createHash } from "node:crypto"
const { decision, runId, candidate, scenarios } = JSON.parse(await Bun.stdin.text())
const { feature, contract, revision } = decision.request
console.log(JSON.stringify({ version: 1, results: scenarios.map(scenario => {
  const bytes = Buffer.from(JSON.stringify({ scenario, candidate, runId, observed: "Now: Mining." }))
  return { feature, contract, revision, scenario, runId, candidate, assertion: "the Now line follows finished rows",
    outcome: process.env.OUTCOME, value: decision.value, artifact: bytes.toString("base64"), digest: createHash("sha256").update(bytes).digest("hex") }
}) }))`)
  const services = {
    decision: new ProviderService("decision", { ...decision, signer: "decision" }, trust, realProcessRunner, keys.decision.signer),
    evidence: new ProviderService("evidence", { ...evidence, signer: "evidence" }, trust, { ...realProcessRunner, exec: (argv, options) => {
      state.evidenceRuns.push(state.verdict)
      return realProcessRunner.exec(argv, { ...options, env: { ...options.env, OUTCOME: state.verdict } })
    } }, keys.evidence.signer),
  }
  const providers = new CorrectionProviders(trust, { invoke: (role, provider, stdin, nonce) =>
    services[role].handle(role, provider.digest, stdin, nonce) }, [], true)
  const contract = "c".repeat(64)
  const admissions = new Map<string, Admission>()
  const roles: Record<string, (project: string, request: any) => Promise<unknown>> = {
    authority: async (_, request) => {
      if (request.kind === "issue") {
        if (state.stop) return null
        state.issued++
        const { target } = request
        const record: Admission = { target, authorization: `auth-${target.queue}`, expiresAt: Date.now() + 30000, base, tree,
          title: "Show the running action", prompt: "Add the Now line after finished rows.", reserved: [],
          scope: { reference: "scope-card", revision: 1 }, delivery: { owner: "owner", value: null, request: {
            version: 1, project, feature: "delivery-1", queue: target.queue, contract, scenarios, reference: "delivery-card", revision: 1 } } }
        admissions.set("delivery-1", record)
        return { record, proof: keys.admit.proof(record) }
      }
      if (request.kind === "current") return !state.stop
      return false
    },
    inspector: async (_, request) => {
      const current = request.state
      const record = admissions.get(current.id)!
      const facts = { contract, queue: record.target.queue, scenarios, reserved: [], base, tree, change: "sample", publicationBase: "main",
        reviewedHead: null, stopped: true, isolated: true, remote: state.remote }
      if (!current.worktree) {
        await trustedGit(realProcessRunner, inspectorMirror)("fetch", "--no-tags", "--force", join(dir, "origin.git"), "refs/heads/main:refs/approved/main")
        return inspectBase(trustedGit(realProcessRunner, inspectorMirror), inspectorMirror, facts, Date.now(), 60000)
      }
      const bundle = join(dir, `inspect-${crypto.randomUUID()}.bundle`)
      await git(current.worktree, "bundle", "create", bundle, current.branch, "main")
      const head = await git(current.worktree, "rev-parse", "HEAD")
      return inspectBundle(trustedGit(realProcessRunner, inspectorMirror), inspectorMirror, bundle, current.branch, {
        contract, queue: record.target.queue, scenarios, reserved: [], base, tree, change: "sample", publicationBase: "main",
        reviewedHead: head === base ? null : head, stopped: true, isolated: true, remote: state.remote }, Date.now(), 60000,
      async () => ({ scenarios, reserved: [], archiveMatches: true }))
    },
    publisher: async (_, request) => {
      const input = request.request
      const bundle = join(dir, `publish-${crypto.randomUUID()}.bundle`)
      await git(worktree, "bundle", "create", bundle, input.branch)
      await trustedGit(realProcessRunner, publisherMirror)("fetch", "--no-tags", "--force", bundle, `refs/heads/${input.branch}:refs/heads/${input.branch}`)
      const offline: ProcessRunner = { shell: async () => { throw new Error("no shell") }, exec: (argv, options) =>
        realProcessRunner.exec(argv.map(a => a === "https://github.com/org/project.git" ? destination :
          a === "protocol.https.allow=always" ? "protocol.file.allow=always" : a), options) }
      const result = await publishFromMirror(offline, { directory: publisherMirror, repository: "org/project", branch: input.branch,
        base: "main", feature: input.feature, token: "local-only" }, input)
      if (result.ok === true) { state.pushes.push(input.verifiedHead); state.remote = { head: input.verifiedHead, observedAt: Date.now(), pr: null } }
      return result
    },
    executor: async () => null,
  }
  const roleKeys = { authority: keys.authority, executor: keys.executor, inspector: keys.inspector, publisher: keys.publisher }
  const seen = new Map<string, number>()
  const socketDir = join(dir, "run")
  mkdirSync(socketDir, { mode: 0o755 })
  const servers = Object.keys(roleKeys).map(role => serveRole(join(socketDir, `${role}.sock`), async ({ args, stdin }) => {
    const [name, nonce] = args
    if (name !== role) return { code: 2, stdout: "" }
    try {
      return { code: 0, stdout: await serveHostRole(role as keyof typeof roleKeys,
        { trust, signer: roleKeys[role as keyof typeof roleKeys].signer, seen }, nonce!, stdin, roles[role]!) }
    } catch { state.refused++; return { code: 2, stdout: "" } }
  }))
  const uid = process.geteuid!()
  const client = program("host-client.ts", roleClientProgram(process.execPath, join(import.meta.dir, "src/role-socket.ts"),
    Object.fromEntries(Object.keys(roleKeys).map(role => [role, { path: join(socketDir, `${role}.sock`), uid }]))).split("\n").slice(1).join("\n"))
  const signers = { authority: "authority", executor: "executor", inspector: "inspector", publisher: "publisher" } as const
  const commands: string[] = []
  const policyPath = join(dir, "policy.json")
  const daemon = () => new Daemon({ databasePath: join(dir, "state.db"), projects: [project], heartbeatIntervalMs: 60000 }, {
    scheduler: { setInterval: () => ({}), clearInterval: () => {} }, changeQueueTimer: { setInterval: () => ({}), clearInterval: () => {} },
    logger: { log: () => {} },
    process: { exec: async (argv, options) => argv[0] === "git" ? realProcessRunner.exec(argv, options)
      : { code: 0, stdout: "", stderr: "", output: "" },
    shell: async command => {
      commands.push(command)
      writeFileSync(join(worktree, "now.txt"), `Now: Mining. ${commands.length}\n`)
      await git(worktree, "add", ".")
      await git(worktree, "commit", "-qm", "build")
      return { code: 0, stdout: "", stderr: "", output: "" }
    } },
    deliveryHost: (registry, store) => composeDelivery(registry, store, { trust, providers, lock: correctionLock(dir, 5000), policy: policyPath,
      now: Date.now, channel: new HostChannel(trust, realProcessRunner, client, signers, () => keys.daemon.signer) }),
  })
  const sign = (workflowDigest: string) => {
    const policy = { version: 1, project, workflowDigest, restart: ["work"],
      approvals: { owner: true, votes: ["system", "ddd", "frontend"] }, boundaries: [{ job: "work", step: "send", operation: "push" }],
      decision: { ...decision, signer: "decision" }, evidence: { ...evidence, signer: "evidence" } }
    writeFileSync(policyPath, JSON.stringify({ policy, proof: keys.policy.proof(policy) }))
  }
  const stop = () => servers.forEach(server => server.stop(true))
  return { dir, project, worktree, base, destination, state, commands, daemon, sign, stop, keys, trust, client, signers, socketDir }
}

async function settle(daemon: Daemon) {
  for (let i = 0; i < 6; i++) {
    await daemon.engine.reconcile()
    await daemon.engine.settleActions()
  }
}

test("two daemons on one store admit once and deliver one fresh, evidenced push through signed host roles", async () => {
  const host = await hostFixture()
  const [first, second] = [host.daemon(), host.daemon()]
  await first.start()
  await second.start()
  try {
    host.sign(first.registry.resolve(host.project)!.workflowDigest!)
    expect(first.store.enrollProject(host.project)).toBe(true)
    const queue = first.store.addEntry(host.project, "sample").id
    await Promise.all([first.changeQueue.tick(), second.changeQueue.tick()])
    expect(host.state.issued).toBe(1)
    expect(first.store.listFeatures({})).toHaveLength(1)
    expect(second.store.getQueueEntry(queue)?.featureId).toBe("delivery-1")
    expect(host.commands).toEqual([])
    await Promise.all([settle(first), settle(second)])
    expect(host.commands).toEqual(["build sample"])
    const head = await git(host.worktree, "rev-parse", "HEAD")
    expect(host.state.pushes).toEqual([head])
    expect(await git(host.destination, "rev-parse", "refs/heads/delivery")).toBe(head)
    expect(host.state.evidenceRuns).toEqual(["pass"])
    expect(first.store.getFeature("delivery-1")?.status).toBe("done")
    await Promise.all([settle(first), settle(second), first.changeQueue.tick()])
    expect(host.state.pushes).toHaveLength(1)
  } finally {
    await first.stop()
    await second.stop()
    host.stop()
  }
}, 60000)

for (const mode of ["stop-before-admission", "stop-before-push", "failed-evidence"] as const) {
  test(`signed host roles block publication: ${mode}`, async () => {
    const host = await hostFixture()
    const daemon = host.daemon()
    await daemon.start()
    try {
      host.sign(daemon.registry.resolve(host.project)!.workflowDigest!)
      expect(daemon.store.enrollProject(host.project)).toBe(true)
      const queue = daemon.store.addEntry(host.project, "sample").id
      host.state.stop = mode === "stop-before-admission"
      await daemon.changeQueue.tick()
      if (mode === "stop-before-admission") {
        expect(daemon.store.listFeatures({})).toHaveLength(0)
        expect(daemon.store.getQueueEntry(queue)?.status).toBe("invalid")
        return
      }
      if (mode === "failed-evidence") host.state.verdict = "fail"
      const unsubscribe = daemon.store.onChange(() => {
        if (mode === "stop-before-push" && host.commands.length) host.state.stop = true
      })
      await settle(daemon)
      unsubscribe()
      expect(host.commands).toEqual(["build sample"])
      expect(host.state.pushes).toEqual([])
      expect(daemon.store.getEscalation("delivery-1")).toBe(mode === "failed-evidence" ? "evidence_missing" : "approval_withdrawn")
      expect(host.state.evidenceRuns).toEqual(mode === "failed-evidence" ? ["fail"] : [])
    } finally {
      await daemon.stop()
      host.stop()
    }
  }, 60000)
}

const cgroupRoot = (() => {
  try {
    const own = readFileSync("/proc/self/cgroup", "utf8").trim().split("::")[1]
    const path = `/sys/fs/cgroup${own}`
    const probe = join(path, `probe-${process.pid}`)
    mkdirSync(probe)
    rmdirSync(probe)
    return path
  } catch { return null }
})()

;(cgroupRoot ? test : test.skip)("the executor confirms termination only after an empty cgroup, including a setsid child", async () => {
  const group = join(cgroupRoot!, `attempt-${process.pid}-${Date.now()}`)
  mkdirSync(group)
  try {
    // The shell joins the group before it starts the workers, so every descendant is inside it.
    Bun.spawn(["/bin/sh", "-c", `echo $$ > ${join(group, "cgroup.procs")}; setsid sleep 300 & wait`],
      { stdio: ["ignore", "ignore", "ignore"] })
    await Bun.sleep(200)
    expect(cgroupEmpty(group)).toBe(false)
    const target = { feature: "f", runId: "r", attempt: 1, daemonGeneration: 1, processGeneration: 1 }
    const record = { ...target, cgroup: group, credentialsRevoked: true, leaseClosed: true, effects: "none" as const }
    expect(await confirmTermination({ ...record, runId: "other" }, target)).toBeNull()
    expect(cgroupEmpty(group)).toBe(false)
    expect(await confirmTermination({ ...record, credentialsRevoked: false }, target)).toBeNull()
    expect(cgroupEmpty(group)).toBe(true)
    expect(await confirmTermination(record, target)).toEqual({ ...target, attemptStopped: true, groupStopped: true,
      credentialsRevoked: true, leaseClosed: true, effects: "none" })
  } finally { rmdirSync(group) }
})

test("role services refuse unsigned, foreign, stale and replayed requests", async () => {
  const host = await hostFixture()
  try {
    const call = (signer: { keyId: string; key: any }, now = Date.now) =>
      new HostChannel(host.trust, realProcessRunner, host.client, host.signers, () => signer, 30000, now).call("authority", host.project, { kind: "current", record: {} })
    expect(await call(host.keys.daemon.signer)).toBe(true)
    await expect(call(host.keys.admit.signer)).rejects.toThrow()
    await expect(call(host.keys.daemon.signer, () => Date.now() - 120000)).rejects.toThrow()
    const raw = { args: ["authority", "00000000-0000-0000-0000-000000000000"], stdin: "{}" }
    expect((await callRole(join(host.socketDir, "authority.sock"), process.geteuid!(), raw, 2000)).code).toBe(2)
    expect(host.state.refused).toBe(3)
  } finally { host.stop() }
})

test("an unreachable authority reports authority_unavailable, not a refusal or a withdrawal", async () => {
  const host = await hostFixture()
  const daemon = host.daemon()
  await daemon.start()
  try {
    host.sign(daemon.registry.resolve(host.project)!.workflowDigest!)
    expect(daemon.store.enrollProject(host.project)).toBe(true)
    const queue = daemon.store.addEntry(host.project, "sample").id
    host.stop()
    await daemon.changeQueue.tick()
    expect(daemon.store.getQueueEntry(queue)?.status).toBe("invalid")
    expect(JSON.stringify(daemon.store.getQueueEntry(queue)?.state)).toContain("authority_unavailable")
  } finally { await daemon.stop() }
})

test("after admission an unreachable authority escalates with authority_unavailable", async () => {
  const host = await hostFixture()
  const daemon = host.daemon()
  await daemon.start()
  try {
    host.sign(daemon.registry.resolve(host.project)!.workflowDigest!)
    expect(daemon.store.enrollProject(host.project)).toBe(true)
    daemon.store.addEntry(host.project, "sample")
    await daemon.changeQueue.tick()
    expect(daemon.store.admission("delivery-1")?.dispatch).toBe("pending")
    host.stop()
    await settle(daemon)
    expect(daemon.store.getEscalation("delivery-1")).toBe("authority_unavailable")
    expect(host.commands).toEqual([])
  } finally { await daemon.stop() }
})
