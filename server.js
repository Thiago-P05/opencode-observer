import { createServer } from "node:http"
import { handler } from "./api.js"
import { root } from "./paths.js"
import { openStore } from "./store.js"

process.umask(0o077)
const store = openStore(root)
const server = createServer(handler(store, process.env.OBSERVER_TOKEN))
server.listen(8790, "127.0.0.1", () => {
  store.collect()
  setInterval(() => store.collect(), 2000)
})
