import { readFileSync, realpathSync } from "node:fs"
import { dirname } from "node:path"
import { CorrectionTrust } from "../../src/correction-trust.ts"
import type { ProviderExecutor } from "../../src/correction-provider.ts"
import { realProcessRunner } from "../../src/process.ts"

export const fixtureExecutor: ProviderExecutor = {
  invoke: (_, provider, stdin) => realProcessRunner.exec([provider.path], { cwd: dirname(provider.path),
    exactEnv: true, env: { LANG: "C" }, stdin, timeoutMs: provider.timeoutMs }),
}

export class FixtureTrust extends CorrectionTrust {
  constructor(private readonly directory: string) {
    super(`${directory}/trust.json`, [])
  }

  override read(path: string) {
    if (dirname(realpathSync(path)) !== this.directory) throw new Error("Outside fixture")
    return readFileSync(path)
  }
}
