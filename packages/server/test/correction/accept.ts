import { Database } from "bun:sqlite"
import { Store } from "../../src/store.ts"
import { correct } from "../../src/correction.ts"
import { CorrectionTrust } from "../../src/correction-trust.ts"
import { CorrectionProviders } from "../../src/correction-provider.ts"
import { realProcessRunner } from "../../src/process.ts"

// Exit after commit, before any engine can observe the dispatch intent.
const { flow, inspection, body } = JSON.parse(await Bun.stdin.text())
const trust = new CorrectionTrust(`${process.cwd()}/trust.json`, [])
const db = new Database("repair.db")
try {
  const result = await correct(new Store(db), {
    trust, providers: new CorrectionProviders(trust, realProcessRunner, []),
    policyPath: `${process.cwd()}/policy.json`, now: () => 1,
    workflow: () => ({ state: "valid", snapshot: flow }),
    inspect: async () => inspection, exclusive: (_, work) => work(),
  }, "f", body)
  console.log(result)
} finally { db.close() }
