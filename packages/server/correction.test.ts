import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { migrations, runMigrations } from "./src/migrations.ts"
import { buildEvalContext, interpret, planCorrection, renderTemplate, type PipelineEvent } from "@conductor/core"
import { actionStep, rerunJobs } from "../core/testing.ts"
import { backoff, commandStep, featureState, humanStep, job, jobRuntime, workflow } from "../core/testing.ts"
import { applyPatch } from "./src/state.ts"
import { prepareReview } from "./src/review.ts"
import { Store, type VerifiedCorrection } from "./src/store.ts"

const graph = workflow({
  prepare: job([commandStep("init", ["init"])]),
  work: job([commandStep("edit", ["edit"], { retry: backoff(2) })], ["prepare"]),
  approval: job([humanStep("approve")], ["work"]),
}, {})

test("upgrade keeps old deliveries unverified and prevents duplicate receipts", () => {
  const db = new Database(":memory:")
  try {
    db.run("PRAGMA recursive_triggers = ON")
    runMigrations(db, migrations.slice(0, migrations.findIndex(m => m.id === "0029_feature_clarification")))
    for (const id of ["a", "b"]) {
      db.run(`INSERT INTO feature(id, slug, project_dir, title, state, status, time_created, time_updated)
              VALUES(?, ?, '/', 'old', '{}', 'paused', 1, 1)`, [id, id])
    }
    runMigrations(db)
    expect(runMigrations(db)).toEqual([])
    const read = db.query("SELECT workflow_digest, revision, status FROM feature WHERE id='a'")
    expect(read.get()).toEqual({ workflow_digest: null, revision: 0, status: "paused" })
    db.run("UPDATE feature SET status='running' WHERE id='a'")
    db.run("UPDATE feature SET status='paused' WHERE id='a'")
    expect(read.get()).toEqual({ workflow_digest: null, revision: 2, status: "paused" })
    const insert = db.query("INSERT INTO feature_clarification VALUES(?, ?, 'user', 'payload', 'policy', '{}', '[]', 1)")
    insert.run("a", "first")
    expect(() => insert.run("a", "second")).toThrow(/UNIQUE/)
    expect(() => insert.run("b", "first")).toThrow(/UNIQUE/)
  } finally {
    db.close()
  }
})
const paused = featureState({
  prepare: jobRuntime({ status: "succeeded", outputs: { base: "original" } }),
  work: jobRuntime({ status: "succeeded", attempts: { edit: 1 }, outputs: { head: "old" } }),
  approval: jobRuntime({ status: "succeeded", reruns: { approve: 1 },
    steps: { approve: { status: "succeeded", outputs: { notes: "obsolete" } } } }),
}, { status: "paused" })

test("a corrected prompt excludes old guidance copied by preparation without losing the checkout", () => {
  const task = "{{ feature.title }} — {{ feature.description }}"
  const flow = workflow({ ...graph.jobs, prepare: job([commandStep("init", ["init"])], [], undefined,
    { task, path: "{{ steps.init.outputs.path }}" }) }, {})
  const state = { ...paused, title: "Old title", description: "Drop the line", slug: "delivery",
    jobs: { ...paused.jobs, prepare: jobRuntime({ status: "succeeded", outputs: { task: "Drop the line", path: "/checkout" } }) } }
  const prompt = `${task} {{ needs.prepare.outputs.task }} {{ needs.prepare.outputs.path }}`
  const render = (s: typeof paused) => renderTemplate(prompt, buildEvalContext(flow, s, "work")).text
  const corrected = applyPatch(state, planCorrection(flow, state, ["work"])!.patch)
  expect(render(corrected)).toBe("delivery —  delivery /checkout")
  expect(render(state)).toBe("Old title — Drop the line Drop the line /checkout")
  expect(corrected.jobs.prepare?.outputs.task).toBe("Drop the line")
})

