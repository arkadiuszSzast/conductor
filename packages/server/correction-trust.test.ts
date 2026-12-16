import { afterEach, expect, test } from "bun:test"
import { computeActionDigest, interpret, type ActionManifest } from "@conductor/core"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { Daemon } from "./src/daemon.ts"
import { CorrectionProviders, ProviderClient, ProviderService } from "./src/correction-provider.ts"
import { FixtureTrust, fixtureExecutor } from "./test/correction/fixture-trust.ts"
import { realProcessRunner } from "./src/process.ts"
import { Database } from "bun:sqlite"
import { publishCorrected } from "./src/correction-publication.ts"
import { gitWorktree } from "./src/actions/git-worktree.ts"
import { admitQueued, recoverClaim, type AdmissionAuthority, type Admission } from "./src/admission.ts"
import { correctionLock } from "./src/correction-lock.ts"
import { gitInspection } from "./src/correction-inspection.ts"
import { publishFromMirror } from "./src/correction-publisher.ts"
import type { ProcessRunner } from "./src/ports.ts"
import { Engine } from "./src/engine.ts"
import type { SessionClient } from "./src/ports.ts"
import { realAcpProcessSpawner } from "./src/acp/process.ts"
import { ManagedSessions } from "./src/acp/sessions.ts"
import { issueRunCredential, verifyRunCredential } from "./src/run-auth.ts"
import { runMigrations } from "./src/migrations.ts"
import { Store } from "./src/store.ts"
import { acpTermination, cleanup, correct, type CorrectionEnvironment, type DeliveryProof } from "./src/correction.ts"
import { featureState, jobRuntime } from "../core/testing.ts"
import { actionStep, agentStep, commandStep, humanStep, job, rerunJobs, workflow } from "../core/testing.ts"
import type { WorkflowSnapshot } from "./src/workflow-registry.ts"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { canonical, contentDigest, CorrectionTrust, verifyWorkflow } from "./src/correction-trust.ts"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function key(id: string, operation: string, project = "p") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64")
  return {
    entry: { id, principal: ["policy", "launch", "evidence"].includes(operation) ? `${operation}-service` : "operator", project, operation, spki },
    proof(data: unknown) {
      const bytes = Buffer.from(canonical(["conductor/v1", operation, project, id, data]))
      return { keyId: id, signature: sign(null, bytes, privateKey).toString("base64") }
    },
  }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "correction-"))
  dirs.push(dir)
  const file = join(dir, "trust.json")
  return {
    dir,
    trust: new FixtureTrust(dir),
    install: (...keys: unknown[]) => writeFileSync(file, JSON.stringify({ version: 1, keys })),
    excluded: new CorrectionTrust(file, [dir]),
  }
}

test("the production reader rejects a trust file owned by the daemon account", () => {
  const { dir, install } = setup()
  install(key("a", "correct").entry)
  const file = join(dir, "trust.json")
  expect(() => new CorrectionTrust(file, []).read(file)).toThrow()
})

test("scope binds the authenticated operation, target, request, expiry and payload through rotation", () => {
  const { trust, install, excluded } = setup()
  const first = key("a", "correct")
  const next = key("b", "correct")
  const request = { feature: "f", requestId: "r", project: "p", operation: "correct" as const,
    expiresAt: 70000, payload: { revision: 1, scenarios: ["1"] } }
  const payloadDigest = contentDigest({ scenarios: ["1"], revision: 1 })
  const message = { feature: "f", requestId: "r", expiresAt: 70000, payloadDigest }
  const proof = first.proof(message)
  const check = () => trust.authorize(request, proof, 10000, "operator")
  expect(check()).toBeNull()
  install(first.entry)
  expect(check()).toEqual({ caller: "operator", payloadDigest })
  expect(excluded.authorize(request, proof, 10000, "operator")).toBeNull()
  for (const transport of ["runner", "anonymous"] as const) expect(trust.authorize(request, proof, 10000, transport)).toBeNull()
  for (const now of [9999, 70000]) expect(trust.authorize(request, proof, now, "operator")).toBeNull()
  for (const change of [{ project: "q" }, { operation: "cleanup" as const }, { feature: "g" }, { requestId: "s" },
    { expiresAt: 69999 }, { payload: { revision: 2, scenarios: ["1"] } }]) {
    expect(trust.authorize({ ...request, ...change }, proof, 10000, "operator")).toBeNull()
  }
  install(first.entry, next.entry)
  expect(check()).not.toBeNull()
  install(next.entry)
  expect(check()).toBeNull()
  expect(trust.authorize(request, next.proof(message), 10000, "operator")).not.toBeNull()
  install(first.entry, { ...first.entry, id: "other", operation: "policy" })
  expect(check()).toBeNull()
})

test("independent locks refuse concurrent work on one feature and release on failure", async () => {
  const { dir } = setup()
  const first = correctionLock(dir)
  const second = correctionLock(dir)
  const probe = async () => {
    const result = await realProcessRunner.exec([process.execPath, join(import.meta.dir, "test/correction/lock.ts")], {
      cwd: dir, exactEnv: true, timeoutMs: 2000,
    })
    expect(result.code).toBe(0)
    return result.stdout.trim()
  }
  let calls = 0
  const work = async () => ++calls
  await expect(first("f", async () => {
    await expect(second("f", work)).rejects.toThrow()
    expect(await probe()).toBe("busy")
    expect(await second("other", work)).toBe(1)
    throw new Error("interrupted")
  })).rejects.toThrow("interrupted")
  expect(await second("f", work)).toBe(2)
  expect(await probe()).toBe("entered")
  const interrupted = await realProcessRunner.exec([process.execPath, join(import.meta.dir, "test/correction/lock.ts"), "--exit-inside"], {
    cwd: dir, exactEnv: true, timeoutMs: 2000,
  })
  expect(interrupted.code).toBe(37)
  expect(await first("f", work)).toBe(3)
})

function fixture() {
  const { dir, trust, install } = setup()
  const signer = key("admin", "policy")
  install(signer.entry)
  function program(name: string) {
    const path = join(dir, name)
    const code = `#!${process.execPath}\n` + readFileSync(join(import.meta.dir, "test/correction", name), "utf8")
    writeFileSync(path, code, { mode: 0o700 })
    return { path, digest: createHash("sha256").update(code).digest("hex"), timeoutMs: 500 }
  }
  const workflowDigest = "a".repeat(64)
  const step = actionStep("send", "git/push@v1", { with: { branch: "local" } })
  const manifest: ActionManifest = { name: "git/push", version: "1.0.0", inputs: { branch: { type: "string", presence: "required" } },
    outputs: {}, capabilities: [], run: { kind: "inprocess", handler: "git/push" } }
  const snapshot: WorkflowSnapshot = { projectDir: "p", workflowDigest, source: "test", warnings: [], loadedAt: 1,
    workflow: workflow({ work: job([step]) }, {}), actionBindings: { [JSON.stringify(["work", "send"])]: {
       jobId: "work", stepId: "send", uses: step.uses, digest: computeActionDigest(manifest), sourcePath: "manifest", manifest,
    } } }
  const policy = { version: 1, project: "p", workflowDigest, restart: ["work"], approvals: { owner: true, votes: ["reviewer"] },
    boundaries: [{ job: "work", step: "send", operation: "push" }], decision: program("decision.js"), evidence: program("evidence.js") }
  const file = join(dir, "policy.json")
  const services = {
    decision: new ProviderService("decision", policy.decision, trust, realProcessRunner),
    evidence: new ProviderService("evidence", policy.evidence, trust, realProcessRunner),
  }
  const providers = new CorrectionProviders(trust, {
    invoke: (role, provider, stdin) => services[role].handle(role, provider.digest, stdin),
  }, [])
  const save = (data: unknown, proof = signer.proof(data)) => writeFileSync(file, JSON.stringify({ policy: data, proof }))
  return { dir, trust, install, signer, snapshot, policy, file, providers, save, workflowDigest, step }
}

test("the daemon uses its registered workflow and host for a protected queue start", async () => {
  const { dir, trust, install, policy, file, providers, save } = fixture()
  const project = join(dir, "project")
  const change = join(project, "openspec/changes/sample")
  mkdirSync(change, { recursive: true })
  writeFileSync(join(change, ".openspec.yaml"), "schema: spec-driven\n")
  writeFileSync(join(change, "proposal.md"), "## Why\nCheck the queue.\n")
  writeFileSync(join(project, "conductor.yaml"), `name: protected
on: [manual]
inputs:
  change_slug: { type: string, required: true }
roles: {}
jobs:
  work:
    steps:
      - id: check
        command:
          run: ["check {{ inputs.change_slug }}"]
      - id: send
        action:
          uses: git/push@v1
          with: { branch: local }
`)
  const admin = key("policy", "policy", project)
  const issuer = key("admit", "admit", project)
  install(admin.entry, issuer.entry)
  const commands: string[] = []
  const timer = { setInterval: () => ({}), clearInterval: () => {} }
  const contract = "c".repeat(64)
  const scenarios = [{ path: "spec.md", requirement: "display", scenario: "active" }]
  let queue = ""
  let issued = 0
  const daemon = new Daemon({ databasePath: join(dir, "state.db"), projects: [project], heartbeatIntervalMs: 60000 }, {
    scheduler: timer, changeQueueTimer: timer, logger: { log: () => {} },
    process: { exec: async () => ({ code: 0, stdout: "", stderr: "", output: "" }), shell: async command => {
      commands.push(command)
      return { code: 0, stdout: "", stderr: "", output: "" }
    } },
    deliveryHost: registry => ({ trust, providers, policyPath: file, now: () => 1, exclusive: correctionLock(dir),
      workflow: path => registry.getStatus(path),
      inspect: async () => ({ queue, contract, scenarios, reserved: [], head: "a".repeat(40), clean: true,
        isolated: true, stopped: true, unpublished: true, remote: "absent" }),
      publisher: { publish: async () => { throw new Error("Missing publication evidence") } },
      admissionAuthority: { exclusive: correctionLock(dir), current: async () => true,
        revokeClaim: async () => false, dispatchLost: async () => false, issue: async target => {
          issued++
          const record: Admission = { target, authorization: "once", expiresAt: 100, base: "a".repeat(40), tree: "b".repeat(40),
            title: "Approved", prompt: "Check the queue.", reserved: [], scope: { reference: "scope", revision: 1 },
            delivery: { owner: "owner", value: null, request: { version: 1, project, queue, feature: "f", reference: "delivery",
              revision: 2, contract, scenarios } } }
          return { record, proof: issuer.proof(record) }
        } },
    }),
  })
  await daemon.start()
  try {
    const snapshot = daemon.registry.resolve(project)
    expect(snapshot?.workflowDigest).toBeDefined()
    const scoped = { ...policy, project, workflowDigest: snapshot!.workflowDigest }
    save(scoped, admin.proof(scoped))
    expect(daemon.store.enrollProject(project)).toBe(true)
    queue = daemon.store.addEntry(project, "sample").id
    await daemon.changeQueue.tick()
    expect(issued).toBe(1)
    expect(daemon.store.getQueueEntry(queue)?.featureId).toBe("f")
    expect(commands).toEqual([])
    await daemon.engine.reconcile()
    await daemon.engine.settleActions()
    expect(commands).toEqual(["check sample"])
    expect(daemon.store.getEscalation("f")).toBe("evidence_missing")
  } finally { await daemon.stop() }
})

