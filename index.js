import { Plugin } from "@opencode/plugin"
import { mkdir, writeFile, rename } from "node:fs/promises"
import { join } from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { root } from "./paths.js"

export async function capture(dir, event, kind) {
  const { sessionID, messageID, id } = event
  if (!sessionID || !messageID || (kind !== "prompt" && !id)) return
  if (event.agent === "observer" || event.metadata?.observer === true) return
  const key = createHash("sha256").update(JSON.stringify([
    sessionID, messageID, kind === "prompt" ? null : id
  ])).digest("hex")
  const payload = JSON.stringify({ sessionID, kind, time: Date.now() })
  const folder = join(dir,"inbox")
  const tmp = join(folder, randomUUID() + ".tmp")
  await mkdir(folder, { recursive:true, mode:0o700 })
  await writeFile(tmp, payload, { flag:"wx", mode:0o600 })
  await rename(tmp, join(folder, key + ".json"))
}

export default Plugin.define({
  id: "opencode-observer",
  async setup(ctx) {
    function record(event, kind) {
      void capture(root, event, kind).catch(() => console.warn("Observer: event not saved"))
    }
    await ctx.session.hook("prompt", event => record(event, "prompt"))
    await ctx.tool.hook("execute.after", event => record(event, event.status))
  }
})
