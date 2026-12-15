import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { migrations, runMigrations } from "./src/migrations.ts"
import { planCorrection } from "@conductor/core"
import { backoff, commandStep, featureState, humanStep, job, jobRuntime, workflow } from "../core/testing.ts"
import { applyPatch } from "./src/state.ts"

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

test("a repeated human gate waits for a new human decision", () => {
  const plan = planCorrection(graph, paused, ["approval"])!
  expect(plan.decisions).toEqual([{ kind: "wait_human", jobId: "approval", stepId: "approve" }])
  expect(applyPatch(paused, plan.patch).status).toBe("waiting_human")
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
