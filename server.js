import { watchKnowledge } from "./watch.js"
import {readFileSync,existsSync} from "node:fs"
import {join} from "node:path"
import { createServer } from "node:http"
import { networkInterfaces } from "node:os"
import { handler } from "./api.js"
import { createBackend } from "./backend.js"
import { loadConfig } from "./config.js"
import { openStore } from "./store.js"

process.umask(0o077)

const cfg = loadConfig()
const store = openStore(cfg.stateRoot, cfg.sourceDb)

// The reviewer is optional at boot: a missing or broken reviewer.js leaves the
// dashboard, the inventory and the audit trail working and only disables proposals.
let reviewer = null
try {
  const module = await import("./reviewer.js")
  // Both roots are shared with reviewer.js so a session is accepted only when its
  // directory is exactly the bot directory this backend inventories.
  reviewer = module.createReviewer({ source: cfg.sourceDb, bots: cfg.botsRoot })
} catch {
  console.warn("Observer: reviewer unavailable, proposals disabled")
}

const backend = createBackend({ store, cfg, reviewer })
const address = "127.0.0.1"

if (!networkInterfaces().tailscale0?.some(iface => iface.address === address)) {
  throw new Error("Observer: expected Tailscale interface unavailable")
}

const knowledge = watchKnowledge(cfg.botsRoot,backend.scan)
const keyPath = join(cfg.stateRoot,"management.key")
const admin = existsSync(keyPath) ? readFileSync(keyPath,"utf8").trim() : undefined
const server = createServer(handler(backend, process.env.OBSERVER_TOKEN,admin))

server.listen(8790, address, () => {
  setInterval(() => {
    void backend.tick().catch(() => console.warn("Observer: tick failed"))
  }, 1000)
})

function shutdown() {
  knowledge.close()
  server.close()
  backend.close()
  process.exit(0)
}

process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)
