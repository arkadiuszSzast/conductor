import type { ActionHandler } from "../action-host.ts"

interface PrView {
  readonly number: number
  readonly url: string
}

export const githubPrCreate: ActionHandler = async (ctx, deps) => {
  const title = String(ctx.inputs.title)
  const body = String(ctx.inputs.body ?? "")
  const base = String(ctx.inputs.base ?? "main")
  const head = String(ctx.inputs.head)
  const draft = Boolean(ctx.inputs.draft ?? false)

  const args = ["gh", "pr", "create", "--title", title, "--body", body, "--base", base, "--head", head, ...(draft ? ["--draft"] : [])]
  const create = await deps.process.exec(args, { cwd: ctx.workdir })
  if (ctx.verifiedHead !== undefined && (create.code === 0 || /already exists/i.test(create.output))) {
    const number = create.code === 0 ? /\/pull\/(\d+)$/.exec(create.stdout.trim())?.[1] : undefined
    if (create.code === 0 && !number) return { status: "failed", error: "The pull request number is unknown." }
    const view = await deps.process.exec(["gh", "pr", "view", number ?? head, "--json",
      "number,url,state,headRefOid,headRefName,baseRefName,isCrossRepository"], { cwd: ctx.workdir })
    try {
      const pr = JSON.parse(view.stdout)
      if (view.code === 0 && pr.state === "OPEN" && pr.isCrossRepository === false && pr.headRefOid === ctx.verifiedHead &&
          pr.headRefName === head && pr.baseRefName === base && Number.isSafeInteger(pr.number) && pr.number > 0 &&
          (!number || String(pr.number) === number) && typeof pr.url === "string" && pr.url.endsWith(`/pull/${pr.number}`)) {
        return { status: "succeeded", outputs: { number: pr.number, url: pr.url } }
      }
    } catch { /* No confirmation. */ }
    return { status: "failed", error: "Cannot confirm the pull request for the verified commit." }
  }
  if (create.code === 0) {
    const match = /\/pull\/(\d+)/.exec(create.stdout)
    if (!match?.[1]) {
      return { status: "failed", error: `gh pr create: cannot parse PR number from: ${create.stdout.trim()}` }
    }
    return { status: "succeeded", outputs: { number: Number(match[1]), url: create.stdout.trim() } }
  }

  if (/already exists/i.test(create.output)) {
    const view = await deps.process.exec(["gh", "pr", "view", head, "--json", "number,url"], { cwd: ctx.workdir })
    if (view.code !== 0) {
      return { status: "failed", error: `gh pr create failed (${create.output.slice(-1000)}) and recovery gh pr view exited ${view.code}: ${view.output.slice(-1000)}` }
    }
    let parsed: PrView
    try {
      parsed = JSON.parse(view.stdout) as PrView
    } catch {
      return { status: "failed", error: `gh pr view: cannot parse JSON: ${view.stdout.slice(0, 500)}` }
    }
    return { status: "succeeded", outputs: { number: parsed.number, url: parsed.url } }
  }

  return { status: "failed", error: `gh pr create exited ${create.code}: ${create.output.slice(-2000)}` }
}
