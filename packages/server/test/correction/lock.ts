import { correctionLock } from "../../src/correction-lock.ts"

try {
  await correctionLock(process.cwd())("f", async () => {
    if (process.argv.includes("--exit-inside")) process.exit(37)
    console.log("entered")
  })
} catch (error) {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "SQLITE_BUSY") throw error
  console.log("busy")
}
