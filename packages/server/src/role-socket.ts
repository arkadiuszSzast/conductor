import { lstatSync, unlinkSync } from "node:fs"
import { dirname } from "node:path"

// One request per connection: a JSON line in, a JSON line out. JSON escapes
// every newline, so a line is a complete frame.
export interface RoleRequest { args: string[]; stdin: string }
export interface RoleResponse { code: number; stdout: string }

const LIMIT = 2 * 1024 * 1024

// Only the role account can create a socket in a directory that it owns and
// that nobody else can write. A squatted path fails this check.
export function roleSocketOwned(path: string, uid: number): boolean {
  try {
    const dir = lstatSync(dirname(path))
    const socket = lstatSync(path)
    return dir.isDirectory() && dir.uid === uid && (dir.mode & 0o022) === 0 && socket.isSocket() && socket.uid === uid
  } catch { return false }
}

export function callRole(path: string, uid: number, request: RoleRequest, timeoutMs: number): Promise<RoleResponse> {
  if (!roleSocketOwned(path, uid)) return Promise.reject(new Error("Untrusted role socket"))
  return new Promise((resolve, reject) => {
    let buffer = ""
    let settled = false
    const finish = (error: Error | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) return reject(error)
      try {
        const reply = JSON.parse(buffer.slice(0, buffer.indexOf("\n"))) as RoleResponse
        if (!Number.isSafeInteger(reply.code) || typeof reply.stdout !== "string") throw new Error("Malformed role reply")
        resolve(reply)
      } catch (cause) { reject(cause as Error) }
    }
    const timer = setTimeout(() => finish(new Error("Role service timeout")), timeoutMs)
    Bun.connect({ unix: path, socket: {
      open(socket) { socket.write(JSON.stringify(request) + "\n") },
      data(socket, data) {
        buffer += data.toString()
        if (buffer.length > LIMIT) { socket.end(); finish(new Error("Role reply too large")) }
        else if (buffer.includes("\n")) { socket.end(); finish(null) }
      },
      close() { finish(buffer.includes("\n") ? null : new Error("Role service closed")) },
      error(_, error) { finish(error) },
    } }).catch(error => finish(error as Error))
  })
}

export function serveRole(path: string, handle: (request: RoleRequest) => Promise<RoleResponse>) {
  try { if (lstatSync(path).isSocket()) unlinkSync(path) } catch {}
  return Bun.listen<{ buffer: string; done: boolean }>({ unix: path, socket: {
    open(socket) { socket.data = { buffer: "", done: false } },
    data(socket, data) {
      const state = socket.data
      if (state.done) return
      state.buffer += data.toString()
      if (state.buffer.length > LIMIT) { state.done = true; socket.end(); return }
      const end = state.buffer.indexOf("\n")
      if (end < 0) return
      state.done = true
      let request: RoleRequest
      try {
        request = JSON.parse(state.buffer.slice(0, end))
        if (!Array.isArray(request.args) || !request.args.every(a => typeof a === "string") || typeof request.stdin !== "string") throw new Error()
      } catch { socket.end(JSON.stringify({ code: 2, stdout: "" }) + "\n"); return }
      handle(request).then(reply => socket.end(JSON.stringify(reply) + "\n"),
        () => socket.end(JSON.stringify({ code: 1, stdout: "" }) + "\n"))
    },
  } })
}

// The host installs this program root-owned and pins its digest. The constants
// name each role socket and the account that must own it.
export function roleClientProgram(runtime: string, module: string, sockets: Readonly<Record<string, { path: string; uid: number }>>) {
  return `#!${runtime}
import { callRole } from ${JSON.stringify(module)}
const sockets = ${JSON.stringify(sockets)}
const [role, ...rest] = process.argv.slice(2)
const target = Object.hasOwn(sockets, role) ? sockets[role] : null
if (!target) process.exit(2)
try {
  const reply = await callRole(target.path, target.uid, { args: [role, ...rest], stdin: await Bun.stdin.text() }, 290000)
  process.stdout.write(reply.stdout)
  process.exitCode = reply.code
} catch { process.exitCode = 1 }
`
}
