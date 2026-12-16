import { correctionLock, lockBusy } from "../../src/correction-lock.ts"

try {
  await correctionLock(process.cwd())("f", async () => {
    if (process.argv.includes("--exit-inside")) process.exit(37)
    console.log("entered")
  })
} catch (error) {
  if (!lockBusy(error)) throw error
  console.log("busy")
}
