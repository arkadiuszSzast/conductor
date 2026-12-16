import { Database } from "bun:sqlite"
import { lstatSync } from "node:fs"
import { join } from "node:path"
import { contentDigest, privateDirectory } from "./correction-trust.ts"
import type { CorrectionEnvironment } from "./correction.ts"

// Use a separate lock file. Never hold the workflow database open for writes across an await.
export class LockBusy extends Error {
  constructor() { super("Lock held by another process") }
}

export const lockBusy = (error: unknown) => error instanceof LockBusy

// waitMs lets a host share one project lock with STOP from another process of the same account.
export function correctionLock(directory: string, waitMs = 0): CorrectionEnvironment["exclusive"] {
  const pending = new Map<string, Promise<void>>()
  return async (feature, work) => {
    const previous = pending.get(feature)
    const next = (previous ?? Promise.resolve()).then(() => withLock(directory, feature, work, waitMs))
    const tail = next.then(() => {}, () => {})
    pending.set(feature, tail)
    try { return await next } finally {
      if (pending.get(feature) === tail) pending.delete(feature)
    }
  }
}

async function withLock<T>(directory: string, feature: string, work: () => Promise<T>, waitMs: number): Promise<T> {
    if (!privateDirectory(directory)) throw new Error("Invalid lock directory")
    const path = join(directory, `${contentDigest(feature)}.lock`)
    const existing = lstatSync(path, { throwIfNoEntry: false })
    if (existing && (!existing.isFile() || existing.nlink !== 1 || existing.uid !== process.geteuid?.() ||
        (existing.mode & 0o022) !== 0)) throw new Error("Invalid lock file")
    const lock = new Database(path, { create: true })
    try {
      lock.run("PRAGMA busy_timeout = 0")
      // A synchronous busy wait would stall the event loop that holds the lock. Retry asynchronously instead.
      const deadline = Date.now() + (Number.isSafeInteger(waitMs) && waitMs > 0 && waitMs <= 60000 ? waitMs : 0)
      for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
        try { lock.run("BEGIN IMMEDIATE"); break } catch (error) {
          if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error
          if (Date.now() + delay > deadline) throw new LockBusy()
          await new Promise(resolve => setTimeout(resolve, delay))
        }
      }
      try { return await work() } finally { lock.run("ROLLBACK") }
    } finally { lock.close() }
}