test("signed admission commits the exact queue link once and rolls back an interrupted link", async () => {
  const { dir, trust, install, snapshot, policy, file, providers, save } = fixture()
  const project = dir
  const admin = key("policy", "policy", project)
  const issuer = key("admit", "admit", project)
  install(admin.entry, issuer.entry)
  const scoped = { ...policy, project }
  save(scoped, admin.proof(scoped))
  const flow = { ...snapshot, projectDir: project }
  const path = join(dir, "admission.db")
  let db = new Database(path)
  const peer = new Database(path)
  try {
    runMigrations(db)
    let store = new Store(db)
    const rival = new Store(peer)
    expect(store.enrollProject(project)).toBe(true)
    const env: CorrectionEnvironment = { trust, providers, policyPath: file, now: () => 1,
      workflow: () => ({ state: "valid", snapshot: flow }), exclusive: (_, work) => work(), inspect: async () => null,
      publisher: { publish: async () => { throw new Error("unexpected publication") } } }
    let mode = "withdrawn"
    const authority: AdmissionAuthority = {
      revokeClaim: async () => mode === "revoked",
      dispatchLost: async () => mode === "lost",
      exclusive: (_, work) => work(), current: async () => mode !== "withdrawn",
      async issue(target) {
        const record: Admission = { target, authorization: mode === "new" ? target.queue : "once", expiresAt: mode === "expired" ? 1 : 100,
          base: "a".repeat(40), tree: "b".repeat(40), title: "Approved", prompt: "Approved prompt", reserved: [],
          scope: { reference: "scope", revision: 1 }, delivery: { owner: "owner", value: null, request: {
            version: 1, project, queue: target.queue, feature: target.change, reference: "delivery", revision: 2,
            contract: "c".repeat(64), scenarios: [{ path: "spec.md", requirement: "display", scenario: "active" }] } } }
        const proof = (mode === "wrong key" ? admin : issuer).proof(record)
        if (mode === "tampered") record.prompt = "Changed"
        return { record, proof }
      },
    }
    const entry = store.addEntry(project, "first")
    expect(store.claimEntry(entry.id, "old")).toBe(true)
    expect(await recoverClaim(store, authority, project, entry.id, "old")).toBe(false)
    mode = "revoked"
    expect(await recoverClaim(store, authority, project, entry.id, "old")).toBe(true)
    expect(store.claimEntry(entry.id, "one")).toBe(true)
    expect(await admitQueued(store, env, authority, project, entry.id, "first", "old")).toBeNull()
    const start = () => admitQueued(store, env, authority, project, entry.id, "first", "one")
    for (mode of ["withdrawn", "expired", "wrong key", "tampered"]) expect(await start()).toBeNull()
    mode = "approved"
    store.setQueueSettings(project, { paused: true })
    expect(await start()).toBeNull()
    store.setQueueSettings(project, { paused: false })
    db.run(`CREATE TRIGGER interrupt_link BEFORE UPDATE OF feature_id ON change_queue_entry BEGIN SELECT RAISE(ABORT, 'interrupted'); END`)
    await expect(start()).rejects.toThrow("interrupted")
    expect(store.listFeatures({})).toHaveLength(0)
    expect(store.admission("first")).toBeNull()
    db.run("DROP TRIGGER interrupt_link")
    const results = await Promise.all([start(), admitQueued(rival, env, authority, project, entry.id, "first", "one")])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(store.getQueueEntry(entry.id)?.featureId).toBe("first")
    expect(store.admission("first")?.dispatch).toBe("pending")
    expect(store.getFeature("first")?.description).toBe("Approved prompt")
    expect(store.clarification("first")).toBeNull()
    const next = store.addEntry(project, "second")
    expect(store.claimEntry(next.id, "two")).toBe(true)
    expect(await admitQueued(store, env, authority, project, next.id, "second", "two")).toBeNull()
    expect(store.listFeatures({})).toHaveLength(1)
    const transition = interpret(flow.workflow, store.getFeature("first")!, { kind: "feature.start" })
    expect(store.claimDispatch("first", "worker", "old", transition)).toBe(false)
    expect(store.claimDispatch("first", "worker", "one", transition)).toBe(true)
    expect(store.claimDispatch("first", "other", "one", transition)).toBe(false)
    env.admissionAuthority = authority
    const restart = (store: Store) => new Engine({ store, corrections: env, workflows: () => flow,
      clock: { now: Date.now }, log: { log: () => {} }, process: realProcessRunner,
      actions: { execute: async () => { throw new Error("Unexpected action") } },
      sessions: { createSession: async () => { throw new Error("Unexpected agent") }, prompt: async () => {},
        status: async () => "missing", abort: async () => {}, note: async () => {}, sessionExists: async () => false } })
    const engine = restart(store)
    await engine.reconcile()
    expect(store.admission("first")?.dispatch).toBe("claimed")
    mode = "lost"
    await engine.reconcile()
    await engine.reconcile()
    expect(store.admission("first")?.dispatch).toBe("uncertain")
    expect(store.getEscalation("first")).toBe("dispatch_uncertain")
    expect(store.settleDispatch("first", "worker", false)).toBe(false)
    expect(store.listRuns("first")).toHaveLength(0)
    mode = "new"
    const sent: string[] = []
    const head = "d".repeat(40)
    env.publisher = { publish: async request => {
      sent.push(request.verifiedHead)
      return { ok: true, outputs: { sha: request.verifiedHead } }
    } }
    env.inspect = async state => {
      const { delivery, reserved } = store.admission(state.id)!.signed.record
      return { contract: delivery.request.contract, queue: delivery.request.queue, scenarios: delivery.request.scenarios,
        reserved, head, clean: true, remote: "absent", unpublished: true, isolated: true, stopped: true,
        publication: { reviewedHead: head, remoteHead: null, archiveMatches: true, base: "main", pr: null } }
    }
    expect(await admitQueued(store, env, authority, project, next.id, "second", "two")).not.toBeNull()
    db.run(`UPDATE feature SET state=json_set(state,'$.worktree',?,'$.branch','local') WHERE id='second'`, [project])
    env.now = () => 101
    db.close()
    db = new Database(path)
    store = new Store(db)
    expect(store.getQueueEntry(next.id)?.featureId).toBe("second")
    expect(store.admission("second")?.dispatch).toBe("pending")
    const engines = [restart(store), restart(rival)]
    await Promise.all(engines.map(worker => worker.reconcile()))
    await Promise.all(engines.map(worker => worker.settleActions()))
    expect(rival.listRuns("second")).toHaveLength(1)
    expect(store.getEscalation("second")).toBeNull()
    expect(store.admission("second")?.dispatch).toBe("handled")
    expect(store.clarification("second")).toBeNull()
    expect(sent).toEqual([head])
    expect(store.getFeature("second")?.status).toBe("done")
  } finally { peer.close(); db.close() }
})

for (const interruption of ["withdrawn", "unavailable", "lost response", "resume outage", "lost answer", "answer timeout"] as const) {
  test(`admitted session: ${interruption} prevents replay`, async () => {
    const { dir: project, trust, install, snapshot, policy, file, providers, save, step } = fixture()
    const admin = key("policy", "policy", project)
    const issuer = key("admit", "admit", project)
    install(admin.entry, issuer.entry)
    const scoped = { ...policy, project }
    save(scoped, admin.proof(scoped))
    const flow = { ...snapshot, projectDir: project, workflow: workflow({ work: job([
      agentStep("edit", "builder", "Update the view.", { interactive: true }), step,
    ]) }, { builder: { agent: "build" } }) }
    const db = new Database(":memory:")
    try {
      runMigrations(db)
      const store = new Store(db)
      expect(store.enrollProject(project)).toBe(true)
      const { id: queue } = store.addEntry(project, "test")
      expect(store.claimEntry(queue, "one")).toBe(true)
      const scenarios = [{ path: "spec.md", requirement: "display", scenario: "active" }]
      const contract = "c".repeat(64)
      let sessions = 0
      const prompts: string[] = []
      const authority: AdmissionAuthority = {
        revokeClaim: async () => false, dispatchLost: async () => false, exclusive: (_, work) => work(),
        current: async () => {
          if (sessions && interruption === "unavailable") throw new Error("offline")
          return !sessions || interruption !== "withdrawn"
        },
        async issue(target) {
          const record: Admission = { target, authorization: "once", expiresAt: 100, base: "a".repeat(40), tree: "b".repeat(40),
            title: "Approved", prompt: "Keep the separate row.", reserved: [], scope: { reference: "scope", revision: 1 },
            delivery: { owner: "owner", value: null, request: { version: 1, project, queue, feature: "f", reference: "delivery",
              revision: 2, contract, scenarios } } }
          return { record, proof: issuer.proof(record) }
        },
      }
      const env: CorrectionEnvironment = { trust, providers, policyPath: file, admissionAuthority: authority, now: () => 1,
        workflow: () => ({ state: "valid", snapshot: flow }), exclusive: (_, work) => work(),
        inspect: async () => ({ contract, queue, scenarios, reserved: [], head: "d".repeat(40), clean: true,
          remote: "absent", unpublished: true, isolated: true, stopped: true }),
        publisher: { publish: async () => { throw new Error("unexpected publication") } } }
      expect(await admitQueued(store, env, authority, project, queue, "test", "one")).not.toBeNull()
      let elapsed = 0
      const engine = new Engine({ store, corrections: env, workflows: () => flow, clock: { now: () => Date.now() + elapsed },
        log: { log: () => {} }, process: realProcessRunner, actions: { execute: async () => { throw new Error("Unexpected action") } },
        sessions: { createSession: async () => { sessions++; return { id: "new" } },
          prompt: async input => {
            prompts.push(input.text)
            if ((interruption === "lost answer" || interruption === "answer timeout") && prompts.length === 1) return
            if (interruption === "answer timeout") {
              elapsed = 86400000
              await engine.reconcile()
              return
            }
            throw new Error("lost response")
          },
          status: async () => "idle", abort: async () => {}, note: async () => {}, sessionExists: async () => true } })
      if (interruption === "resume outage") {
        await engine.pause("f")
        authority.exclusive = async () => { throw new Error("offline") }
        await engine.resume("f")
        await engine.reconcile()
        expect(store.getEscalation("f")).toBe("authority_unavailable")
        expect(sessions).toBe(0)
        expect(store.listRuns("f")).toEqual([])
        return
      }
      await engine.reconcile()
      if (interruption === "lost answer" || interruption === "answer timeout") {
        const runId = store.getActiveRun("f")!.id
        await engine.report({ runId, ask: "Which label?" })
        await engine.answer(runId, "Keep the approved row")
        await engine.reconcile()
        expect(prompts).toHaveLength(2)
        expect(store.listAnswerDeliveries("f")[0]?.status).toBe("unknown")
        expect(store.getEscalation("f")).toBe("dispatch_uncertain")
        return
      }
      await engine.reconcile()
      expect(sessions).toBe(1)
      expect(prompts).toHaveLength(interruption === "lost response" ? 1 : 0)
      if (prompts.length) expect(prompts[0]).toContain("Keep the separate row.")
      expect(store.getActiveRun("f")).toBeNull()
      expect(store.getEscalation("f")).toBe(interruption === "withdrawn" ? "approval_withdrawn" :
        interruption === "unavailable" ? "authority_unavailable" : "dispatch_uncertain")
    } finally { db.close() }
  })
}

