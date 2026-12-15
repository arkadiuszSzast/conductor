import { afterEach, expect, test } from "bun:test"
import { generateKeyPairSync, sign } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { canonical, contentDigest, CorrectionTrust, verifyWorkflow } from "./src/correction-trust.ts"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function key(id: string, operation: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64")
  return {
    entry: { id, principal: "operator", project: "p", operation, spki },
    proof(data: unknown) {
      const bytes = Buffer.from(canonical(["conductor/v1", operation, "p", id, data]))
      return { keyId: id, signature: sign(null, bytes, privateKey).toString("base64") }
    },
  }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "correction-"))
  dirs.push(dir)
  const file = join(dir, "trust.json")
  return {
    trust: new CorrectionTrust(file, []),
    install: (...keys: unknown[]) => writeFileSync(file, JSON.stringify({ version: 1, keys })),
    excluded: new CorrectionTrust(file, [dir]),
  }
}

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
