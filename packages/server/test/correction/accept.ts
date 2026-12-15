import { Database } from "bun:sqlite"
import { Store } from "../../src/store.ts"
import { correct } from "../../src/correction.ts"
import { FixtureTrust, fixtureExecutor } from "./fixture-trust.ts"
import { CorrectionProviders } from "../../src/correction-provider.ts"

// Exit after commit, before any engine can observe the dispatch intent.
const { flow, inspection, body } = JSON.parse(await Bun.stdin.text())
const trust = new FixtureTrust(process.cwd())
const db = new Database("repair.db")
try {
  const result = await correct(new Store(db), {
    trust, providers: new CorrectionProviders(trust, fixtureExecutor, []),
    policyPath: `${process.cwd()}/policy.json`, now: () => 1,
    workflow: () => ({ state: "valid", snapshot: flow }),
    inspect: async () => inspection, exclusive: (_, work) => work(),
  }, "f", body)
  console.log(result)
} finally { db.close() }
