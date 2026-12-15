import { Database } from "bun:sqlite"
import { lstatSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { contentDigest } from "./correction-trust.ts"
import type { CorrectionEnvironment } from "./correction.ts"

// Use a separate lock file. Never hold the workflow database open for writes across an await.
export function correctionLock(directory: string): CorrectionEnvironment["exclusive"] {
  const pending = new Map<string, Promise<void>>()
  return async (feature, work) => {
    const previous = pending.get(feature)
    const next = (previous ?? Promise.resolve()).then(() => withLock(directory, feature, work))
    const tail = next.then(() => {}, () => {})
    pending.set(feature, tail)
    try { return await next } finally {
      if (pending.get(feature) === tail) pending.delete(feature)
    }
  }
}

async function withLock<T>(directory: string, feature: string, work: () => Promise<T>): Promise<T> {
    const root = lstatSync(directory)
    if (!root.isDirectory() || root.uid !== process.geteuid?.() || (root.mode & 0o077) !== 0 ||
        realpathSync(directory) !== directory) throw new Error("Invalid lock directory")
    const path = join(directory, `${contentDigest(feature)}.lock`)
    const existing = lstatSync(path, { throwIfNoEntry: false })
    if (existing && (!existing.isFile() || existing.nlink !== 1 || existing.uid !== root.uid)) throw new Error("Invalid lock file")
    const lock = new Database(path, { create: true })
    try {
      lock.run("PRAGMA busy_timeout = 0")
      lock.run("BEGIN IMMEDIATE")
      try { return await work() } finally { lock.run("ROLLBACK") }
    } finally { lock.close() }
}