test("correction keeps preparation and budgets but removes downstream decisions", () => {
  const plan = planCorrection(graph, paused, ["work"])!
  expect(plan.decisions).toEqual([{ kind: "execute_step", jobId: "work", stepId: "edit" }])
  const next = applyPatch(paused, plan.patch)
  expect(next.jobs.prepare).toBe(paused.jobs.prepare)
  expect(next.jobs.work).toEqual(jobRuntime({ status: "running", currentStep: "edit", attempts: { edit: 1 },
    steps: { edit: { status: "running", outputs: {} } } }))
  expect(next.jobs.approval).toEqual(jobRuntime({ reruns: { approve: 1 },
    steps: { approve: { status: "pending", outputs: {} } } }))
})

test("one remaining fix repeats the human gate and exhaustion cannot restart work", () => {
  const flow = workflow({ ...graph.jobs, approval: job([humanStep("approve", {
    outcomes: { reject: rerunJobs(["work"], 2) },
  })], ["work"]) }, {})
  let state = applyPatch(paused, planCorrection(flow, paused, ["work"])!.patch)
  function send(event: PipelineEvent) {
    const result = interpret(flow, state, event)
    state = applyPatch(state, result.patch)
    return result.decisions.map(d => d.kind)
  }
  const reject = { kind: "step.completed", jobId: "approval", stepId: "approve", outcome: "reject" } as const
  for (const round of [1, 2]) {
    send({ kind: "human.paused" })
    expect(send({ kind: "human.resumed" })).toEqual(["execute_step"])
    expect(state.jobs.work?.attempts.edit).toBe(1)
    expect(state.jobs.approval?.reruns.approve).toBe(round)
    expect(send({ kind: "step.completed", jobId: "work", stepId: "edit" })).toContain("wait_human")
    expect(state.jobs.approval?.steps.approve?.outputs).toEqual({})
    expect(send(reject)).toEqual([round === 1 ? "execute_step" : "escalate"])
  }
  expect(send(reject)).toEqual(["noop"])
  expect(send({ kind: "human.paused" })).toEqual(["noop"])
  expect(send({ kind: "human.resumed" })).toEqual(["noop"])
  expect(state.status).toBe("escalated")
  expect(planCorrection(flow, { ...state, status: "paused" }, ["work"])).toBeNull()
})

test("failed behavior consumes the existing gate allowance and repeats dependent approvals", () => {
  const flow = workflow({ ...graph.jobs,
    review: job([commandStep("check", ["check"], { outcomes: { reject: rerunJobs(["work"], 2), pass: { kind: "next" } } })], ["approval"]),
    publish: job([actionStep("push", "git/push@v1")], ["review"]),
  }, {})
  const initial = { ...paused, jobs: { ...paused.jobs, review: jobRuntime({ reruns: { check: 1 } }) } }
  let state = applyPatch(initial, planCorrection(flow, initial, ["work"])!.patch)
  function send(event: PipelineEvent) {
    const result = interpret(flow, state, event)
    state = applyPatch(state, result.patch)
    return result.decisions.map(d => d.kind)
  }
  const failure = { kind: "publication.failed_check", jobId: "publish", stepId: "push",
    reason: "Running action missing", gate: { job: "review", step: "check", outcome: "reject" } } as const
  for (const round of [1, 2]) {
    expect(send({ kind: "step.completed", jobId: "work", stepId: "edit" })).toContain("wait_human")
    send({ kind: "step.completed", jobId: "approval", stepId: "approve" })
    send({ kind: "step.completed", jobId: "review", stepId: "check", outcome: "pass" })
    expect(state.jobs.publish?.currentStep).toBe("push")
    expect(send(failure)).toEqual([round === 1 ? "execute_step" : "escalate"])
    expect(state.jobs.review?.reruns.check).toBe(2)
    expect(state.jobs.work?.attempts.edit).toBe(1)
    expect(send(failure)).toEqual(["noop"])
  }
  expect(state.status).toBe("escalated")
})

test("a repeated human gate waits for a new human decision", () => {
  const plan = planCorrection(graph, paused, ["approval"])!
  expect(plan.decisions).toEqual([{ kind: "wait_human", jobId: "approval", stepId: "approve" }])
  expect(applyPatch(paused, plan.patch).status).toBe("waiting_human")
})

