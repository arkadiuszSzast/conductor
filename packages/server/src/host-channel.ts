import { createHash, randomUUID, sign, type KeyObject } from "node:crypto"
import { dirname } from "node:path"
import { canonical, type CorrectionTrust, type HostRole, type Signature } from "./correction-trust.ts"
import type { ProcessRunner } from "./ports.ts"

// Each host role runs as its own service. The daemon only runs the pinned client
// and accepts a reply that the role's key signed for this exact request and nonce.
export interface HostReply { version: 1; role: HostRole; project: string; requestDigest: string; nonce: string; result: unknown }

const digest = (text: string) => createHash("sha256").update(text).digest("hex")
const LIMIT = 256 * 1024

export class HostChannel {
  constructor(private readonly trust: CorrectionTrust, private readonly process: ProcessRunner,
    private readonly client: { path: string; digest: string }, private readonly signers: Readonly<Record<HostRole, string>>,
    private readonly timeoutMs = 30000) {}

  async call(role: HostRole, project: string, request: unknown): Promise<unknown> {
    const { path } = this.client
    if (createHash("sha256").update(this.trust.read(path)).digest("hex") !== this.client.digest) throw new Error("Unverified host client")
    const stdin = canonical({ project, request })
    if (Buffer.byteLength(stdin) > 1024 * 1024) throw new Error("Host request too large")
    const nonce = randomUUID()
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
export async function serveHostRole(role: HostRole, signer: { keyId: string; key: KeyObject }, nonce: string, stdin: string,
  handle: (project: string, request: unknown) => Promise<unknown>): Promise<string> {
  const input = JSON.parse(stdin) as { project: string; request: unknown }
  if (canonical(input) !== stdin || typeof input.project !== "string" || !/^[0-9a-f-]{36}$/.test(nonce)) throw new Error("Invalid host request")
  const result = await handle(input.project, input.request)
  const reply: HostReply = { version: 1, role, project: input.project, requestDigest: digest(stdin), nonce, result: result ?? null }
  const message = canonical(["conductor/v1", role, input.project, signer.keyId, reply])
  return canonical({ reply, proof: { keyId: signer.keyId, signature: sign(null, Buffer.from(message), signer.key).toString("base64") } })
}
