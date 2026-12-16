import { createHash, createPublicKey, verify } from "node:crypto"
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, sep } from "node:path"

export type HostRole = "authority" | "executor" | "inspector" | "publisher"
type Operation = "correct" | "cleanup" | "launch" | "policy" | "admit" | "decision" | "evidence" | "request" | HostRole
// A principal signs for one class only. Consent and evidence never share a signer.
const classes: Record<Operation, "consent" | "evidence" | "administration" | "publication" | "daemon"> = {
  admit: "consent", correct: "consent", cleanup: "consent", decision: "consent", authority: "consent",
  evidence: "evidence", launch: "evidence", executor: "evidence", inspector: "evidence",
  policy: "administration", publisher: "publication", request: "daemon",
}
export interface Signature {
  keyId: string
  signature: string
}
interface Scope {
  operation: Operation
  project: string
}
interface Request extends Scope {
  operation: "correct" | "cleanup"
  feature: string
  requestId: string
  expiresAt: number
  payload: unknown
}

export function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean" ||
      (typeof value === "number" && Number.isSafeInteger(value))) return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) throw new Error("Invalid JSON value")
  const fields = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return `{${fields.map(([name, item]) => `${JSON.stringify(name)}:${canonical(item)}`).join(",")}}`
}

export function contentDigest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex")
}

export function privateDirectory(directory: string): boolean {
  const uid = process.geteuid?.()
  if (uid === undefined || realpathSync(directory) !== directory) return false
  const root = lstatSync(directory)
  if (!root.isDirectory() || root.uid !== uid || (root.mode & 0o077) !== 0) return false
  for (let parent = dirname(directory); ; parent = dirname(parent)) {
    const stat = lstatSync(parent)
    // A sticky directory protects the next component from replacement by other users.
    if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== uid) ||
        ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)) return false
    if (parent === dirname(parent)) return true
  }
}

export function protectedFile(path: string, excluded: readonly string[]): Buffer {
  if (!isAbsolute(path) || realpathSync(path) !== path || !process.geteuid || process.geteuid() === 0 ||
      excluded.some(root => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep))) {
    throw new Error("Invalid trusted path")
  }
  for (let part = path; ; part = dirname(part)) {
    const stat = lstatSync(part)
    if (stat.uid !== 0 || (stat.mode & 0o022) !== 0 ||
        (part === path ? !stat.isFile() || stat.nlink !== 1 || stat.size > 1048576 : !stat.isDirectory())) {
      throw new Error("Unprotected trust configuration")
    }
    if (dirname(part) === part) break
  }
  return readFileSync(path)
}

export class CorrectionTrust {
  constructor(private readonly keyFile: string, private readonly excluded: readonly string[]) {}

  read(path: string, excluded: readonly string[] = []): Buffer {
    return protectedFile(path, [...this.excluded, ...excluded])
  }

  // Reload the administrator's complete key set for each check. Removal revokes a key.
  private check(scope: Scope, data: unknown, proof: Signature): string | null {
    const config = JSON.parse(this.read(this.keyFile).toString("utf8"))
    if (config.version !== 1 || !Array.isArray(config.keys)) return null
    const ids = new Set<string>()
    const material = new Set<string>()
    const principals = new Map<string, string>()
    let caller: string | null = null
    for (const entry of config.keys) {
      const { id, principal, project, operation, spki } = entry
      if (![id, principal, project, spki].every(x => typeof x === "string" && x.trim().length > 0) ||
          !Object.hasOwn(classes, operation) || ids.has(id)) return null
      const kind = classes[operation as Operation]
      if ((principals.get(principal) ?? kind) !== kind) return null
      principals.set(principal, kind)
      const key = createPublicKey({ format: "der", type: "spki", key: Buffer.from(spki, "base64") })
      if (key.asymmetricKeyType !== "ed25519" || key.export({ type: "spki", format: "der" }).toString("base64") !== spki ||
          material.has(spki)) return null
      ids.add(id)
      material.add(spki)
      if (id !== proof.keyId || project !== scope.project || operation !== scope.operation) continue
      const bytes = Buffer.from(proof.signature, "base64")
      const message = canonical(["conductor/v1", operation, project, id, data])
      if (bytes.length === 64 && bytes.toString("base64") === proof.signature && verify(null, Buffer.from(message), key, bytes)) caller = principal
    }
    return caller
  }

  authorize(request: Request, proof: Signature, now: number, transport: "operator" | "runner" | "anonymous") {
    try {
      const { feature, requestId, expiresAt, payload } = request
      if (transport !== "operator" || !["correct", "cleanup"].includes(request.operation) ||
          !feature || !requestId || !Number.isSafeInteger(now) || !Number.isSafeInteger(expiresAt) ||
          expiresAt <= now || expiresAt > now + 60000) return null
      const payloadDigest = contentDigest(payload)
      const caller = this.check(request, { feature, requestId, expiresAt, payloadDigest }, proof)
      return caller ? { caller, payloadDigest } : null
    } catch { return null }
  }

  verifyDocument(operation: Exclude<Operation, "correct" | "cleanup">, project: string, document: unknown, proof: Signature): boolean {
    try { return this.check({ operation, project }, document, proof) !== null } catch { return false }
  }
}

export function verifyWorkflow(trust: CorrectionTrust, launch: {
  project: string; feature: string; createdAt: number; recordedDigest: string | null
}, current: string | undefined, policyDigest: string, legacyProof?: Signature): boolean {
  if (!current || !/^[a-f0-9]{64}$/.test(current) || current !== policyDigest) return false
  if (launch.recordedDigest !== null) return launch.recordedDigest === current
  if (!legacyProof) return false
  const { project, feature, createdAt } = launch
  return trust.verifyDocument("launch", project, { version: 1, feature, createdAt, workflowDigest: current }, legacyProof)
}