test("the receipt, retry cancellation, intent and transition commit together exactly once", () => {
  const db = new Database(":memory:")
  try {
    runMigrations(db)
    const store = new Store(db)
    const { id, slug, projectDir, title, workflow } = paused
    db.run(`INSERT INTO feature(id,slug,project_dir,title,workflow,state,status,time_created,time_updated)
      VALUES(?,?,?,?,?,?,'paused',1,1)`, [id, slug, projectDir, title, workflow, JSON.stringify(paused)])
    db.run(`INSERT INTO change_queue_entry(id,project_dir,change,position,status,feature_id,time_created,time_updated)
      VALUES('queue',?,?,7,'running',?,1,1)`, [projectDir, slug, id])
    db.run(`INSERT INTO resource_wait(id,feature_id,job_id,step_id,reason,first_observed_at,latest_observed_at,deadline_at,time_created,time_updated)
      VALUES('wait',?,'work','edit','runner_unavailable',1,1,100,1,1)`, [id])
    const verified: VerifiedCorrection = {
      requestId: "request", caller: "operator", revision: 0, roots: ["work"], publication: [{ job: "ship", step: "push" }],
      policyDigest: "policy", payloadDigest: "payload", workflowDigest: "a".repeat(64), head: "b".repeat(40),
      decision: { owner: "owner", value: null, request: { version: 1, project: projectDir, feature: id, queue: "queue",
        contract: "contract", reference: "decision", revision: 1, scenarios: [{ path: "spec", requirement: "r", scenario: "s" }] } },
    }
    const wait = db.query("SELECT status FROM resource_wait WHERE id='wait'")
    const retry = store.scheduleRetry({ featureId: id, jobId: "review", stepId: "check", attempts: 1,
      startedAt: 1, nextAttemptAt: 10, delayMs: 9, scheduleSource: "backoff", maxAttempts: 2, maxElapsedMs: 1000,
      failure: { class: "transient_upstream", diagnostic: "503", source: "runner" } })!
    store.insertFindings(id, "edit", [{ path: "test", line: 1, severity: "major", tags: [], body: "obsolete" }])
    db.run("UPDATE finding SET source_job_id='work' WHERE feature_id=?", [id])
    expect(store.acceptCorrection(graph, { ...verified, revision: 2 }).status).toBe("stale_revision")
    db.run("UPDATE resource_wait SET status='claimed'")
    expect(store.acceptCorrection(graph, verified).status).toBe("unsafe_state")
    db.run("UPDATE resource_wait SET status='waiting'")
    db.run("CREATE TRIGGER stop_transition BEFORE INSERT ON transition_log BEGIN SELECT RAISE(ABORT,'fault'); END")
    expect(() => store.acceptCorrection(graph, verified)).toThrow(/fault/)
    expect(store.clarification(id)).toBeNull()
    expect(store.getFeature(id)).toEqual(paused)
    expect(wait.get()).toEqual({ status: "waiting" })
    expect(store.getOpenRetryEpisode(id, "review", "check")?.id).toBe(retry.id)
    expect(store.listFindings(id)[0]?.historical).toBeUndefined()
    db.run("DROP TRIGGER stop_transition")
    expect(store.acceptCorrection(graph, verified).status).toBe("accepted")
    expect(wait.get()).toEqual({ status: "closed" })
    expect(store.getFeature(id)?.status).toBe("running")
    const reopened = new Store(db)
    expect(reopened.getOpenRetryEpisode(id, "review", "check")).toBeNull()
    expect(reopened.claimRetryEpisode(retry.id, 100)).toBeNull()
    expect(reopened.claimResourceWait("wait", 100)).toBeNull()
    const history = reopened.listFindings(id)
    expect(history[0]).toMatchObject({ historical: true, body: "obsolete", id: "F1" })
    expect(reopened.setFindingStatus(id, "F1", "fixed")).toBe(false)
    expect(reopened.countFindingsByStatus([id]).has(id)).toBe(false)
    const review = prepareReview({ head: "c".repeat(40), findings: [{ path: "test", line: 2, severity: "minor",
      body: "new issue", status: "new", blocking: false, acceptanceTests: [] }] }, history,
      { jobId: "work", stepId: "edit", runId: "next" }, "approved")
    expect(review.findings[0]?.id).toBe("F2")
    expect(reopened.acceptCorrection(graph, verified)).toEqual({ status: "duplicate", receipt: verified })
    expect(reopened.acceptCorrection(graph, { ...verified, requestId: "other" }).status).toBe("already_corrected")
    for (const change of [{ caller: "other" }, { payloadDigest: "different" }]) {
      expect(reopened.acceptCorrection(graph, { ...verified, ...change }).status).toBe("request_conflict")
    }
    expect(db.query("SELECT position,feature_id FROM change_queue_entry").all()).toEqual([{ position: 7, feature_id: id }])
    expect(db.query("SELECT count(*) AS n FROM transition_log").get()).toEqual({ n: 1 })
    const target = { featureId: id, jobId: "work", stepId: "edit", attempt: 2, stepType: "agent" as const }
    const revision = reopened.correctionIdentity(id)!.revision
    expect(store.claimRun(target, null)).toBeNull()
    expect(store.claimRun(target, revision - 1)).toBeNull()
    expect(store.claimRun({ ...target, stepId: "obsolete" }, revision)).toBeNull()
    expect(store.claimRun(target, revision)).toBeTruthy()
    expect(reopened.claimRun(target, revision)).toBeNull()
    expect(reopened.listRuns(id)).toHaveLength(1)
    const parallel = reopened.getFeature(id)!
    const jobs = { ...parallel.jobs, ship: jobRuntime({ status: "running", currentStep: "push",
      steps: { push: { status: "running", outputs: {} } } }) }
    db.run("UPDATE feature SET state=? WHERE id=?", [JSON.stringify({ ...parallel, jobs }), id])
    const push = { featureId: id, jobId: "ship", stepId: "push", stepType: "action" as const, attempt: 1 }
    const current = reopened.correctionIdentity(id)!.revision
    expect(store.claimRun(push, current)).toBeNull()
    store.finishRun(store.getActiveRun(id)!.id, "succeeded", {})
    expect(store.claimRun(push, current)).toBeTruthy()
    expect(reopened.claimRun(target, current)).toBeNull()
    expect(reopened.listActiveRuns(id).map(run => run.stepId)).toEqual(["push"])
    const guard = reopened.correctionIdentity(id)!
    const audit = { featureId: id, jobId: "ship", stepId: "push", stepType: "action" as const, attempt: 2 }
    reopened.finishRun(reopened.getActiveRun(id)!.id, "succeeded", {})
    db.run("UPDATE feature SET state=state WHERE id=?", [id])
    expect(reopened.correctionIdentity(id)!.revision).toBeGreaterThan(guard.revision)
    expect(reopened.claimRun(audit, guard.revision)).toBeNull()
    expect(reopened.claimRun(audit, guard.revision, guard.epoch + 1)).toBeNull()
    db.run("UPDATE feature SET escalation='x' WHERE id=?", [id])
    db.run("UPDATE feature SET escalation=NULL WHERE id=?", [id])
    expect(reopened.correctionIdentity(id)!.epoch).toBe(guard.epoch + 2)
    expect(reopened.claimRun(audit, guard.revision, guard.epoch)).toBeNull()
    expect(reopened.claimRun(audit, guard.revision, guard.epoch + 2)).toBeTruthy()
    expect(db.query("SELECT dispatch_intent FROM feature_clarification").get()).toEqual({
      dispatch_intent: JSON.stringify([{ kind: "execute_step", jobId: "work", stepId: "edit" }]),
    })
  } finally { db.close() }
})

test("reject unsafe restart points, outstanding gates, exhausted attempts and publication", () => {
  for (const roots of [[], ["unknown"], ["work", "approval"], ["work", "work"]]) {
    expect(planCorrection(graph, paused, roots)).toBeNull()
  }
  for (const work of [jobRuntime({ attempts: { edit: 2 } }),
    jobRuntime({ steps: { edit: { status: "waiting_human", outputs: {} } } })]) {
    expect(planCorrection(graph, { ...paused, jobs: { ...paused.jobs, work } }, ["work"])).toBeNull()
  }
  expect(planCorrection(graph, { ...paused, pr: 1 }, ["work"])).toBeNull()
  expect(planCorrection(graph, { ...paused, status: "running" }, ["work"])).toBeNull()
})