for (const transport of ["native", "acp"] as const) for (const interruption of ["pause", "revocation", "answer"]) {
test(`${transport} checks the decision and excludes old advice during ${interruption}`, async () => {
  const { trust, install, signer, snapshot, policy, file, providers, save, workflowDigest, step } = fixture()
  const caller = key("correct", "correct")
  install(signer.entry, caller.entry)
  const flow = { ...snapshot, workflow: workflow({ work: job([
    agentStep("edit", "builder", "Update the view.", { interactive: true }), step,
  ]) }, { builder: { agent: "build" } }) }
  save(policy)
  const db = new Database(":memory:")
  try {
    runMigrations(db)
    const store = new Store(db)
    const state = featureState({}, { id: "f", slug: "local", projectDir: "p", status: "paused", branch: "local", worktree: "/test",
      title: "Obsolete advice", sessionId: "old-parent" })
    db.run(`INSERT INTO feature(id,slug,project_dir,title,workflow,state,status,time_created,time_updated,workflow_digest)
      VALUES('f','local','p','test','test',?,'paused',1,1,?)`, [JSON.stringify(state), workflowDigest])
    db.run(`INSERT INTO change_queue_entry(id,project_dir,change,position,status,feature_id,time_created,time_updated)
      VALUES('q','p','local',7,'running','f',1,1)`)
    const scenarios = [{ path: "spec.md", requirement: "display", scenario: "active" }]
    const contract = "c".repeat(64)
    const head = "a".repeat(40)
    const env: CorrectionEnvironment = { trust, providers, policyPath: file, now: () => 1, workflow: () => ({ state: "valid", snapshot: flow }),
      exclusive: (_, work) => work(), inspect: async () => ({ contract, queue: "q", scenarios, reserved: scenarios,
        clean: true, stopped: true, unpublished: true, isolated: true, remote: "absent", head }) }
    const payload = { revision: 0, head, decision: { version: 1, project: "p", feature: "f", queue: "q", contract,
      scenarios, reference: "decision", revision: 1 } }
    const proof = caller.proof({ feature: "f", requestId: "once", expiresAt: 100, payloadDigest: contentDigest(payload) })
    expect(await correct(store, env, "f", { payload, proof, expiresAt: 100, requestId: "once" })).toBe("accepted")
    const prompts: string[] = []
    const created: string[] = []
    const sessions: SessionClient = {
      prepare: async () => ({ ok: true, reservationId: "local", capabilities: { parentSessions: false, nonInferentialNotes: false, promptConfirmation: "submitted" } }),
      ensureParentSession: async () => ({ id: "old-parent" }),
      createSession: async input => {
        created.push(JSON.stringify(input))
        db.run("UPDATE run SET recover_notes='Obsolete advice' WHERE id=?", [input.runId!])
        if (interruption === "revocation") install(caller.entry)
        if (interruption === "pause") await engine.pause("f")
        return { id: "new" }
      },
      prompt: async input => { prompts.push(input.text) }, status: async () => "idle", abort: async () => {},
      note: async () => {}, sessionExists: async () => true,
    }
    const engine = new Engine({ store, corrections: env, workflows: () => flow, clock: { now: Date.now },
      log: { log: () => {} }, process: realProcessRunner, actions: { execute: async () => { throw new Error("Unexpected action") } },
      sessions, acpSessions: sessions, releaseAcpReservation: async () => {},
      runners: transport === "native" ? undefined : { default: "native", projects: { p: "local" },
        acp: { local: { command: "/usr/bin/true", args: [], allowedRoots: ["/test"], maxConcurrent: 1,
          permissions: { allowKinds: [] }, bindings: { build: { mode: "build" } } } },
        reportBridge: { command: "/usr/bin/true", args: [] } } })
    await engine.reconcile()
    expect(created).toHaveLength(1)
    expect(created[0]).not.toContain("old-parent")
    expect(created[0]).not.toContain("Obsolete advice")
    if (interruption !== "answer") {
      expect(prompts).toEqual([])
      expect(store.listRuns("f")[0]?.status).toBe("uncertain")
      expect(store.getActiveRun("f")).toBeNull()
      await engine.reconcile()
      expect(created).toHaveLength(1)
      expect(prompts).toEqual([])
      return
    }
    const runId = store.getActiveRun("f")!.id
    expect(store.getRunById(runId)?.recoverNotes).toBe("Obsolete advice")
    expect(prompts[0]).not.toContain("Obsolete advice")
    await engine.report({ runId, ask: "Which label?" })
    await engine.answer(runId, "Use another label")
    expect(prompts).toHaveLength(2)
    for (const prompt of prompts) expect(prompt).toContain(JSON.stringify(store.clarification("f")!.decision))
    expect(prompts[1]).not.toContain("Treat the answers as binding decisions")
    await engine.report({ runId, ask: "Which color?" })
    install(caller.entry)
    await engine.answer(runId, "Blue")
    expect(prompts).toHaveLength(2)
    expect(store.getFeature("f")?.status).toBe("paused")
    expect(store.listAnswerDeliveries("f").some(d => d.notes === "Blue" && d.status === "pending")).toBe(true)
  } finally { db.close() }
})
}

for (const cleanup of ["confirmed", "wrong-head", "not-removed"]) test(`repair repeats human approval before push, create, update and merge with fresh evidence: ${cleanup}`, async () => {
  const { trust, install, signer, snapshot, policy, file, providers, save, workflowDigest } = fixture()
  const caller = key("correct", "correct")
  install(signer.entry, caller.entry)
  const steps = [actionStep("send", "git/push@v1", { with: { branch: "local" } }),
    actionStep("open", "github/pr-create@v1", { with: { head: "local", title: "Update" } }),
    actionStep("update", "git/push@v1", { with: { branch: "local" } }),
    actionStep("merge", "github/pr-merge@v1", { with: { pr: "{{ steps.open.outputs.number }}" } })]
  const original = Object.values(snapshot.actionBindings)[0]!
  const remove = actionStep("remove", "git/worktree-remove@v1", { with: { path: "test" } })
  const bindings = [...steps, remove].map(step => {
    const name = step.uses.split("@")[0]!
    const inputs = Object.fromEntries(Object.keys(step.with).map(key => [key, { type: "string", presence: "required" } as const]))
    const manifest = { ...original.manifest, name, inputs, run: { kind: "inprocess" as const, handler: name } }
    return { ...original, jobId: step === remove ? "cleanup" : "work", stepId: step.id, uses: step.uses, manifest, digest: computeActionDigest(manifest) }
  })
  const flow: WorkflowSnapshot = { ...snapshot, workflow: workflow({
    edit: job([commandStep("edit", ["edit"])]),
    review: job([commandStep("review", ["review"], { outcomes: { done: { kind: "next" }, reject: rerunJobs(["edit"], 1) } })], ["edit"]),
    approval: job([humanStep("confirm", { prompt: "Check the revised work.", outcomes: { approved: { kind: "next" } } })], ["review"]),
    work: job(steps, ["approval"]),
    cleanup: job([remove, { ...commandStep("sync", ["sync"]), cwd: "p" }], ["work"]),
  }, {}),
    actionBindings: Object.fromEntries(bindings.map(b => [JSON.stringify([b.jobId, b.stepId]), b])) }
  save({ ...policy, restart: ["edit"], repair: { job: "review", step: "review", outcome: "reject" },
    boundaries: steps.map((step, i) => ({ job: "work", step: step.id, operation: ["push", "create", "push", "merge"][i] })) })
  const db = new Database(":memory:")
  try {
    runMigrations(db)
    const store = new Store(db)
    const state = featureState({}, { id: "f", slug: "local", projectDir: "p", status: "paused", branch: "local", worktree: "test" })
    db.run(`INSERT INTO feature(id,slug,project_dir,title,workflow,state,status,time_created,time_updated,workflow_digest)
      VALUES('f','local','p','test','test',?,'paused',1,1,?)`, [JSON.stringify(state), workflowDigest])
    db.run(`INSERT INTO change_queue_entry(id,project_dir,change,position,status,feature_id,time_created,time_updated)
      VALUES('q','p','local',7,'running','f',1,1)`)
    const scenarios = ["active", "finished"].map(scenario => ({ path: "spec.md", requirement: "display", scenario }))
    const contract = "c".repeat(64)
    const first = "a".repeat(40)
    let head = first
    const update = "b".repeat(40)
    const commands: string[] = []
    let remoteHead: string | null = null
    let pr: number | null = null
    const calls: string[] = []
    let removed = false
    const env: CorrectionEnvironment = { trust, providers, policyPath: file, now: () => 1, workflow: () => ({ state: "valid", snapshot: flow }),
      inspectMerged: async (_, sha) => {
        if (!removed || sha !== "d".repeat(40)) return null
        return { contract, queue: "q", scenarios, reserved: scenarios, clean: true, stopped: true, unpublished: false,
          isolated: true, remote: "present", head: cleanup === "wrong-head" ? first : sha }
      },
      exclusive: (_, work) => work(), inspect: async () => removed ? null : ({ contract, queue: "q", scenarios, reserved: scenarios,
        clean: true, stopped: true, unpublished: remoteHead === null, isolated: true, remote: remoteHead ? "present" : "absent",
        head: pr ? update : head, publication: { reviewedHead: pr ? update : head, archiveMatches: true, remoteHead, base: "main", pr } }),
      publisher: { publish: async request => {
        calls.push(request.operation)
        if (request.operation === "push") {
          remoteHead = request.verifiedHead
          return { ok: true, outputs: { sha: remoteHead } }
        }
        if (request.operation === "create") {
          pr = 42
          return { ok: true, outputs: { number: pr } }
        }
        if (request.verifiedHead !== update || request.verifiedRemoteHead !== update || request.pr !== 42) throw new Error("Wrong merge target")
        return { ok: true, outputs: { merged_sha: "d".repeat(40) } }
      } } }
    const payload = { revision: 0, head, decision: { version: 1, project: "p", feature: "f", queue: "q", contract,
      scenarios, reference: "repair-once", revision: 1 } }
    const proof = caller.proof({ feature: "f", requestId: "once", expiresAt: 100, payloadDigest: contentDigest(payload) })
    expect(await correct(store, env, "f", { payload, proof, expiresAt: 100, requestId: "once" })).toBe("accepted")
    const engine = new Engine({ store, corrections: env, workflows: () => flow, clock: { now: Date.now },
      log: { log: () => {} }, process: { ...realProcessRunner, shell: async command => {
        commands.push(command)
        if (command === "edit" && commands.length > 1) head = "c".repeat(40)
        return { code: 0, stdout: "", stderr: "", output: "" }
      } }, actions: { execute: async (binding, ctx) => {
        if (binding.stepId !== "remove" || ctx.workdir !== "p") throw new Error("Unexpected cleanup")
        removed = cleanup !== "not-removed"
        return { ok: true, outputs: { removed } }
      } },
      sessions: { createSession: async () => { throw new Error("Unexpected agent") }, prompt: async () => {},
        status: async () => "missing", abort: async () => {}, note: async () => {}, sessionExists: async () => false } })
    await engine.reconcile()
    await engine.settleActions()
    expect(store.getFeature("f")?.status).toBe("waiting_human")
    await engine.approve("f", "First review")
    await engine.settleActions()
    expect(commands).toEqual(["edit", "review", "edit", "review"])
    expect(calls).toEqual([])
    const repeated = store.getFeature("f")!
    expect(repeated.status).toBe("waiting_human")
    expect(repeated.jobs.approval?.steps.confirm?.outputs.notes).toBeUndefined()
    expect(repeated.jobs.approval?.steps.confirm?.outputs.prompt).toBe("Check the revised work.")
    expect(store.deliveryGuard("f")?.decision.request.reference).toBe("repair-once")
    expect(repeated.jobs.review?.reruns.review).toBe(1)
    install(caller.entry)
    expect(await engine.approve("f", "Invalid review")).toContain("Cannot verify")
    expect(store.getFeature("f")?.status).toBe("paused")
    expect(store.getFeature("f")?.jobs.approval?.steps.confirm?.outputs.notes).toBeUndefined()
    expect(calls).toEqual([])
    install(signer.entry, caller.entry)
    await engine.resume("f")
    expect(store.getFeature("f")?.status).toBe("waiting_human")
    await engine.approve("f", "Second review")
    await engine.settleActions()
    expect(calls).toEqual(["push", "create", "push", "merge"])
    expect(new Store(db).getFeature("f")?.pr).toBe(42)
    expect(db.query("SELECT pr FROM feature WHERE id='f'").get()).toEqual({ pr: 42 })
    expect(commands.includes("sync")).toBe(cleanup === "confirmed")
    expect(store.getFeature("f")?.status).toBe(cleanup === "confirmed" ? "done" : cleanup === "wrong-head" ? "paused" : "escalated")
    expect(db.query("SELECT candidate, json_array_length(records) AS n FROM correction_evidence ORDER BY rowid").all())
      .toEqual([first, head, head, update, update].map(candidate => ({ candidate, n: 2 })))
  } finally { db.close() }
})

