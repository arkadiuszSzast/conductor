import { createHash, randomUUID, sign, type KeyObject } from "node:crypto"
import { dirname } from "node:path"
import { canonical, type CorrectionTrust, type HostRole, type Signature } from "./correction-trust.ts"
import type { ProcessRunner } from "./ports.ts"

// Each host role runs as its own service. The daemon only runs the pinned client
// and accepts a reply that the role's key signed for this exact request and nonce.
export interface HostReply { version: 1; role: HostRole; project: string; requestDigest: string; nonce: string; result: unknown }

const digest = (text: string) => createHash("sha256").update(text).digest("hex")
const LIMIT = 256 * 1024

export interface HostRequest { version: 1; role: HostRole; project: string; nonce: string; issuedAt: number; request: unknown }
type Signer = { keyId: string; key: KeyObject }

export class HostChannel {
  constructor(private readonly trust: CorrectionTrust, private readonly process: ProcessRunner,
    private readonly client: { path: string; digest: string }, private readonly signers: Readonly<Record<HostRole, string>>,
    // The daemon's own request key. Services reject requests it did not sign.
    private readonly caller: () => Signer, private readonly timeoutMs = 30000, private readonly now: () => number = Date.now) {}

  async call(role: HostRole, project: string, request: unknown): Promise<unknown> {
    const { path } = this.client
    if (createHash("sha256").update(this.trust.read(path)).digest("hex") !== this.client.digest) throw new Error("Unverified host client")
    const nonce = randomUUID()
    const signer = this.caller()
    const envelope: HostRequest = { version: 1, role, project, nonce, issuedAt: this.now(), request }
    const message = canonical(["conductor/v1", "request", project, signer.keyId, envelope])
    const stdin = canonical({ envelope, proof: { keyId: signer.keyId, signature: sign(null, Buffer.from(message), signer.key).toString("base64") } })
    if (Buffer.byteLength(stdin) > 1024 * 1024) throw new Error("Host request too large")
    const result = await this.process.exec([path, role, nonce], { cwd: dirname(path), exactEnv: true, env: { LANG: "C" },
      stdin, timeoutMs: this.timeoutMs })
    if (result.code !== 0 || Buffer.byteLength(result.stdout) >= LIMIT || result.stdout.includes("\ufffd")) throw new Error("Host service failed")
    const { reply, proof } = JSON.parse(result.stdout) as { reply: HostReply; proof: Signature }
    if (!reply || typeof reply !== "object" || canonical(Object.keys(reply).sort()) !==
          canonical(["nonce", "project", "requestDigest", "result", "role", "version"]) ||
        reply.version !== 1 || reply.role !== role || reply.project !== project || reply.nonce !== nonce ||
        reply.requestDigest !== digest(stdin) || proof?.keyId !== this.signers[role] ||
        !this.trust.verifyDocument(role, project, reply, proof)) throw new Error("Unverified host reply")
    return reply.result
  }
}

// Service side. Run it in the role's own account with a key the daemon cannot read.
// It accepts only a fresh request that the daemon signed for this role, and each nonce once.
export interface HostService { trust: CorrectionTrust; signer: Signer; seen: Map<string, number>; now?: () => number; maxAgeMs?: number }

export async function serveHostRole(role: HostRole, service: HostService, nonce: string, stdin: string,
  handle: (project: string, request: unknown) => Promise<unknown>): Promise<string> {
  const { trust, signer, seen } = service
  const now = (service.now ?? Date.now)()
  const maxAge = service.maxAgeMs ?? 60000
  const input = JSON.parse(stdin) as { envelope: HostRequest; proof: Signature }
  const envelope = input?.envelope
  if (canonical(input) !== stdin || !envelope || canonical(Object.keys(envelope).sort()) !==
        canonical(["issuedAt", "nonce", "project", "request", "role", "version"]) || envelope.version !== 1 || envelope.role !== role ||
      typeof envelope.project !== "string" || envelope.nonce !== nonce || !/^[0-9a-f-]{36}$/.test(nonce) ||
      !Number.isSafeInteger(envelope.issuedAt) || envelope.issuedAt > now + 5000 || now - envelope.issuedAt > maxAge ||
      seen.has(nonce) || !trust.verifyDocument("request", envelope.project, envelope, input.proof)) throw new Error("Unauthenticated host request")
  for (const [key, at] of seen) if (now - at > maxAge) seen.delete(key)
  seen.set(nonce, now)
  const result = await handle(envelope.project, envelope.request)
  const reply: HostReply = { version: 1, role, project: envelope.project, requestDigest: digest(stdin), nonce, result: result ?? null }
  const message = canonical(["conductor/v1", role, envelope.project, signer.keyId, reply])
  return canonical({ reply, proof: { keyId: signer.keyId, signature: sign(null, Buffer.from(message), signer.key).toString("base64") } })
}
