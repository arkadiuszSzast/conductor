import { createHash } from "node:crypto"
const { decision, runId, candidate, scenarios } = JSON.parse(await Bun.stdin.text())
const { feature, contract, revision } = decision.request
const results = scenarios.map(scenario => {
  const bytes = Buffer.from(JSON.stringify({ scenario, candidate, runId }))
  return { feature, contract, revision, scenario, runId, candidate, assertion: "matches", outcome: "pass",
    value: decision.value, artifact: bytes.toString("base64"), digest: createHash("sha256").update(bytes).digest("hex") }
})
if (decision.request.reference === "missing-behavior") results[0].outcome = "fail"
if (decision.request.reference === `fail-${candidate}`) results[0].outcome = "fail"
if (decision.request.reference === "incomplete") results.pop()
if (decision.request.reference === "repair-once" && candidate === "a".repeat(40)) results[0].outcome = "fail"
switch (runId) {
  case "timeout": await Bun.sleep(2000); break
  case "malformed": console.log("{"); process.exit(0)
  case "error": process.exitCode = 1; break
  case "version": console.log(JSON.stringify({ version: 2, results })); process.exit(0)
  case "feature": results[0].feature = "other"; break
  case "contract": results[0].contract = "other"; break
  case "revision": results[0].revision++; break
  case "assertion": results[0].assertion = ""; break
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
