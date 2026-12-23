import { timingSafeEqual } from "node:crypto"
import { HttpError } from "./errors.js"
import { isId, isSessionId } from "./sanitize.js"

const MAX_BODY = 8192

function send(res, status, body) {
  const headers = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Type": "application/json"
  }
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value)
  res.writeHead(status, headers)
  res.end(JSON.stringify(body))
}

function readBody(req) {
  const limit = req.url === "/v1/approve" ? 400_000 : MAX_BODY
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", chunk => {
      size += chunk.length
      if (size > limit) {
        // Stop buffering but keep the socket open so the client still receives the
        // 413 instead of a reset. Memory stays bounded by MAX_BODY.
        if (chunks.length) chunks.length = 0
        reject(new HttpError(413, "body_too_large"))
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", () => reject(new HttpError(400, "bad_request")))
  })
}

async function readJson(req) {
  const type = String(req.headers["content-type"] ?? "").toLowerCase()
  if (!type.startsWith("application/json")) throw new HttpError(415, "unsupported_media_type")
  const raw = await readBody(req)
  if (!raw.trim()) throw new HttpError(400, "bad_request")
  try {
    const value = JSON.parse(raw)
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object")
    return value
  } catch {
    throw new HttpError(400, "bad_json")
  }
}

// The API is not a browser surface: it uses a bearer token and no CORS headers, so a
// request carrying a browser Origin cannot be a legitimate same-origin call and is
// rejected before any state changes. Sec-Fetch-Site covers the same case when a
// browser sends it.
function assertSameSite(req) {
  const site = req.headers["sec-fetch-site"]
  if (typeof site === "string" && site !== "same-origin" && site !== "none") throw new HttpError(403, "cross_site")
  if (typeof req.headers.origin === "string") throw new HttpError(403, "cross_site")
}

const POST_ROUTES = {
  "/v1/review": (store, body) => {
    if (!isSessionId(body.sessionId)) throw new HttpError(400, "bad_request")
    return store.requestReview(body.sessionId)
  },
  "/v1/propose": (store, body) => store.propose(body),
  "/v1/file": (store, body) => store.readFile(body),
  "/v1/eval/plan": (store, body) => {
    if (!isId(body.reviewId)) throw new HttpError(400, "bad_request")
    return store.requestEvaluation(body.reviewId)
  },
  "/v1/eval/approve": (store, body) => {
    if (!isId(body.id)) throw new HttpError(400, "bad_request")
    return store.approveEvaluation(body.id)
  },
  "/v1/eval/reject": (store, body) => {
    if (!isId(body.id)) throw new HttpError(400, "bad_request")
    return store.rejectEvaluation(body.id)
  },
  "/v1/weekly": (store, body) => store.requestWeekly(),
  "/v1/approve": (store, body) => {
    if (!isId(body.id)) throw new HttpError(400, "bad_request")
    if (body.after !== undefined && typeof body.after !== "string") throw new HttpError(400, "bad_request")
    return store.approve(body.id, body.after)
  },
  "/v1/reject": (store, body) => {
    if (!isId(body.id)) throw new HttpError(400, "bad_request")
    return store.reject(body.id)
  },
  "/v1/revert": (store, body) => {
    if (!isId(body.id)) throw new HttpError(400, "bad_request")
    return store.revert(body.id)
  }
}

function read(store, method) {
  if (typeof store[method] !== "function") throw new HttpError(503, "unavailable")
  return store[method]()
}

export function handler(store, token, adminToken) {
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(token ?? "")) throw new Error("Invalid OBSERVER_TOKEN")
  if (adminToken !== undefined && (!/^[a-zA-Z0-9_-]{32,128}$/.test(adminToken) || adminToken===token)) throw Error("Invalid management credential")
  const admin = adminToken && Buffer.from("Bearer " + adminToken)
  const expected = Buffer.from("Bearer " + token)
  return async function serve(req, res) {
    res.setHeader("Cache-Control", "no-store")
    const auth = Buffer.from(req.headers.authorization ?? "")
    const manage = Boolean(admin && auth.length === admin.length && timingSafeEqual(auth,admin))
    if (!manage && (auth.length !== expected.length || !timingSafeEqual(auth, expected))) {
      res.writeHead(401).end()
      return
    }
    const method = req.method ?? "GET"
    const url = typeof req.url === "string" ? req.url : ""
    try {
      if (method === "GET" && url === "/v1/activity") {
        send(res, 200, read(store, "activity"))
        return
      }
      if (method === "GET" && url === "/v1/overview") {
        const data = read(store, "overview")
        if (!manage) {
          data.groups = []
          data.audits = []
          data.report = null
          for (const agent of data.agents) for (const file of agent.files) file.editable = false
          for (const row of [...data.reviews,...data.history]) {
            row.before = row.after = ""
            if ("summary" in row) row.summary = ""
          }
        }
        send(res, 200, {...data,automation:{...data.automation,canManage:manage}})
        return
      }
      if (method === "GET" && url === "/v1/evaluations") {
        if (!manage) throw new HttpError(403, "management_required")
        send(res, 200, read(store, "evaluations"))
        return
      }
      const route = method === "POST" ? POST_ROUTES[url] : undefined
      if (!route) throw new HttpError(404, "not_found")
      if (!manage) throw new HttpError(403,"management_required")
      assertSameSite(req)
      const body = await readJson(req)
      const result = route(store, body)
      send(res, 200, result ?? { ok: true })
    } catch (error) {
      if (error instanceof HttpError) {
        send(res, error.status, { error: error.code })
        return
      }
      send(res, 500, { error: "internal" })
    }
  }
}
