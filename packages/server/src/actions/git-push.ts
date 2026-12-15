import type { ActionHandler } from "../action-host.ts"

export const gitPush: ActionHandler = async (ctx, deps) => {
  const remote = String(ctx.inputs.remote ?? "origin")
  const branch = String(ctx.inputs.branch)
  const setUpstream = Boolean(ctx.inputs.set_upstream ?? true)
  const ref = `refs/heads/${branch}`
  const valid = await deps.process.exec(["git", "check-ref-format", ref], { cwd: ctx.workdir })
  if (valid.code !== 0 || branch.startsWith("-")) {
    return { status: "failed", error: `invalid branch name: ${branch}` }
  }
  const rev = await deps.process.exec(["git", "rev-parse", "--verify", `${ref}^{commit}`], { cwd: ctx.workdir })
  const sha = rev.stdout.trim()
  if (ctx.verifiedHead !== undefined && sha !== ctx.verifiedHead) {
    return { status: "failed", error: "The branch changed after verification." }
  }
  if (rev.code !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) {
    return { status: "failed", error: `git rev-parse ${ref} exited ${rev.code}: ${rev.output.slice(-2000)}` }
  }
  const options: string[] = []
  if (ctx.verifiedHead !== undefined) {
    const old = ctx.verifiedRemoteHead
    if (old === undefined || (old !== null && (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(old) || old.length !== sha.length))) {
      return { status: "failed", error: "The remote commit is unknown." }
    }
    // The lease checks the remote value but does not enforce a fast-forward.
    if (old !== null && (await deps.process.exec(["git", "--no-replace-objects", "merge-base", "--is-ancestor", old, sha], { cwd: ctx.workdir })).code !== 0) {
      return { status: "failed", error: "The candidate does not include the remote commit." }
    }
    options.push("--no-follow-tags", "--no-recurse-submodules", `--force-with-lease=${ref}:${old ?? ""}`)
  }
  const push = await deps.process.exec(["git", "push", ...options, "--", remote, `${sha}:${ref}`], { cwd: ctx.workdir })
  if (push.code !== 0) {
    return { status: "failed", error: `git push exited ${push.code}: ${push.output.slice(-2000)}` }
  }
  if (setUpstream) {
    const upstream = await deps.process.exec(["git", "branch", `--set-upstream-to=${remote}/${branch}`, "--", branch], { cwd: ctx.workdir })
    if (upstream.code !== 0) {
      return { status: "failed", error: `pushed ${sha}, but setting upstream exited ${upstream.code}: ${upstream.output.slice(-2000)}` }
    }
  }
  return { status: "succeeded", outputs: { sha } }
}