test("the engine repairs a verified failure once in the same delivery and escalates the next failure", async () => {
  const { dir, trust, install, signer, snapshot, policy, file, providers, save, workflowDigest, step } = fixture()
  const caller = key("correct", "correct")
  install(signer.entry, caller.entry)
  const flow = { ...snapshot, workflow: workflow({
    edit: job([commandStep("edit", ["edit"])]),
    review: job([commandStep("review", ["review"], { outcomes: { done: { kind: "next" }, reject: rerunJobs(["edit"], 1) } })], ["edit"]),
    work: job([step], ["review"]),
  }, {}) }
  save({ ...policy, restart: ["edit"], repair: { job: "review", step: "review", outcome: "reject" } })
  const db = new Database(join(dir, "repair.db"))
  try {
    runMigrations(db)
    const store = new Store(db)
    const state = featureState({}, { id: "f", slug: "local", projectDir: "p", status: "paused", branch: "local", worktree: "test" })
    db.run(`INSERT INTO feature(id,slug,project_dir,title,workflow,state,status,time_created,time_updated,workflow_digest)
      VALUES('f','local','p','test','test',?,'paused',1,1,?)`, [JSON.stringify(state), workflowDigest])
    db.run(`INSERT INTO change_queue_entry(id,project_dir,change,position,status,feature_id,time_created,time_updated)
      VALUES('q','p','local',7,'running','f',1,1)`)
    const scenarios = [{ path: "spec.md", requirement: "display", scenario: "active" }]
    const contract = "c".repeat(64)
    const decision = { version: 1, project: "p", feature: "f", queue: "q", contract, scenarios, reference: "missing-behavior", revision: 1 }
    let head = "a".repeat(40)
    const commands: string[] = []
    let publications = 0
    const env: CorrectionEnvironment = { trust, providers, policyPath: file, now: () => 1, workflow: () => ({ state: "valid", snapshot: flow }),
      exclusive: (_, work) => work(), publisher: { publish: async () => { publications++; return { ok: true, outputs: {} } } },
      inspect: async () => ({ contract, queue: "q", scenarios, reserved: scenarios, clean: true, stopped: true, unpublished: true,
        isolated: true, remote: "absent", head, publication: { reviewedHead: head, archiveMatches: true, remoteHead: null, base: "main", pr: null } }) }
    const signed = (items: typeof scenarios) => {
      const payload = { revision: 0, head, decision: { ...decision, scenarios: items } }
      const proof = caller.proof({ feature: "f", requestId: "once", expiresAt: 100, payloadDigest: contentDigest(payload) })
      return { payload, proof, expiresAt: 100, requestId: "once" }
    }
    expect(await correct(store, env, "f", signed([{ ...scenarios[0]!, requirement: "new" }]))).toBe("scope_revision_required")
    expect(store.getFeature("f")?.status).toBe("paused")
    const body = signed(scenarios)
    const child = await realProcessRunner.exec([process.execPath, join(import.meta.dir, "test/correction/accept.ts")], {
      cwd: dir, exactEnv: true, timeoutMs: 3000, stdin: JSON.stringify({ flow, inspection: await env.inspect(state), body }),
    })
    expect(child.code).toBe(0)
    expect(child.stdout.trim()).toBe("accepted")
    expect(await correct(store, env, "f", body)).toBe("duplicate")
    expect(store.correctionIntent("f")).toHaveLength(1)
    expect(store.listRuns("f")).toHaveLength(0)
    let now = Date.now()
    const engine = new Engine({ store, corrections: env, workflows: () => flow, clock: { now: () => now },
      log: { log: () => {} }, process: { exec: async () => { throw new Error("Unexpected process") }, shell: async command => {
        commands.push(command)
        if (command === "edit") head = (commands.length === 1 ? "b" : "c").repeat(40)
        return { code: 0, stdout: "", stderr: "", output: "" }
      } }, actions: { execute: async () => { publications++; return { ok: false, error: "Unexpected ordinary action" } } },
      sessions: { createSession: async () => { throw new Error("Unexpected agent") }, prompt: async () => {},
        status: async () => "missing", abort: async () => {}, note: async () => {}, sessionExists: async () => false } })
    const retry = store.scheduleRetry({ featureId: "f", jobId: "edit", stepId: "edit", attempts: 1,
      startedAt: now, nextAttemptAt: now + 60000, delayMs: 60000, scheduleSource: "backoff",
      maxAttempts: 3, maxElapsedMs: 600000, failure: { class: "transient_upstream", diagnostic: "503", source: "command" } })!
    await engine.reconcile()
    await engine.settleActions()
    expect(commands).toEqual([])
    expect(store.correctionIntent("f")).toEqual([])
    now += 59999
    await engine.reconcile()
    expect(commands).toEqual([])
    expect(store.getOpenRetryEpisode("f", "edit", "edit")?.id).toBe(retry.id)
    now++
    await engine.reconcile()
    await engine.settleActions()
    expect(store.correctionIntent("f")).toEqual([])
    await engine.resume("f")
    await engine.reconcile()
    expect(commands).toEqual(["edit", "review", "edit", "review"])
    expect(publications).toBe(0)
    expect(store.getFeature("f")?.status).toBe("escalated")
    expect(engine.recoverableTargets("f")).toEqual([])
    const exhausted = store.correctionIdentity("f")
    expect((await engine.recover("f", { notes: "Retry the failed check", all: true })).ok).toBe(false)
    await engine.reconcile()
    expect(store.correctionIdentity("f")).toEqual(exhausted)
    expect(commands).toEqual(["edit", "review", "edit", "review"])
    expect(db.query("SELECT DISTINCT candidate FROM correction_evidence ORDER BY candidate").all()).toEqual([
      { candidate: "b".repeat(40) }, { candidate: "c".repeat(40) },
    ])
    expect(store.getTransitions("f").filter(t => t.decisions.some(d => d.kind === "escalate"))).toHaveLength(1)
    expect(db.query("SELECT feature_id, position FROM change_queue_entry").all()).toEqual([{ feature_id: "f", position: 7 }])
  } finally { db.close() }
})

const accountTest = process.geteuid?.() === 0 && existsSync("/usr/bin/setpriv") ? test : test.skip
accountTest("a fixed provider client drops privileges and cannot read daemon files or use a changed client", async () => {
  const { dir, trust } = setup()
  chmodSync(dir, 0o711)
  for (const name of ["database", "keys", "publisher"]) writeFileSync(join(dir, name), "fixture", { mode: 0o600 })
  const path = join(dir, "client")
  const code = `#!/bin/sh
set -eu
case "$1" in
  decision) account=65534 ;;
  evidence) account=65533 ;;
  *) exit 1 ;;
esac
exec /usr/bin/setpriv --no-new-privs --reuid="$account" --regid="$account" --clear-groups --bounding-set=-all -- /bin/sh ./probe "$account"
`
  writeFileSync(path, code, { mode: 0o700 })
  writeFileSync(join(dir, "probe"), `set -eu
test "$(/usr/bin/id -u)" = "$1"
test "$(/usr/bin/id -G)" = "$1"
for name in database keys publisher; do
  if /bin/cat "$name" >/dev/null 2>&1 || test -w "$name"; then exit 2; fi
done
test ! -w .
test -z "\${GH_TOKEN-}"
/bin/cat
`, { mode: 0o644 })
  const executor = new ProviderClient(trust, realProcessRunner, { path, digest: createHash("sha256").update(code).digest("hex") })
  const provider = { path: join(dir, "not-executed"), digest: "b".repeat(64), timeoutMs: 2000 }
  for (const role of ["decision", "evidence"] as const) {
    const result = await executor.invoke(role, provider, "fixture", "n")
    expect(result.code).toBe(0)
    expect(result.stdout).toBe("fixture")
  }
  writeFileSync(path, "changed")
  await expect(executor.invoke("decision", provider, "fixture", "n")).rejects.toThrow("Unverified provider client")
})

test("each service checks the role, local program and request before execution", async () => {
  const { trust, policy, snapshot, save, file, providers } = fixture()
  let executions = 0
  const unexpected = { ...realProcessRunner, exec: async () => { executions++; throw new Error("Unexpected execution") } }
  const decision = new ProviderService("decision", policy.decision, trust, unexpected)
  const evidence = new ProviderService("evidence", policy.evidence, trust, unexpected)
  save(policy)
  const loaded = providers.load(file, snapshot)!.policy
  const scenarios = [{ path: "spec.md", requirement: "display", scenario: "active" }]
  const request = { version: 1 as const, project: "p", feature: "f", queue: "q", contract: "c".repeat(64),
    scenarios, reference: "ok", revision: 1 }
  const verified = await providers.resolve(loaded, request, true)
  expect(verified?.value).toBe("approved")
  const input = { version: 1 as const, runId: "fresh", candidate: "a".repeat(40), decision: verified!, scenarios }
  expect(await providers.verify(loaded, input)).toHaveLength(1)
  await expect(evidence.handle("decision", policy.evidence.digest, canonical(request))).rejects.toThrow("Unverified")
  await expect(evidence.handle("evidence", policy.decision.digest, canonical(input))).rejects.toThrow("Unverified")
  await expect(evidence.handle("evidence", policy.evidence.digest, canonical(request))).rejects.toThrow("Invalid")
  await expect(decision.handle("decision", policy.decision.digest, canonical({ ...request, path: "other" }))).rejects.toThrow("Invalid")
  for (const bad of [canonical(request) + "\n", canonical({ ...request, revision: 0 }),
    canonical({ ...request, scenarios: [...scenarios, ...scenarios] }), canonical({ ...request, scenarios: [null] }),
    canonical({ ...request, scenarios: [{ ...scenarios[0], account: "other" }] })]) {
    await expect(decision.handle("decision", policy.decision.digest, bad)).rejects.toThrow("Invalid")
  }
  for (const bad of [{ ...input, candidate: "main" }, { ...input, decision: { ...verified, path: "other" } },
    { ...input, decision: { ...verified, request: { ...request, contract: "" } } },
    { ...input, scenarios: [{ ...scenarios[0], scenario: "unrelated" }] }]) {
    await expect(evidence.handle("evidence", policy.evidence.digest, canonical(bad))).rejects.toThrow("Invalid")
  }
  writeFileSync(policy.evidence.path, "changed")
  await expect(evidence.handle("evidence", policy.evidence.digest, canonical(input))).rejects.toThrow("Unverified")
  expect(executions).toBe(0)
})

