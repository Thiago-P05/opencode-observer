import { readFileSync } from "node:fs"
import { join } from "node:path"

// The Observer agent runs through the local OpenCode server. The service
// descriptor belongs to the same Linux user that runs this backend. Never log
// or return its password; it only becomes a Basic header in memory.
function allowedServiceHost(hostname) {
  if (["127.0.0.1", "[::1]", "localhost"].includes(hostname)) return true
  const octets = hostname.split(".")
  if (octets.length !== 4 || !octets.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return false
  return Number(octets[0]) === 100 && Number(octets[1]) >= 64 && Number(octets[1]) <= 127
}

export function observerPermissions(directory, home = process.env.HOME || "") {
  const botsRoot = join(home, "projects", "bots")
  const reports = join(directory, "revisiones")
  return [
    // Deny first; specific allows later win for the workspace and bot files.
    { action: "edit", resource: "*", effect: "deny" },
    { action: "edit", resource: "revisiones/*", effect: "allow" },
    { action: "edit", resource: reports + "/*", effect: "allow" },
    { action: "shell", resource: "*", effect: "deny" },
    { action: "external_directory", resource: "*", effect: "deny" },
    { action: "external_directory", resource: botsRoot + "/*", effect: "allow" },
    { action: "external_directory", resource: directory + "/*", effect: "allow" },
    { action: "read", resource: botsRoot + "/*", effect: "allow" },
    { action: "read", resource: directory + "/*", effect: "allow" },
  ]
}

function timeoutError() {
  const error = new Error("agent_timeout")
  error.code = "review_timeout"
  return error
}

export function createAgentRunner({ home, serviceFile, fetchImpl = fetch, defaultTimeoutMs = 240_000, waitSliceMs = 240_000 } = {}) {
  const waitSlice = Math.max(50, Math.min(240_000, Number(waitSliceMs) || 240_000))
  const descriptor = serviceFile || (home ? join(home, ".local/state/opencode/service.json") : join(process.env.HOME || "", ".local/state/opencode/service.json"))

  function loadService() {
    let service
    try {
      service = JSON.parse(readFileSync(descriptor, "utf8"))
    } catch {
      throw new Error("invalid_service")
    }
    let url
    try {
      url = new URL(service.url)
    } catch {
      throw new Error("invalid_service")
    }
    if (!allowedServiceHost(url.hostname) || url.protocol !== "http:" || !url.port || url.username || url.password ||
        typeof service.password !== "string" || service.password === "") {
      throw new Error("invalid_service")
    }
    return {
      origin: url.origin,
      headers: {
        Authorization: "Basic " + Buffer.from("opencode:" + service.password).toString("base64"),
        "Content-Type": "application/json",
        Accept: "application/json",
      },
    }
  }

  async function run({ prompt, title = "Observer", agent = "bot-observer", directory, timeoutMs = defaultTimeoutMs, job = "job", permissions } = {}) {
    if (typeof prompt !== "string" || prompt.trim() === "" || typeof directory !== "string" || directory === "") {
      throw new Error("bad_agent_request")
    }
    const service = loadService()
    const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : defaultTimeoutMs

    async function request(method, path, body, ms = 20_000) {
      let response
      try {
        response = await fetchImpl(service.origin + path, {
          method,
          headers: service.headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(Math.min(limit, ms)),
        })
      } catch (error) {
        if (error?.name === "TimeoutError" || error?.name === "AbortError") throw timeoutError()
        throw new Error("agent_transport_failed")
      }
      if (!response.ok) {
        const error = new Error("agent_http_" + (Number.isInteger(response.status) ? response.status : 0))
        error.status = response.status
        throw error
      }
      if (response.status === 204) return null
      let text
      try {
        text = await response.text()
      } catch {
        throw new Error("invalid_agent_response")
      }
      if (text.trim() === "") return null
      try {
        return JSON.parse(text)
      } catch {
        throw new Error("invalid_agent_response")
      }
    }

    let sessionId = ""
    try {
      const created = await request("POST", "/api/session", {
        agent,
        title: String(title).replace(/[\u0000-\u001f]/g, " ").slice(0, 160),
        location: { directory },
        // The agent can read the workspace and observed bots, and can only
        // write its own report under revisiones/. Shell and edits elsewhere are
        // denied so proposals still require human approval in the backend.
        permissions: permissions === undefined ? observerPermissions(directory, home) : permissions,
      }, 20_000)
      sessionId = created?.data?.id
      if (typeof sessionId !== "string" || sessionId === "") throw new Error("invalid_session")

      await request("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, { text: prompt }, 20_000)
      const deadline = Date.now() + limit
      while (true) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) throw timeoutError()
        const slice = Math.min(remaining, waitSlice)
        let waited
        try {
          waited = await fetchImpl(service.origin + `/api/experimental/session/${encodeURIComponent(sessionId)}/wait`, {
            method: "POST", headers: service.headers, body: "{}", redirect: "error", signal: AbortSignal.timeout(slice),
          })
        } catch (error) {
          if ((error?.name === "TimeoutError" || error?.name === "AbortError") && slice < remaining && Date.now() < deadline) continue
          if (error?.name === "TimeoutError" || error?.name === "AbortError") throw timeoutError()
          throw error
        }
        if (!waited.ok) throw new Error("agent_wait_failed")
        break
      }

      const messages = await request("GET", `/api/session/${encodeURIComponent(sessionId)}/message?limit=20&order=desc`, undefined, 20_000)
      const list = Array.isArray(messages?.data) ? messages.data : []
      const idle = list.find(message => message?.type === "idle")
      if (idle && idle.outcome && idle.outcome !== "succeeded") throw new Error("agent_" + String(idle.outcome).replace(/[^a-z]/gi, "").slice(0, 20))
      const answers = list.filter(message => message?.type === "assistant" && Array.isArray(message.content))
      let text = ""
      for (const answer of answers) {
        const parts = answer.content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text)
        if (parts.length) { text = parts.join("\n").trim(); break }
      }
      if (text === "") throw new Error("empty_agent_answer")
      return { text, sessionId }
    } catch (error) {
      if (sessionId) {
        try { await request("POST", `/api/session/${encodeURIComponent(sessionId)}/interrupt`, {}, 5_000) } catch {}
      }
      if (error?.name === "TimeoutError" || error?.name === "AbortError") throw timeoutError()
      throw error
    } finally {
      if (sessionId) {
        try { await request("PATCH", `/api/session/${encodeURIComponent(sessionId)}`, { archived: true }, 10_000) } catch {}
      }
    }
  }

  return { run, job: (input) => run(input) }
}

export { allowedServiceHost }