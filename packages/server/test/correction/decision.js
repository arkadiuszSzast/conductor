const request = JSON.parse(await Bun.stdin.text())
if (process.env.HOME || process.env.PATH) process.exit(2)
const reply = { version: 1, request, accepted: true, human: true, owner: "owner", votes: ["reviewer"], value: "approved" }
switch (request.reference) {
  case "timeout": await Bun.sleep(2000); break
  case "malformed": console.log("{"); process.exit(0)
  case "error": process.exitCode = 1; break
  case "revoked": reply.accepted = false; break
  case "machine": reply.human = false; break
  case "old": request.revision--; break
  case "version": reply.version++; break
}
console.log(JSON.stringify(reply))
