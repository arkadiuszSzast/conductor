import { createHash } from "node:crypto"
const { decision, runId, candidate, scenarios } = JSON.parse(await Bun.stdin.text())
const { feature, contract, revision } = decision.request
const results = scenarios.map(scenario => {
  const bytes = Buffer.from(JSON.stringify({ scenario, candidate, runId }))
  return { feature, contract, revision, scenario, runId, candidate, assertion: "matches", outcome: "pass",
    value: decision.value, artifact: bytes.toString("base64"), digest: createHash("sha256").update(bytes).digest("hex") }
})
switch (runId) {
  case "missing": results.pop(); break
  case "duplicate": results.push(results[0]); break
  case "stale": results[0].candidate = "b".repeat(40); break
  case "artifact": delete results[0].artifact; break
  case "corrupt": results[0].digest = "c".repeat(64); break
  case "wrong": results[0].value = "other"; break
  case "failed": results[0].outcome = "fail"; break
  case "replay": results[0].runId = "old"; break
}
console.log(JSON.stringify({ version: 1, results }))
