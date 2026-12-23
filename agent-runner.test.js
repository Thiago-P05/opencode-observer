import test from "node:test"
import a from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAgentRunner, observerPermissions } from "./agent-runner.js"

function response(status, value) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value),
  }
}

function fixture(t, handler, runnerOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "observer-runner-"))
  mkdirSync(join(root, ".local", "state", "opencode"), { recursive: true })
  const serviceFile = join(root, ".local", "state", "opencode", "service.json")
  writeFileSync(serviceFile, JSON.stringify({ url: "http://127.0.0.1:4096", password: "probe-private-password" }))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || "GET", headers: options.headers, body: options.body })
    return handler(String(url), options, calls.length)
  }
  return { runner: createAgentRunner({ home: root, fetchImpl, defaultTimeoutMs: 5_000, ...runnerOptions }), calls, root }
}

test("agent runner creates a real bot-observer session, waits, returns text and archives it", async t => {
  const { runner, calls } = fixture(t, (url, options) => {
    if (url.endsWith("/api/session") && options.method === "POST") return response(200, { data: { id: "ses_test001" } })
    if (url.endsWith("/prompt")) return response(200, { data: {} })
    if (url.endsWith("/wait")) return response(204)
    if (url.includes("/message?")) return response(200, { data: [
      { type: "idle", outcome: "succeeded" },
      { type: "assistant", content: [{ type: "reasoning", text: "hidden" }, { type: "text", text: "<observer-result>{\"ok\":true}</observer-result>" }] },
      { type: "user", text: "prompt" },
    ] })
    if (options.method === "PATCH") return response(204)
    throw Error("unexpected " + url)
  })
  const result = await runner.run({ prompt: "Hola Observer", title: "Prueba", directory: "/tmp/workspace", job: "review" })
  a.equal(result.text, "<observer-result>{\"ok\":true}</observer-result>")
  a.equal(result.sessionId, "ses_test001")
  const create = calls.find(call => call.url.endsWith("/api/session"))
  const body = JSON.parse(create.body)
  a.equal(body.agent, "bot-observer")
  a.equal(body.location.directory, "/tmp/workspace")
  const permissions = body.permissions
  a.ok(permissions.some(rule => rule.action === "edit" && rule.resource === "*" && rule.effect === "deny"))
  a.ok(permissions.some(rule => rule.action === "edit" && rule.resource === "revisiones/*" && rule.effect === "allow"))
  a.ok(permissions.some(rule => rule.action === "shell" && rule.effect === "deny"))
  a.ok(permissions.some(rule => rule.action === "read" && /projects[\\/]bots[\\/]\*$/.test(rule.resource) && rule.effect === "allow"))
  a.equal(permissions.some(rule => rule.action === "edit" && rule.effect === "allow" && rule.resource !== "revisiones/*" && !/revisiones[\\/]\*$/.test(rule.resource)), false)
  a.equal(create.headers.Authorization, "Basic " + Buffer.from("opencode:probe-private-password").toString("base64"))
  a.equal(calls.some(call => call.url.endsWith("/interrupt")), false)
  a.equal(JSON.parse(calls.find(call => call.method === "PATCH").body).archived, true)
})

test("agent runner interrupts on timeout and still archives the session", async t => {
  const { runner, calls } = fixture(t, (url, options) => {
    if (url.endsWith("/api/session")) return response(200, { data: { id: "ses_test002" } })
    if (url.endsWith("/prompt")) return response(200, { data: {} })
    if (url.endsWith("/wait")) return Promise.reject(Object.assign(new Error("timeout"), { name: "TimeoutError" }))
    if (url.endsWith("/interrupt") || options.method === "PATCH") return response(204)
    throw Error("unexpected " + url)
  })
  await a.rejects(runner.run({ prompt: "Hola", directory: "/tmp/workspace" }), error => error.code === "review_timeout")
  a.equal(calls.some(call => call.url.endsWith("/interrupt")), true)
  a.equal(calls.some(call => call.method === "PATCH"), true)
  a.equal(JSON.stringify(calls).includes("probe-private-password"), false)
})

test("agent runner retries wait in bounded slices until idle", async t => {
  let waits = 0
  const { runner, calls } = fixture(t, (url, options) => {
    if (url.endsWith("/api/session")) return response(200, { data: { id: "ses_test004" } })
    if (url.endsWith("/prompt")) return response(200, { data: {} })
    if (url.endsWith("/wait")) {
      waits++
      if (waits === 1) return new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("slice timeout"), { name: "TimeoutError" })), 30))
      return response(204)
    }
    if (url.includes("/message?")) return response(200, { data: [{ type: "idle", outcome: "succeeded" }, { type: "assistant", content: [{ type: "text", text: "ok" }] }] })
    if (options.method === "PATCH") return response(204)
    throw Error("unexpected " + url)
  }, { waitSliceMs: 20, defaultTimeoutMs: 150 })
  const result = await runner.run({ prompt: "Hola", directory: "/tmp/workspace" })
  a.equal(result.text, "ok")
  a.equal(waits, 2)
  a.equal(calls.filter(call => call.url.endsWith("/wait")).length, 2)
})

test("agent runner rejects invalid service hosts, failed waits and empty answers", async t => {
  const root = mkdtempSync(join(tmpdir(), "observer-runner-bad-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".local", "state", "opencode"), { recursive: true })
  const file = join(root, ".local", "state", "opencode", "service.json")
  writeFileSync(file, JSON.stringify({ url: "http://192.168.1.2:4096", password: "x" }))
  const bad = createAgentRunner({ home: root, fetchImpl: () => { throw Error("should not fetch") } })
  await a.rejects(bad.run({ prompt: "Hola", directory: "/tmp/workspace" }), /invalid_service/)

  writeFileSync(file, JSON.stringify({ url: "http://127.0.0.1:4096", password: "x" }))
  const failed = createAgentRunner({ home: root, fetchImpl: async url => {
    if (url.endsWith("/api/session")) return response(200, { data: { id: "ses_test003" } })
    if (url.endsWith("/wait")) return response(500)
    if (url.endsWith("/interrupt")) return response(204)
    if (url.endsWith("/prompt")) return response(200, { data: {} })
    return response(204)
  } })
  await a.rejects(failed.run({ prompt: "Hola", directory: "/tmp/workspace" }), /agent_wait_failed/)
})