test("signed service outputs bind role, request and nonce and keep consent and evidence signers apart", async () => {
  const { trust, install, signer, policy, snapshot, save, file } = fixture()
  const pair = (id: string, operation: string, principal: string) => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    return { entry: { id, principal, project: "p", operation, spki: publicKey.export({ type: "spki", format: "der" }).toString("base64") },
      signer: { keyId: id, key: privateKey } }
  }
  const decisionKey = pair("decider", "decision", "paperclip")
  const evidenceKey = pair("observer", "evidence", "qa")
  install(signer.entry, decisionKey.entry, evidenceKey.entry)
  const signedPolicy = { ...policy, decision: { ...policy.decision, signer: "decider" }, evidence: { ...policy.evidence, signer: "observer" } }
  save(signedPolicy)
  const services = {
    decision: new ProviderService("decision", signedPolicy.decision, trust, realProcessRunner, decisionKey.signer),
    evidence: new ProviderService("evidence", signedPolicy.evidence, trust, realProcessRunner, evidenceKey.signer),
  }
  let tamper: (stdout: string, nonce: string) => string = stdout => stdout
  let route: "decision" | "evidence" | null = null
  const providers = new CorrectionProviders(trust, { invoke: async (role, provider, stdin, nonce) => {
    const result = await services[route ?? role].handle(route ?? role, provider.digest, stdin, nonce)
    return { ...result, stdout: tamper(result.stdout, nonce) }
  } }, [], true)
  expect(new CorrectionProviders(trust, fixtureExecutor, [], true).load(file, snapshot)?.digest).toBeDefined()
  save(policy)
  expect(new CorrectionProviders(trust, fixtureExecutor, [], true).load(file, snapshot)).toBeNull()
  save(signedPolicy)
  const loaded = providers.load(file, snapshot)!.policy
  const scenarios = [{ path: "spec.md", requirement: "display", scenario: "active" }]
  const request = { version: 1 as const, project: "p", feature: "f", queue: "q", contract: "c".repeat(64), scenarios, reference: "ok", revision: 1 }
  const decision = await providers.resolve(loaded, request, true)
  expect(decision?.value).toBe("approved")
  const input = { version: 1 as const, runId: "fresh", candidate: "a".repeat(40), decision: decision!, scenarios }
  expect(await providers.verify(loaded, input)).toHaveLength(1)
  let captured = ""
  tamper = stdout => (captured = stdout)
  await providers.resolve(loaded, request, true)
  const forged = (change: (signed: any) => void) => (stdout: string) => {
    const signed = JSON.parse(stdout)
    change(signed)
    return JSON.stringify(signed)
  }
  for (const attack of [
    () => JSON.parse(captured).document.output,
    () => captured,
    forged(s => { s.document.output = s.document.output.replace("owner", "intruder") }),
    forged(s => { s.proof.keyId = "observer" }),
  ]) {
    tamper = attack
    expect(await providers.resolve(loaded, request, true)).toBeNull()
  }
  tamper = stdout => stdout
  route = "evidence"
  expect(await providers.resolve(loaded, request, true)).toBeNull()
  route = null
  install(signer.entry, decisionKey.entry, { ...evidenceKey.entry, principal: "paperclip" })
  expect(await providers.resolve(loaded, request, true)).toBeNull()
  install(signer.entry, decisionKey.entry, evidenceKey.entry)
  expect(await providers.verify(loaded, input)).toHaveLength(1)
})

function processFixture() {
  const setup = fixture()
  const { dir, trust, policy, save } = setup
  const script = (name: string, code: string) => {
    const path = join(dir, name + ".ts")
    const bytes = `#!${process.execPath}\n${code}`
    writeFileSync(path, bytes, { mode: 0o700 })
    return { path, digest: createHash("sha256").update(bytes).digest("hex") }
  }
  const runner = JSON.stringify(join(import.meta.dir, "src/process.ts"))
  for (const role of ["decision", "evidence"] as const) {
    script(role, `
      import { ProviderService } from ${JSON.stringify(join(import.meta.dir, "src/correction-provider.ts"))}
      import { FixtureTrust } from ${JSON.stringify(join(import.meta.dir, "test/correction/fixture-trust.ts"))}
      import { realProcessRunner } from ${runner}
      const service = new ProviderService("${role}", ${JSON.stringify(policy[role])}, new FixtureTrust(import.meta.dir), realProcessRunner)
      const result = await service.handle(process.argv[2], process.argv[3], await Bun.stdin.text())
      console.log(result.stdout)
      process.exitCode = result.code
    `)
    policy[role].timeoutMs = 3000
  }
  const client = script("client", `
    import { realProcessRunner } from ${runner}
    const [role, digest] = process.argv.slice(2)
    const path = role === "decision" ? "decision.ts" : "evidence.ts"
    const result = await realProcessRunner.exec([import.meta.dir + "/" + path, role, digest], {
      cwd: import.meta.dir, exactEnv: true, env: { LANG: "C" }, stdin: await Bun.stdin.text(), timeoutMs: 2000 })
    console.log(result.stdout)
    process.exitCode = result.code
  `)
  const providers = new CorrectionProviders(trust, new ProviderClient(trust, realProcessRunner, client), [])
  save(policy)
  return { ...setup, providers }
}

test("the pinned client routes to separate service processes and refuses a missing or mismatched service", async () => {
  const { dir, providers, file, snapshot } = processFixture()
  const loaded = providers.load(file, snapshot)!.policy
  const scenarios = [{ path: "spec.md", requirement: "display", scenario: "active" }]
  const request = { version: 1 as const, project: "p", feature: "f", queue: "q", contract: "c".repeat(64),
    scenarios, reference: "ok", revision: 1 }
  const decision = await providers.resolve(loaded, request, true)
  expect(decision?.value).toBe("approved")
  const input = { version: 1 as const, runId: "fresh", candidate: "a".repeat(40), decision: decision!, scenarios }
  expect(await providers.verify(loaded, input)).toHaveLength(1)
  expect(await providers.evaluate(loaded, { ...input, runId: "error" })).toBeNull()
  writeFileSync(join(dir, "evidence.ts"), readFileSync(join(dir, "decision.ts")))
  expect(await providers.evaluate(loaded, input)).toBeNull()
  rmSync(join(dir, "decision.ts"))
  expect(await providers.resolve(loaded, request, true)).toBeNull()
})

