import { readFileSync, realpathSync } from "node:fs"
import { dirname } from "node:path"
import { CorrectionTrust } from "../../src/correction-trust.ts"

export class FixtureTrust extends CorrectionTrust {
  constructor(private readonly directory: string) {
    super(`${directory}/trust.json`, [])
  }

  override read(path: string) {
    if (dirname(realpathSync(path)) !== this.directory) throw new Error("Outside fixture")
    return readFileSync(path)
  }
}
