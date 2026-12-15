import type { FeatureState } from "@conductor/core"
import type { CorrectionEnvironment, DeliveryProof } from "./correction.ts"
import type { ProcessRunner } from "./ports.ts"

type Target = Pick<FeatureState, "id" | "projectDir" | "branch" | "worktree">
type Attestation = Omit<DeliveryProof, "remote" | "clean" | "head">
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

// The local reader runs in the isolated checkout account. The remote reader never enters that checkout.
export function gitInspection(target: Target & { repository: string }, local: ProcessRunner, remote: ProcessRunner,
  attest: (head: string, remoteHead: string | null) => Promise<Attestation | null>): CorrectionEnvironment["inspect"] {
  const { id, projectDir, branch, worktree, repository } = target
  return async state => {
    if (!worktree?.startsWith("/") || !branch || !/^[\w][\w./-]*$/.test(branch) || !/^[\w-]+\/[\w-][\w.-]*$/.test(repository) ||
        state.id !== id || state.projectDir !== projectDir || state.branch !== branch || state.worktree !== worktree) return null
    const ref = `refs/heads/${branch}`
    const options = { exactEnv: true, timeoutMs: 10000, env: { PATH: "/usr/bin:/bin", HOME: "/dev/null", LANG: "C",
      GIT_NO_REPLACE_OBJECTS: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } }
    const read = async (...args: string[]) => {
      const result = await local.exec(["git", "--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
        "-c", "protocol.allow=never", ...args], { ...options, cwd: worktree })
      if (result.code !== 0 || result.stderr) throw new Error("Cannot verify checkout")
      return result.stdout
    }
    try {
      if (await read("rev-parse", "--show-toplevel") !== worktree + "\n" || await read("symbolic-ref", "HEAD") !== ref + "\n") return null
      const head = (await read("rev-parse", "--verify", "HEAD^{commit}")).trim()
      if (!oid.test(head)) return null
      const clean = await read("status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none") === ""
      const result = await remote.exec(["git", "-c", "http.followRedirects=false", "-c", "protocol.allow=never",
        "-c", "protocol.https.allow=always", "ls-remote", "--exit-code", "--refs", "--", `https://github.com/${repository}.git`, ref],
      { ...options, cwd: "/" })
      if (result.stderr) return null
      let remoteHead: string | null = null
      if (result.code === 0) {
        const [sha] = result.stdout.split("\t")
        if (!sha || !oid.test(sha) || result.stdout !== `${sha}\t${ref}\n`) return null
        remoteHead = sha
      } else if (result.code !== 2 || result.stdout !== "") return null
      const proof = await attest(head, remoteHead)
      if (!proof || (proof.publication && proof.publication.remoteHead !== remoteHead) ||
          (remoteHead !== null && proof.unpublished !== false)) return null
      return { ...proof, clean, head, remote: remoteHead === null ? "absent" : "present" }
    } catch { return null }
  }
}