async function localPublication(dir: string) {
  const worktree = join(dir, "work")
  const directory = mkdtempSync(join(dir, "mirror-"))
  const destination = join(dir, "destination.git")
  const git = async (...args: string[]) => {
    const result = await realProcessRunner.exec(["git", ...args], { cwd: dir, exactEnv: true,
      env: { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" } })
    if (result.code !== 0) throw new Error(result.stderr)
    return result.stdout.trim()
  }
  await git("init", "-q", "-b", "local", worktree)
  await git("-C", worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "candidate")
  const head = await git("-C", worktree, "rev-parse", "HEAD")
  await git("clone", "--bare", "--no-local", worktree, directory)
  await git("-C", directory, "remote", "remove", "origin")
  await git("init", "--bare", destination)
  let pushes = 0
  const offline: ProcessRunner = { async shell() { throw new Error("Unexpected shell") }, async exec(args, options) {
    if (args[0] !== "git") throw new Error("Unexpected program")
    const local = args.map(arg => arg === "https://github.com/org/project.git" ? destination :
      arg === "protocol.https.allow=always" ? "protocol.file.allow=always" : arg)
    if (args.includes("ls-remote") || args.includes("push")) {
      if (local[local.indexOf("--") + 1] !== destination) throw new Error("Unexpected destination")
      if (args.includes("push")) pushes++
    }
    return realProcessRunner.exec(local, options)
  } }
  const target = { repository: "org/project", branch: "local", feature: "f", directory, base: "main", token: "fixture" }
  return { git, worktree, head, offline, target, destination, pushes: () => pushes }
}

for (const mode of ["repair", "lost", "wrong-base", "missing", "withdrawn", "lost-checkout", "lost-command", "command-timeout"]) test(`admitted delivery before offline push: ${mode}`, async () => {
  const loseReply = mode === "lost"
  const { dir, trust, install, snapshot, policy, file, providers, save, step } = fixture()
  const local = await localPublication(dir)
  const { git, head, offline, target, destination } = local
  const worktree = join(dir, "candidate")
  await git("init", "-q", "-b", "main", dir)
  await git("fetch", local.worktree, "refs/heads/local:refs/heads/seed")
  const admin = key("policy", "policy", dir)
  const issuer = key("admit", "admit", dir)
  const caller = key("correct", "correct", dir)
  install(admin.entry, issuer.entry, caller.entry)
  const checkout = actionStep("checkout", "git/worktree@v1", { with: { branch: "local", base: "seed", dir: worktree } })
  const manifest: ActionManifest = { name: "git/worktree", version: "1.0.0", capabilities: [], outputs: {},
    inputs: { branch: { type: "string", presence: "required" }, base: { type: "string", presence: "required" }, dir: { type: "string", presence: "required" } },
    run: { kind: "inprocess", handler: "git/worktree" } }
  const bindings = { ...snapshot.actionBindings }
  bindings[JSON.stringify(["prepare", "checkout"])] = { ...Object.values(snapshot.actionBindings)[0]!,
    jobId: "prepare", stepId: "checkout", uses: checkout.uses, manifest, digest: computeActionDigest(manifest) }
  const flow = { ...snapshot, projectDir: dir, actionBindings: bindings, workflow: workflow({
    prepare: job([checkout]),
    edit: job([commandStep("edit", ["edit"])], ["prepare"]),
    review: job([commandStep("review", ["review"], { outcomes: { done: { kind: "next" }, reject: rerunJobs(["edit"], 1) } })], ["edit"]),
    approval: job([humanStep("confirm", { prompt: "Check the revision.", outcomes: { approved: { kind: "next" } } })], ["review"]),
    work: job([step], ["approval"]),
  }, {}) }
  const scoped = { ...policy, project: dir, restart: ["edit"], repair: { job: "review", step: "review", outcome: "reject" } }
  save(scoped, admin.proof(scoped))
  const db = new Database(":memory:")
  try {
    runMigrations(db)
    const store = new Store(db)
    expect(store.enrollProject(dir)).toBe(true)
    const { id: queue } = store.addEntry(dir, "local")
    expect(store.claimEntry(queue, "one")).toBe(true)
    const scenarios = [{ path: "spec.md", requirement: "display", scenario: "active" }]
    const contract = "c".repeat(64)
    const request = { version: 1 as const, project: dir, feature: "f", queue, revision: 1, contract, scenarios,
      reference: mode === "missing" ? "incomplete" : `fail-${head}` }
    let approved = true
    const authority: AdmissionAuthority = {
      exclusive: correctionLock(dir), revokeClaim: async () => false, dispatchLost: async () => false, current: async () => approved,
      async issue(target) {
        const record: Admission = { target, authorization: "unique", expiresAt: 100, base: mode === "wrong-base" ? "b".repeat(40) : head, tree: await git("-C", local.worktree, "rev-parse", "HEAD^{tree}"),
          title: "Approved", prompt: "Keep the separate row.", reserved: scenarios, scope: { reference: "scope", revision: 1 },
          delivery: { owner: "owner", value: null, request } }
        return { record, proof: issuer.proof(record) }
      },
    }
    const inspect = gitInspection({ id: "f", projectDir: dir, branch: "local", worktree, repository: target.repository }, realProcessRunner, offline,
        async (reviewedHead, remoteHead) => ({ contract, queue, scenarios, reserved: scenarios, stopped: true, isolated: true,
          unpublished: remoteHead === null, publication: { reviewedHead, remoteHead, archiveMatches: true, base: "main", pr: null } }))
    const env: CorrectionEnvironment = { trust, providers, policyPath: file, admissionAuthority: authority, now: () => 1,
      workflow: () => ({ state: "valid", snapshot: flow }), exclusive: correctionLock(dir),
      inspect: async state => state.worktree ? inspect(state) : { contract, queue, scenarios, reserved: scenarios, head,
        clean: true, isolated: true, stopped: true, remote: "absent", unpublished: true },
      publisher: { publish: async input => {
        const result = await publishFromMirror(offline, target, input)
        if (loseReply) throw new Error("lost reply")
        return result
      } } }
    expect(await admitQueued(store, env, authority, dir, queue, "local", "one")).not.toBeNull()
    const commands: string[] = []
    let elapsed = 0
    const engine = new Engine({ store, corrections: env, workflows: () => flow, clock: { now: () => Date.now() + elapsed }, log: { log: () => {} },
      process: { ...realProcessRunner, shell: async command => {
        commands.push(command)
        if (mode === "lost-command") throw new Error("Command result lost")
        if (mode === "command-timeout") {
          elapsed = 86400000
          await engine.reconcile()
        }
        if (command === "edit" && commands.length > 1) {
          expect(local.pushes()).toBe(0)
          await git("-C", worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "repair")
          await git("-C", target.directory, "fetch", worktree, "refs/heads/local:refs/heads/local")
        }
        return { code: 0, stdout: "", stderr: "", output: "" }
      } }, actions: { execute: async (binding, ctx) => {
        if (binding.manifest.name !== "git/worktree") throw new Error("Unexpected ordinary action")
        const result = await gitWorktree(ctx, { process: offline, log: { log: () => {} }, now: Date.now, sleep: async () => {}, runLog: () => {} })
        if (result.status !== "succeeded") throw new Error("Checkout failed")
        if (mode === "lost-checkout") throw new Error("Checkout result lost")
        return { ok: true, outputs: result.outputs ?? {} }
      } },
      sessions: { createSession: async () => { throw new Error("Unexpected agent") }, prompt: async () => {},
        status: async () => "missing", abort: async () => {}, note: async () => {}, sessionExists: async () => false } })
    let pause: Promise<void> | undefined
    const unsubscribe = store.onChange(() => {
      if (loseReply && store.getFeature("f")?.jobs.prepare?.status === "succeeded") {
        unsubscribe()
        pause = engine.pause("f")
      }
    })
    await engine.reconcile()
    await engine.settleActions()
    unsubscribe()
    await pause
    if (mode === "lost-command" || mode === "lost-checkout" || mode === "command-timeout") {
      await engine.reconcile()
      await engine.settleActions()
      expect(store.getEscalation("f")).toBe("dispatch_uncertain")
      expect(store.listRuns("f").filter(run => run.status === "uncertain")).toHaveLength(1)
      expect(store.getActiveRun("f")).toBeNull()
      expect(commands).toEqual(mode === "lost-checkout" ? [] : ["edit"])
      expect(local.pushes()).toBe(0)
      return
    }
    if (mode === "wrong-base") {
      expect(store.getEscalation("f")).toBe("contract_changed")
      expect(store.getFeature("f")?.worktree).toBeNull()
      expect(commands).toEqual([])
      expect(local.pushes()).toBe(0)
      return
    }
    expect(store.getFeature("f")).toMatchObject({ worktree, branch: "local" })
    expect(store.getEscalation("f")).toBeNull()
    if (loseReply) {
      expect(commands).toEqual([])
      const clarify = (requestId: string, extra = false) => {
        const decision = { ...request, revision: 2, scenarios: extra ? [...scenarios, { ...scenarios[0]!, scenario: "new" }] : scenarios }
        const payload = { revision: store.correctionIdentity("f")!.revision, head, decision }
        const proof = caller.proof({ feature: "f", requestId, expiresAt: 100, payloadDigest: contentDigest(payload) })
        return correct(store, env, "f", { payload, proof, expiresAt: 100, requestId })
      }
      expect(await clarify("extra", true)).toBe("scope_revision_required")
      expect(await clarify("once")).toBe("accepted")
      expect(store.admission("f")?.signed.record.delivery.value).toBeNull()
      expect(store.deliveryGuard("f")?.decision.value).toBe("approved")
      await engine.pause("f")
      expect(await clarify("twice")).not.toBe("accepted")
      await engine.resume("f")
    }
    expect(store.getFeature("f")?.status).toBe("waiting_human")
    expect(store.getFeature("f")?.jobs.approval?.steps.confirm?.outputs.prompt).toBe("Check the revision.")
    approved = mode !== "withdrawn"
    await engine.approve("f", "First review")
    await engine.settleActions()
    if (mode === "missing" || mode === "withdrawn") {
      await engine.reconcile()
      expect(store.getEscalation("f")).toBe(approved ? "evidence_missing" : "approval_withdrawn")
      expect(commands).toEqual(["edit", "review"])
      expect(local.pushes()).toBe(0)
      return
    }
    expect(store.getFeature("f")?.status).toBe("waiting_human")
    expect(store.getFeature("f")?.jobs.approval?.steps.confirm?.outputs.notes).toBeUndefined()
    expect(store.getFeature("f")?.jobs.approval?.steps.confirm?.outputs.prompt).toBe("Check the revision.")
    expect(local.pushes()).toBe(0)
    await engine.approve("f", "Review after repair")
    await engine.settleActions()
    await engine.reconcile()
    await engine.settleActions()
    expect(commands).toEqual(["edit", "review", "edit", "review"])
    expect(store.getFeature("f")?.jobs.review?.reruns.review).toBe(1)
    const repaired = await git("-C", worktree, "rev-parse", "HEAD")
    expect(repaired).not.toBe(head)
    expect(db.query("SELECT candidate FROM correction_evidence ORDER BY rowid").all()).toEqual([{ candidate: head }, { candidate: repaired }])
    expect(local.pushes()).toBe(1)
    expect(await git("-C", destination, "rev-parse", "refs/heads/local")).toBe(repaired)
    expect(store.getFeature("f")?.status).toBe(loseReply ? "escalated" : "done")
    expect(store.getEscalation("f")).toBe(loseReply ? "dispatch_uncertain" : null)
  } finally { db.close() }
})

test("signed correction checks the checkout and separate provider processes before one offline Git push", async () => {
  const { dir, trust, install, signer, snapshot, providers, file, workflowDigest } = processFixture()
  const caller = key("correct", "correct")
  install(signer.entry, caller.entry)
  const { git, worktree, head, offline, target, destination, pushes } = await localPublication(dir)
  const state = featureState({}, { id: "f", slug: "local", projectDir: "p", status: "paused", branch: "local", worktree })
  const scenarios = [{ path: "spec.md", requirement: "display", scenario: "active" }]
  const contract = "c".repeat(64)
  const env: CorrectionEnvironment = { trust, providers, policyPath: file, now: () => 1, exclusive: correctionLock(dir),
    workflow: () => ({ state: "valid", snapshot }), publisher: { publish: request => publishFromMirror(offline, target, request) },
    inspect: gitInspection({ ...state, repository: target.repository }, realProcessRunner, offline, async (_, remoteHead) => ({
      contract, queue: "q", scenarios, reserved: scenarios, stopped: true, isolated: true, unpublished: remoteHead === null,
      publication: { reviewedHead: head, remoteHead, archiveMatches: true, base: "main", pr: null },
    })) }
  const db = new Database(":memory:")
  try {
    runMigrations(db)
    const store = new Store(db)
    db.run(`INSERT INTO feature(id,slug,project_dir,title,workflow,state,status,time_created,time_updated,workflow_digest)
      VALUES('f','local','p','test','test',?,'paused',1,1,?)`, [JSON.stringify(state), workflowDigest])
    db.run(`INSERT INTO change_queue_entry(id,project_dir,change,position,status,feature_id,time_created,time_updated)
      VALUES('q','p','local',7,'running','f',1,1)`)
    const payload = { revision: 0, head, decision: { version: 1, project: "p", feature: "f", queue: "q", contract,
      scenarios, reference: "decision", revision: 1 } }
    const proof = caller.proof({ feature: "f", requestId: "once", expiresAt: 100, payloadDigest: contentDigest(payload) })
    const submit = () => correct(store, env, "f", { payload, proof, expiresAt: 100, requestId: "once" })
    const dirty = join(worktree, "untracked")
    writeFileSync(dirty, "work")
    expect(await submit()).toBe("unsafe_state")
    rmSync(dirty)
    await git("-C", destination, "fetch", worktree, "refs/heads/local:refs/heads/local")
    expect(await submit()).toBe("unsafe_state")
    await git("-C", destination, "update-ref", "-d", "refs/heads/local", head)
    expect(await submit()).toBe("accepted")
    const runId = store.claimRun({ featureId: "f", jobId: "work", stepId: "send", stepType: "action", attempt: 1 },
      store.correctionIdentity("f")!.revision)!
    const send = () => publishCorrected(store, env, runId, Object.values(snapshot.actionBindings)[0]!, {
      featureId: "f", jobId: "work", stepId: "send", inputs: { branch: "local" }, workdir: worktree, capabilities: [],
    })
    const service = join(dir, "evidence.ts")
    const original = readFileSync(service)
    writeFileSync(service, "process.exit(1)")
    expect(await send()).toBeNull()
    expect(pushes()).toBe(0)
    expect(db.query("SELECT candidate FROM correction_evidence").all()).toEqual([])
    writeFileSync(service, original)
    expect((await send())?.ok).toBe(true)
    expect(await git("-C", destination, "rev-parse", "refs/heads/local")).toBe(head)
    expect(db.query("SELECT candidate FROM correction_evidence").all()).toEqual([{ candidate: head }])
    expect(await send()).toBeNull()
    expect(pushes()).toBe(1)
  } finally { db.close() }
}, 15000)

test("signed policy and isolated providers reject incomplete, failed and stale checks", async () => {
  const { dir, trust, install, signer, snapshot, policy, file, providers, save, workflowDigest, step } = fixture()
  expect(providers.load(file, snapshot)).toBeNull()
  save({ ...policy, boundaries: [] })
  expect(providers.load(file, snapshot)).toBeNull()
  save(policy, signer.proof({ ...policy, version: 2 }))
  expect(providers.load(file, snapshot)).toBeNull()
  save(policy)
  const loaded = providers.load(file, snapshot)!
  const missingMerge = workflow({ work: job([step, actionStep("merge", "github/pr-merge@v1")]) }, {})
  expect(providers.load(file, { ...snapshot, workflow: missingMerge })).toBeNull()
  const wrongAction = workflow({ work: job([actionStep("send", "github/pr-create@v1")]) }, {})
  expect(providers.load(file, { ...snapshot, workflow: wrongAction })).toBeNull()
  const binding = Object.values(snapshot.actionBindings)[0]!
  const changed = { ...binding.manifest, version: "2.0.0" }
  for (const invalid of [{ ...binding, digest: "0".repeat(64) }, { ...binding, manifest: changed, digest: computeActionDigest(changed) }]) {
    expect(providers.load(file, { ...snapshot, actionBindings: { [JSON.stringify(["work", "send"])]: invalid } })).toBeNull()
  }
  expect(loaded.digest).toBe(contentDigest(policy))
  expect(providers.load(file, snapshot, "different")).toBeNull()
  const scenarios = [{ path: "spec.md", requirement: "display", scenario: "active" }]
  const request = { version: 1 as const, project: "p", feature: "f", queue: "q", contract: "c".repeat(64),
    scenarios, reference: "ok", revision: 1 }
  const decision = await providers.resolve(loaded.policy, request, true)
  expect(decision?.value).toBe("approved")
  expect(await providers.resolve(loaded.policy, request, false)).toBeNull()
  for (const reference of ["timeout", "malformed", "error", "revoked", "machine", "old", "version"]) {
    expect(await providers.resolve(loaded.policy, { ...request, reference }, true)).toBeNull()
  }
  const input = { version: 1 as const, runId: "fresh", candidate: "a".repeat(40), decision: decision!,
    scenarios: [...scenarios, { ...scenarios[0]!, scenario: "finished" }] }
  expect(await providers.verify(loaded.policy, input)).toHaveLength(2)
  for (const runId of ["missing", "duplicate", "stale", "artifact", "corrupt", "wrong", "failed", "replay",
    "timeout", "malformed", "error", "version", "feature", "contract", "revision", "assertion"]) {
    expect(await providers.verify(loaded.policy, { ...input, runId })).toBeNull()
  }
  const caller = key("operator", "correct")
  const witness = key("audit", "launch")
  install(signer.entry, caller.entry, witness.entry)
  const path = join(dir, "restart.db")
  let db = new Database(path)
  try {
    runMigrations(db)
    let store = new Store(db)
    const state = featureState({ work: jobRuntime() }, { id: "f", projectDir: "p", status: "paused", branch: "local", worktree: "test" })
    db.run(`INSERT INTO feature(id,slug,project_dir,title,workflow,state,status,time_created,time_updated)
      VALUES('f','local','p','test','test',?,'paused',1,1)`, [JSON.stringify(state)])
    db.run(`INSERT INTO change_queue_entry(id,project_dir,change,position,status,feature_id,time_created,time_updated)
      VALUES('q','p','local',7,'running','f',1,1)`)
    const local: DeliveryProof = { contract: request.contract, queue: "q", scenarios, reserved: scenarios,
      clean: true, stopped: true, unpublished: true, isolated: true, remote: "absent", head: input.candidate }
    const env: CorrectionEnvironment = { trust, providers, policyPath: file, now: () => 1,
      workflow: () => ({ state: "valid", snapshot }), inspect: async () => local, exclusive: correctionLock(dir) }
    const submit = (id: string, d = request, connection = store) => {
      const payload = { decision: d, head: input.candidate, revision: 0 }
      const proof = caller.proof({ feature: "f", requestId: id, expiresAt: 100, payloadDigest: contentDigest(payload) })
      return correct(connection, env, "f", { payload, proof, expiresAt: 100, requestId: id })
    }
    expect(await submit("a")).toBe("workflow_unverified")
    local.launch = witness.proof({ version: 1, feature: "f", createdAt: 1, workflowDigest })
    local.remote = "unknown"
    expect(await submit("a")).toBe("unsafe_state")
    local.remote = "absent"
    for (const reserved of [input.scenarios, [...scenarios, ...scenarios]]) {
      local.reserved = reserved
      expect(await submit("a")).toBe("scope_revision_required")
    }
    local.reserved = scenarios
    expect(await submit("a", { ...request, scenarios: input.scenarios })).toBe("scope_revision_required")
    expect(await submit("a", { ...request, reference: "revoked" })).toBe("decision_unverified")
    let reads = 0
    env.inspect = async () => {
      if (++reads === 2) local.remote = "present"
      return local
    }
    expect(await submit("a")).toBe("unsafe_state")
    local.remote = "absent"
    const resolve = providers.resolve.bind(providers)
    let revoked = false
    providers.resolve = async (...args) => revoked ? null : resolve(...args)
    const revokeOnFinalInspection = () => {
      reads = 0
      env.inspect = async () => {
        if (++reads === 2) revoked = true
        return local
      }
    }
    revokeOnFinalInspection()
    expect(await submit("a")).toBe("decision_unverified")
    expect(store.clarification("f")).toBeNull()
    revoked = false
    env.inspect = async () => local
    expect(store.getFeature("f")).toEqual(state)
    const other = new Database(path)
    try {
      const results = await Promise.all([submit("a"), submit("b", request, new Store(other))])
      expect(results.sort()).toEqual(["accepted", "already_corrected"])
    } finally { other.close() }
    db.close()
    db = new Database(path)
    store = new Store(db)
    const winner = store.clarification("f")!.requestId
    expect(await submit(winner)).toBe("duplicate")
    expect(await submit(winner, { ...request, revision: 2 })).toBe("request_conflict")
    expect(store.correctionIdentity("f")?.recordedDigest).toBe(workflowDigest)
    expect(store.getTransitions("f")).toHaveLength(1)
    expect(store.correctionIntent("f")).toHaveLength(1)
    const runId = store.claimRun({ featureId: "f", jobId: "work", stepId: "send", stepType: "action", attempt: 1 },
      store.correctionIdentity("f")!.revision)!
    const sent: string[] = []
    env.publisher = { publish: async ctx => {
      expect(ctx).toEqual({ feature: "f", runId, verifiedHead: input.candidate, verifiedRemoteHead: null,
        branch: "local", base: "main", pr: null, operation: "push" })
      sent.push(ctx.verifiedHead)
      return { ok: true, outputs: { sha: ctx.verifiedHead } }
    } }
    const send = () => publishCorrected(store, env, runId, Object.values(snapshot.actionBindings)[0]!, {
      featureId: "f", jobId: "work", stepId: "send", inputs: { branch: "local" }, workdir: "test", capabilities: [],
    })
    expect(await send()).toBeNull()
    const revision = store.correctionIdentity("f")!.revision
    expect(store.stopPublication("f", runId, revision - 1)).toBe(false)
    expect(store.stopPublication("f", "obsolete", revision)).toBe(false)
    expect(store.concludeRun(runId, "succeeded", {}, { kind: "step.completed", jobId: "work", stepId: "send" },
      { decisions: [{ kind: "finish" }], patch: { status: "done" } },
      { publication: { featureId: "f", revision: revision - 1 } }).claimed).toBe(false)
    expect(store.getRunById(runId)?.status).toBe("running")
    local.publication = { reviewedHead: local.head, archiveMatches: true, remoteHead: null, base: "main", pr: null }
    for (const base of [undefined, null, ["main"], "", "local"]) {
      env.inspect = async () => JSON.parse(JSON.stringify({ ...local, publication: { ...local.publication, base } }))
      expect(await send()).toBeNull()
    }
    env.inspect = async () => JSON.parse(JSON.stringify({ ...local, remote: "present", unpublished: false,
      publication: { ...local.publication, remoteHead: [local.head] } }))
    expect(await send()).toBeNull()
    env.inspect = async () => JSON.parse(JSON.stringify({ ...local, unpublished: "false" }))
    expect(await send()).toBeNull()
    env.inspect = async () => JSON.parse(JSON.stringify({ ...local, remote: "present", unpublished: undefined,
      publication: { ...local.publication, remoteHead: local.head } }))
    expect(await send()).toBeNull()
    env.inspect = async () => local
    local.reserved = []
    expect(await send()).toBeNull()
    local.reserved = scenarios
    local.head = "b".repeat(40)
    expect(await send()).toBeNull()
    local.head = input.candidate
    install(caller.entry)
    expect(await send()).toBeNull()
    install(signer.entry, caller.entry, witness.entry)
    reads = 0
    env.inspect = async () => {
      if (++reads === 2) local.head = "c".repeat(40)
      return local
    }
    expect(await send()).toBeNull()
    local.head = input.candidate
    revokeOnFinalInspection()
    expect(await send()).toBeNull()
    expect(revoked).toBe(true)
    expect(db.query("SELECT candidate FROM correction_evidence").all()).toEqual([])
    revoked = false
    env.inspect = async () => local
    expect(sent).toEqual([])
    expect((await send())?.ok).toBe(true)
    expect(await send()).toBeNull()
    expect(sent).toEqual([input.candidate])
    expect(db.query("SELECT candidate FROM correction_evidence").all()).toEqual([{ candidate: input.candidate }])
    db.close()
    db = new Database(path)
    store = new Store(db)
    const engine = new Engine({ store, corrections: env, workflows: () => snapshot, clock: { now: Date.now },
      log: { log: () => {} }, process: realProcessRunner,
      actions: { execute: async () => { throw new Error("Unexpected ordinary action") } },
      sessions: { createSession: async () => { throw new Error("Unexpected agent") }, prompt: async () => {},
        status: async () => "missing", abort: async () => {}, note: async () => {}, sessionExists: async () => false } })
    await engine.reconcile()
    await engine.reconcile()
    expect(store.getFeature("f")?.status).toBe("escalated")
    await engine.resume("f")
    await engine.reconcile()
    expect(store.getFeature("f")?.status).toBe("escalated")
    expect(store.listRuns("f")).toHaveLength(1)
    expect(store.getRunById(runId)?.status).toBe("uncertain")
    expect(store.getActiveRunForStep("f", "work", "send")).toBeNull()
    expect(store.stopPublication("f", runId, revision)).toBe(false)
    expect(sent).toEqual([input.candidate])
  } finally { db.close() }
  writeFileSync(policy.evidence.path, "changed")
  expect(await providers.verify(loaded.policy, input)).toBeNull()
  expect(providers.load(file, snapshot)).toBeNull()
})

test("signed cleanup consumes real ACP teardown evidence after a lost create response", async () => {
  const { dir, trust, install } = setup()
  const operator = key("cleanup", "cleanup")
  install(operator.entry)
  const db = new Database(":memory:")
  runMigrations(db)
  const store = new Store(db)
  const { id } = store.createFeature({ projectDir: "p", title: "test", slug: "test", workflow: "test" })
  const runId = store.insertRun({ featureId: id, jobId: "work", stepId: "edit", attempt: 1, stepType: "agent" })
  const binding = store.bindRunnerTransport({ runId, directory: dir, transport: "acp", daemonGeneration: 1 })
  const sessions = new ManagedSessions({ store, generation: 1, spawner: realAcpProcessSpawner,
    command: process.execPath, args: [join(import.meta.dir, "fake-acp-agent-with-descendant.ts"), "--lose-create-response"],
    bindings: { build: { mode: "build" } }, permissions: { allowKinds: [] }, allowedRoots: [dir], env: {}, maxConcurrent: 1,
    deadlines: { startupMs: 1500, writeMs: 1000, cancelMs: 100, killMs: 500 } })
  try {
    const prepared = await sessions.prepare({ projectDir: dir, directory: dir, agent: "build" })
    if (!prepared.ok) throw new Error(prepared.diagnostic)
    const issued = issueRunCredential(store, { runId, attempt: 1, processGeneration: binding.processGeneration, nowMs: 1 })
    await expect(sessions.createSession({ title: "test", runId, directory: dir, reservationId: prepared.reservationId }))
      .rejects.toMatchObject({ delivery: "unknown" })
    expect(store.findOperation(runId, "create", runId)?.diagnosticCode).toBe("create_response_lost")
    store.fenceRunnerExecution({ runId, jobId: "work", stepId: "edit", reasonCode: "lost_create_response", diagnostic: "lost" }, () => undefined)
    expect(verifyRunCredential(store, issued.token, Date.now())).toEqual({ ok: false, reason: "revoked" })
    store.setFeatureStatus(id, "paused")
    const payload = { runId, revision: store.correctionIdentity(id)!.revision, confirmed: true }
    const proof = operator.proof({ feature: id, requestId: "cleanup", expiresAt: 100, payloadDigest: contentDigest(payload) })
    const env: CorrectionEnvironment = { trust, providers: new CorrectionProviders(trust, fixtureExecutor, []),
      policyPath: "", workflow: () => ({ state: "unregistered" }), inspect: async () => null,
      now: () => 1, exclusive: correctionLock(dir), termination: acpTermination(store) }
    const submit = () => cleanup(store, env, id, { payload, proof, expiresAt: 100, requestId: "cleanup" })
    expect(await submit()).toBe("unsafe_state")
    store.recordRunnerCleanup(runId, await sessions.cleanupRun(runId, null))
    expect(await submit()).toBe("accepted")
    expect(store.getFeature(id)?.status).toBe("paused")
    expect(store.hasOpenExecution(id)).toBe(false)
    expect(store.listRuns(id)).toHaveLength(1)
    expect(await sessions.cleanupRun(runId, null)).toBe("unconfirmed")
  } finally { await sessions.stop(); db.close() }
}, 10000)

test("ACP needs matching executor evidence and no possible prompt effects", async () => {
  const db = new Database(":memory:")
  try {
    runMigrations(db)
    const store = new Store(db)
    const inspect = acpTermination(store)
    for (const sent of [true, false]) {
      const { id } = store.createFeature({ projectDir: "p", title: "test", slug: `test-${sent}`, workflow: "test" })
      const runId = store.insertRun({ featureId: id, jobId: "work", stepId: "edit", attempt: 1, stepType: "agent" })
      const binding = store.bindRunnerTransport({ runId, directory: "p", transport: "acp", daemonGeneration: 1 })
      const target = { feature: id, runId, attempt: 1, daemonGeneration: 1, processGeneration: binding.processGeneration }
      const op = store.claimOperation({ runId, kind: "prompt", logicalKey: runId, payloadDigest: "test", ownerGeneration: 1 })
      if (sent) expect(store.transitionOperationPhase(op.id, "prepared", "sending")).toBe(true)
      store.fenceRunnerExecution({ runId, jobId: "work", stepId: "edit", reasonCode: "startup_recovery", diagnostic: "unknown" }, () => undefined)
      store.setFeatureStatus(id, "paused")
      expect(await inspect(target)).toBeNull()
      store.recordRunnerCleanup(runId, "operator_attested")
      expect(await inspect(target)).toBeNull()
      store.recordRunnerCleanup(runId, "confirmed_terminated")
      expect(await inspect({ ...target, processGeneration: target.processGeneration + 1 })).toBeNull()
      if (sent) expect(await inspect(target)).toBeNull()
      else expect(await inspect(target)).toEqual({ ...target, attemptStopped: true, groupStopped: true,
        credentialsRevoked: true, leaseClosed: true, effects: "none" })
      const revision = store.correctionIdentity(id)!.revision
      store.recordRunnerCleanup(runId, "unconfirmed")
      expect(store.confirmStoppedAttempt(target, revision, "operator", runId)).toBe(false)
      store.recordRunnerCleanup(runId, "confirmed_terminated")
      expect(store.confirmStoppedAttempt(target, revision, "operator", runId)).toBe(!sent)
    }
  } finally { db.close() }
})

test("cleanup requires an independent stop report and leaves the feature paused", async () => {
  const { dir, trust, install } = setup()
  const operator = key("cleanup", "cleanup")
  install(operator.entry)
  const db = new Database(":memory:")
  try {
    runMigrations(db)
    const store = new Store(db)
    const { id } = store.createFeature({ projectDir: "p", title: "test", slug: "test", workflow: "test" })
    const runId = store.insertRun({ featureId: id, jobId: "work", stepId: "edit", attempt: 1, stepType: "agent" })
    store.bindRunnerTransport({ runId, directory: "p", transport: "opencode", daemonGeneration: 1 })
    const attempt = { runId, attempt: 1, processGeneration: 0, nowMs: 1 }
    const issued = issueRunCredential(store, attempt)
    expect(verifyRunCredential(store, issued.token, 2).ok).toBe(true)
    const op = store.claimOperation({ runId, kind: "prompt", logicalKey: runId, payloadDigest: "test", ownerGeneration: 1 })
    expect(store.transitionOperationPhase(op.id, "prepared", "sending")).toBe(true)
    store.fenceRunnerExecution({ runId, jobId: "work", stepId: "edit", reasonCode: "startup_recovery", diagnostic: "unknown" }, () => undefined)
    expect(verifyRunCredential(store, issued.token, Date.now())).toEqual({ ok: false, reason: "revoked" })
    expect(() => issueRunCredential(store, attempt)).toThrow("no longer active")
    expect(store.hasOpenExecution(id)).toBe(true)
    store.setFeatureStatus(id, "paused")
    const revision = store.correctionIdentity(id)!.revision
    const payload = { runId, revision, confirmed: true }
    const proof = operator.proof({ feature: id, requestId: "cleanup", expiresAt: 100, payloadDigest: contentDigest(payload) })
    const env: CorrectionEnvironment = { trust, providers: new CorrectionProviders(trust, fixtureExecutor, []),
      policyPath: "", workflow: () => ({ state: "unregistered" }), inspect: async () => null,
      now: () => 1, exclusive: correctionLock(dir) }
    const submit = () => cleanup(store, env, id, { payload, proof, expiresAt: 100, requestId: "cleanup" })
    expect(await submit()).toBe("unsafe_state")
    env.termination = async target => ({ ...target, attempt: 2, attemptStopped: true, groupStopped: true,
      credentialsRevoked: true, leaseClosed: true, effects: "none" })
    expect(await submit()).toBe("unsafe_state")
    expect(store.hasUnresolvedRunnerFence(id)).toBe(true)
    const handle = realAcpProcessSpawner.spawn(["/bin/sleep", "10"], { cwd: dir, env: {} })
    let exited = false
    env.termination = async target => handle.groupAbsent?.() === true && exited ? { ...target, attemptStopped: true,
      groupStopped: true, credentialsRevoked: true, leaseClosed: true, effects: "none" } : null
    try {
      expect(handle.groupAbsent?.()).toBe(false)
      expect(await submit()).toBe("unsafe_state")
      expect(store.hasUnresolvedRunnerFence(id)).toBe(true)
      expect(store.correctionIdentity(id)?.revision).toBe(revision)
    } finally {
      handle.signal("SIGTERM")
      await handle.exited
      exited = true
    }
    expect(handle.groupAbsent?.()).toBe(true)
    // Simulate incomplete revocation on an older database.
    db.run("UPDATE run_credential SET revoked_at=NULL, revocation_reason=NULL WHERE id=?", [issued.record.id])
    expect(await submit()).toBe("unsafe_state")
    store.revokeCredential(issued.record.id, "test")
    db.run(`INSERT INTO resource_wait(id,feature_id,job_id,step_id,reason,status,first_observed_at,latest_observed_at,deadline_at,time_created,time_updated)
      VALUES('held',?,'work','edit','runner_unavailable','claimed',1,1,100,1,1)`, [id])
    expect(await submit()).toBe("unsafe_state")
    expect(store.hasUnresolvedRunnerFence(id)).toBe(true)
    expect(db.query("SELECT run_id FROM correction_cleanup").all()).toEqual([])
    store.releaseResourceWaitWithoutRun("held")
    expect(store.getPendingRunAction(id)?.runId).toBe(runId)
    expect(await submit()).toBe("accepted")
    expect(store.getPendingRunAction(id)).toBeNull()
    expect(() => issueRunCredential(store, attempt)).toThrow("no longer active")
    expect(store.concludeRun(runId, "succeeded", {}, { kind: "step.completed", jobId: "work", stepId: "edit" },
      { decisions: [{ kind: "finish" }], patch: { status: "done" } }).claimed).toBe(false)
    expect(store.getFence(runId)?.cleanupState).toBe("confirmed_terminated")
    expect(store.listRunnerOperations(runId)[0]?.phase).toBe("unknown")
    expect(store.transitionOperationPhase(op.id, "sending", "submitted")).toBe(false)
    expect(new Store(db).hasOpenExecution(id)).toBe(false)
    db.run("UPDATE runner_operation SET owner_generation=2 WHERE id=?", [op.id])
    expect(store.hasOpenExecution(id)).toBe(true)
    expect(store.getFeature(id)?.status).toBe("paused")
    expect(store.listRuns(id)).toHaveLength(1)
    expect(store.correctionIntent(id)).toEqual([])
    expect(await submit()).toBe("stale_revision")
  } finally { db.close() }
})

test("only independent launch evidence can fill a missing identity; it cannot override a recorded one", () => {
  const { trust, install } = setup()
  const witness = key("audit", "launch")
  const caller = key("a", "correct")
  install(witness.entry, caller.entry)
  const digest = "a".repeat(64)
  const other = "b".repeat(64)
  const old = { project: "p", feature: "f", createdAt: 123, recordedDigest: null }
  const record = { version: 1, feature: "f", createdAt: 123, workflowDigest: digest }
  const proof = witness.proof(record)
  expect(verifyWorkflow(trust, old, digest, digest)).toBe(false)
  expect(verifyWorkflow(trust, old, digest, digest, caller.proof(record))).toBe(false)
  expect(verifyWorkflow(trust, old, digest, digest, proof)).toBe(true)
  expect(verifyWorkflow(trust, old, digest, other, proof)).toBe(false)
  expect(verifyWorkflow(trust, old, other, other, proof)).toBe(false)
  expect(verifyWorkflow(trust, { ...old, feature: "g" }, digest, digest, proof)).toBe(false)
  expect(verifyWorkflow(trust, { ...old, recordedDigest: other }, digest, digest, proof)).toBe(false)
  expect(verifyWorkflow(trust, { ...old, recordedDigest: digest }, digest, digest)).toBe(true)
  install(caller.entry)
  expect(verifyWorkflow(trust, old, digest, digest, proof)).toBe(false)
})
