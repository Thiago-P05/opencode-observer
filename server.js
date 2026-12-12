import { networkInterfaces } from "node:os"
import { createServer } from "node:http"
import { handler } from "./api.js"
import { root } from "./paths.js"
import { openStore } from "./store.js"

process.umask(0o077)
const store = openStore(root)
const server = createServer(handler(store, process.env.OBSERVER_TOKEN))
const address = "127.0.0.1"
if (!networkInterfaces().tailscale0?.some(iface => iface.address === address)) {
  throw new Error("Observer: expected Tailscale interface unavailable")
}
server.listen(8790, address, () => {
  store.collect()
  setInterval(() => store.collect(), 2000)
})
