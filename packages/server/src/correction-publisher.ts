import { lstatSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import type { ActionHostExecuteResult } from "./action-host.ts"
import { gitPush } from "./actions/git-push.ts"
import { githubPrCreate } from "./actions/github-pr-create.ts"
import { githubPrMerge } from "./actions/github-pr-merge.ts"
import type { PublicationRequest } from "./correction.ts"
import type { ProcessRunner } from "./ports.ts"

// Run only in the publisher account. The host supplies a private bare repository
// populated with verified objects, never a checkout or config from the runner.
export interface PublicationTarget {
  directory: string
  repository: string
  base: string
  branch: string
  feature: string
  token: string
}

const refused = { ok: false, error: "Cannot confirm publication." } as const

function privateMirror(directory: string): boolean {
  const uid = process.geteuid?.()
  if (uid === undefined || realpathSync(directory) !== directory) return false
  const root = lstatSync(directory)
  if (!root.isDirectory() || root.uid !== uid || (root.mode & 0o077) !== 0) return false
  for (let parent = dirname(directory); ; parent = dirname(parent)) {
    const stat = lstatSync(parent)
    // A sticky directory protects the next component from replacement by other users.
    if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== uid) ||
        ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)) return false
    if (parent === dirname(parent)) break
  }
  const config = lstatSync(join(directory, "config"))
  return config.isFile() && config.uid === uid && config.nlink === 1 && (config.mode & 0o022) === 0 &&
    config.size <= 4096 && !lstatSync(join(directory, "commondir"), { throwIfNoEntry: false })
}

export async function publishFromMirror(inner: ProcessRunner, target: PublicationTarget,
  request: PublicationRequest): Promise<ActionHostExecuteResult> {
  const { directory, repository, branch, base, feature, token } = target
  const { operation, verifiedHead, verifiedRemoteHead, pr } = request
  if (!directory.startsWith("/") || !token || !/^[\w-]+\/[\w-][\w.-]*$/.test(repository) ||
      request.feature !== feature || request.branch !== branch || request.base !== base || branch === base ||
      ![branch, base].every(ref => /^[\w][\w./-]*$/.test(ref)) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(verifiedHead) ||
      !["push", "create", "merge"].includes(operation) || (operation !== "push" && verifiedRemoteHead !== verifiedHead) ||
      (operation === "merge" && (!pr || !Number.isSafeInteger(pr) || pr < 1 || !["merge", "rebase", "squash"].includes(request.method ?? "squash")))) return refused
  const url = `https://github.com/${repository}.git`
  const common = { PATH: "/usr/bin:/bin", LANG: "C", HOME: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GH_REPO: repository,
    GH_PROMPT_DISABLED: "1", GH_CONFIG_DIR: "/dev/null", GH_NO_UPDATE_NOTIFIER: "1" }
  const runner: ProcessRunner = {
    async shell() { throw new Error("Shell commands are disabled.") },
    async exec([program, ...args]) {
      const options = { cwd: directory, exactEnv: true, timeoutMs: 60000 }
      if (program === "gh") return inner.exec(["gh", ...args], { ...options, env: { ...common, GH_TOKEN: token } })
      if (program !== "git") throw new Error("Unexpected publisher program.")
      const remote = args[0] === "push"
      if (remote && args[1] === "origin") {
        if (args[2] !== "--delete" || args[3] !== branch) throw new Error("Unexpected cleanup branch.")
        const ref = `refs/heads/${branch}`
        args = ["push", "--no-follow-tags", "--no-recurse-submodules", `--force-with-lease=${ref}:${verifiedHead}`, "--", url, `:${ref}`]
      }
      if (remote && args[args.indexOf("--") + 1] !== url) throw new Error("Unexpected remote.")
      if (args[0] === "branch") {
        if (args[1] !== "-D" || args[2] !== branch) throw new Error("Unexpected local branch.")
        args = ["update-ref", "--no-deref", "-d", `refs/heads/${branch}`, verifiedHead]
      }
      const gitEnv = { ...common, GIT_DIR: directory, GIT_CEILING_DIRECTORIES: directory }
      return inner.exec(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "credential.helper=",
        "-c", "http.sslVerify=true", "-c", "http.proxy=",
        "-c", "http.followRedirects=false", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
        ...(remote ? ["-c", "credential.helper=!gh auth git-credential"] : []), ...args],
      { ...options, env: remote ? { ...gitEnv, GH_TOKEN: token } : gitEnv })
    },
  }
  try {
    if (!privateMirror(directory)) return refused
    const cwd = { cwd: directory }
    // A publisher mirror has no remotes. Reject includes and URL rewrites before using credentials.
    const config = await runner.exec(["git", "config", "--local", "--no-includes", "--null", "--list"], cwd)
    if (config.code !== 0 || !config.stdout.endsWith("\0") || config.stdout.length > 4096) return refused
    const entries = config.stdout.slice(0, -1).split("\0")
    if (!entries.includes("core.bare\ntrue") || entries.some(entry =>
      !/^(?:core\.(?:bare|filemode|logallrefupdates|ignorecase|precomposeunicode)\n(?:true|false)|core\.repositoryformatversion\n[01]|extensions\.objectformat\nsha256)$/.test(entry))) return refused
    const bare = await runner.exec(["git", "rev-parse", "--is-bare-repository"], cwd)
    if (bare.code !== 0 || bare.stdout.trim() !== "true") return refused
    const head = await runner.exec(["git", "rev-parse", "--verify", `refs/heads/${branch}^{commit}`], cwd)
    if (head.code !== 0 || head.stdout.trim() !== verifiedHead) return refused
    if (operation === "merge") {
      const view = await runner.exec(["gh", "pr", "view", String(pr), "--json", "number,state,headRefOid,headRefName,baseRefName,isCrossRepository"], cwd)
      const info = JSON.parse(view.stdout)
      if (view.code !== 0 || info.number !== pr || info.state !== "OPEN" || info.isCrossRepository !== false ||
          info.headRefOid !== verifiedHead || info.headRefName !== branch || info.baseRefName !== base) return refused
    }
    const handler = { push: gitPush, create: githubPrCreate, merge: githubPrMerge }[operation]
    const result = await handler({ featureId: feature, jobId: "publication", stepId: operation, workdir: directory,
      verifiedHead, verifiedRemoteHead, capabilities: [], inputs: { branch, remote: url, set_upstream: false,
        head: branch, base, title: request.title, body: request.body, draft: request.draft, pr, method: request.method,
        resolve_threads: request.resolveThreads, delete_branch: request.deleteBranch } },
    { process: runner, log: { log: () => {} }, now: Date.now, runLog: () => {}, sleep: async () => {} })
    return result.status === "succeeded" ? { ok: true, outputs: result.outputs } : refused
  } catch { return refused }
}
