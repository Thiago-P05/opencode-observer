import { timingSafeEqual } from "node:crypto"

export function handler(store, token) {
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(token ?? "")) throw new Error("Invalid OBSERVER_TOKEN")
  const expected = Buffer.from("Bearer " + token)
  return (req, res) => {
    res.setHeader("Cache-Control","no-store")
    const auth = Buffer.from(req.headers.authorization ?? "")
    if (auth.length !== expected.length || !timingSafeEqual(auth,expected)) {
      res.writeHead(401).end()
      return
    }
    if (req.method !== "GET" || req.url !== "/v1/activity") {
      res.writeHead(404).end()
      return
    }
    try {
      const result = JSON.stringify(store.activity())
      res.writeHead(200, {"Content-Type":"application/json"}).end(result)
    } catch {
      res.writeHead(503).end()
    }
  }
}
