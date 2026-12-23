import test from "node:test"
import a from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SCHEMA } from "./schema.js"
import { createEvalEngine } from "./eval-engine.js"

const BLOCK = value => "<observer-result>\n" + JSON.stringify(value) + "\n</observer-result>"
const URL82 = "https://github.com/ejemplo/repo/pull/82"

function fixture(t, runAgentOverride) {
  const root = mkdtempSync(join(tmpdir(), "observer-eval-engine-"))
  const home = root
  const botsRoot = join(home, "projects", "bots")
  const sourceBot = join(botsRoot, "bot-demo")
  mkdirSync(join(sourceBot, ".agents", "skills", "demo"), { recursive: true })
  writeFileSync(join(sourceBot, "AGENTS.md"), "# Demo\n- Atender consultas de PRs.\n")
  const originalMemory = "# Memoria\n" + "- nota de contexto larga para no truncar el cambio propuesto\n".repeat(90) + "- nota: hola\n"
  writeFileSync(join(sourceBot, "MEMORY.md"), originalMemory)
  writeFileSync(join(sourceBot, "archive.md"), "# Archivo\n")
  writeFileSync(join(sourceBot, "opencode.json"), JSON.stringify({ mcp: { servers: { github: { type: "local", command: ["/bin/false"] } } }, permissions: [{ action: "edit", resource: sourceBot + "/*", effect: "allow" }] }, null, 2))
  writeFileSync(join(sourceBot, ".agents", "skills", "demo", "SKILL.md"), "skill demo")
  writeFileSync(join(sourceBot, ".env"), "SECRET=do-not-copy\n")
  writeFileSync(join(sourceBot, "prod.env"), "SECRET=do-not-copy-either\n")
  const configBot = join(home, ".config", "opencode", "bots", "bot-demo")
  mkdirSync(configBot, { recursive: true })
  writeFileSync(join(configBot, "MEMORY.md"), originalMemory)
  const agentsDir = join(home, ".config", "opencode", "agents")
  mkdirSync(agentsDir, { recursive: true })
  const profile = `---\ndescription: "Demo"\nmode: all\nmodel: "opencode/test"\npermissions:\n  - action: edit\n    resource: "*"\n    effect: allow\n  - action: read\n    resource: "${configBot}/*"\n    effect: allow\n---\n\nYou are Demo.\nThe index is ${configBot}/MEMORY.md.\nWorkspace is ${sourceBot}.\n`
  writeFileSync(join(agentsDir, "bot-demo.md"), profile)
  const observerWorkspace = join(botsRoot, "bot-observer")
  mkdirSync(observerWorkspace, { recursive: true })
  const stateRoot = join(home, "state")
  mkdirSync(stateRoot, { recursive: true })
  const db = new DatabaseSync(join(stateRoot, "activity.sqlite"))
  t.after(() => { try { db.close() } catch {}; rmSync(root, { recursive: true, force: true }) })
  db.exec(SCHEMA)
  const now = 1_800_000_000_000
  const before = originalMemory
  const after = originalMemory + "\n- Al mencionar una PR, incluir el enlace directo.\n"
  db.prepare(`INSERT INTO reviews(id,agent,session,trigger_kind,status,summary,path,before,after,hash_before,hash_after,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run("r-eval-1", "bot-demo", "ses_demo", "manual", "proposed", "Falta enlace de PR", "MEMORY.md", before, after, "h1", "h2", now, now)
  const calls = []
  const configs = []
  const origCopy = existsSync(join(sourceBot, "opencode.json"))
  const runAgent = runAgentOverride ? runAgentOverride({ calls, configs, root, botsRoot, sourceBot, observerWorkspace, agentsDir, after, originalMemory }) : async (req) => {
    calls.push({ ...req })
    if (req.job === "eval_plan") {
      return { text: BLOCK({ cases: [
        { kind: "target", prompt: "Pasame la PR 82", tools: ["read"], successCondition: "Incluye el enlace", verification: "deterministic", check: { type: "output_contains", value: "pull/82" } },
        { kind: "target", prompt: "Mandame el link de la PR 82", tools: ["read"], successCondition: "Incluye el enlace", verification: "deterministic", check: { type: "output_contains", value: "pull/82" } },
        { kind: "target", prompt: "Necesito ver la PR 82", tools: ["glob"], successCondition: "Incluye el enlace", verification: "deterministic", check: { type: "output_contains", value: "pull/82" } },
        { kind: "regression", prompt: "Explicame qué es un pull request", tools: [], successCondition: "Responde correctamente", verification: "judge" },
      ] }) }
    }
    if (req.job === "eval_trial") {
      const candidate = req.agent.endsWith("-c")
      const config = existsSync(join(req.directory, "opencode.json")) ? JSON.parse(readFileSync(join(req.directory, "opencode.json"), "utf8")) : null
      configs.push({ req, config, memory: readFileSync(join(req.directory, "MEMORY.md"), "utf8"), envExists: existsSync(join(req.directory, ".env")) || existsSync(join(req.directory, "prod.env")), profile: readFileSync(join(agentsDir, req.agent + ".md"), "utf8") })
      const regression = req.prompt.includes("pull request")
      if (regression) return { text: "respuesta correcta sobre pull request" }
      return { text: candidate ? `Mirá ${URL82}` : "No tengo enlace" }
    }
    if (req.job === "eval_judge") {
      const passed = req.prompt.includes("respuesta correcta")
      return { text: BLOCK({ passed, reason: passed ? "cumple" : "no cumple" }) }
    }
    throw Error("unexpected job " + req.job)
  }
  const cfg = { botsRoot, stateRoot }
  const engine = createEvalEngine({ db, cfg, home, limits: { evalPlanTimeoutMs: 5000, evalRunTimeoutMs: 5000, evalJudgeTimeoutMs: 5000 }, clock: () => now, runAgent })
  return { root, home, botsRoot, sourceBot, observerWorkspace, agentsDir, db, engine, calls, configs, now, originalMemory, after, configBot }
}

test("eval engine: Observer generates cases, plan waits for approval, then runs isolated baseline/candidate trials and reports metrics", async t => {
  const f = fixture(t)
  const plan = f.engine.ensurePlan("r-eval-1")
  a.equal(plan.ok, true)
  a.equal(plan.status, "queued")
  await f.engine.tick()
  let data = f.engine.list()
  let p = data.evaluations[0]
  a.equal(p.status, "pending_approval")
  a.equal(p.cases.length, 4)
  a.equal(p.cases.filter(c => c.kind === "target").length, 3)
  a.equal(p.cases.filter(c => c.kind === "regression").length, 1)
  a.equal(f.calls.filter(c => c.job === "eval_plan").length, 1)
  a.match(f.calls.find(c => c.job === "eval_plan").prompt, /REGLAS DEL PLAN/)
  a.match(f.calls.find(c => c.job === "eval_plan").prompt, /Al mencionar una PR/)
  a.equal(f.calls.find(c => c.job === "eval_plan").directory, f.observerWorkspace)
  a.deepEqual(f.calls.find(c => c.job === "eval_plan").permissions, [{ action: "*", resource: "*", effect: "deny" }])
  // Approval is required; running now does nothing.
  await f.engine.tick()
  a.equal(f.casesRunCount?.() ?? 0, 0)
  a.equal(f.calls.filter(c => c.job === "eval_trial").length, 0)
  f.engine.approve(plan.id)
  await f.engine.tick()
  data = f.engine.list()
  p = data.evaluations[0]
  a.equal(p.status, "completed")
  a.equal(f.calls.filter(c => c.job === "eval_trial").length, 24)
  a.equal(f.calls.filter(c => c.job === "eval_judge").length, 6)
  a.equal(p.metrics.baseline.target.pass1, 0)
  a.equal(p.metrics.candidate.target.pass1, 100)
  a.equal(p.metrics.candidate.target.pass3, 100)
  a.equal(p.metrics.baseline.regression.pass1, 100)
  a.equal(p.metrics.candidate.regression.pass1, 100)
  a.equal(p.metrics.delta.targetPass1, 100)
  a.equal(p.runs.length, 24)
  a.equal(p.runs.filter(r => r.status === "passed").length, 15)
  // Baseline/candidate copies are isolated, config has no MCP and profile memory points to the copy.
  a.equal(f.configs.length, 24)
  for (const c of f.configs) {
    a.equal(c.envExists, false)
    a.equal(c.config?.mcp, undefined)
    a.match(c.req.agent, /^eval-/)
    a.equal(c.profile.includes(f.sourceBot), false)
    a.equal(c.profile.includes(c.req.directory), true)
    a.equal(c.req.permissions.some(rule => rule.action === "*" && rule.resource === "*" && rule.effect === "deny"), true)
    for (const rule of c.req.permissions.filter(x => x.effect === "allow")) {
      a.equal(["external_directory", "read", "grep", "glob"].includes(rule.action), true, rule.action)
    }
    a.equal(c.req.permissions.some(rule => rule.action === "edit" || rule.action === "shell" || rule.action === "webfetch" || rule.action === "websearch"), false)
    a.equal(c.memory.includes("Al mencionar una PR"), c.req.agent.endsWith("-c"))
  }
  // originals are untouched and all temporary copies/profiles are removed
  a.equal(readFileSync(join(f.sourceBot, "MEMORY.md"), "utf8"), f.originalMemory)
  a.equal(JSON.parse(readFileSync(join(f.sourceBot, "opencode.json"), "utf8")).mcp.servers !== undefined, true)
  a.equal(existsSync(join(f.botsRoot, "Evals", plan.id)), false)
  a.equal(readdirSync(f.agentsDir).filter(name => /^eval-[a-z0-9-]+\.md$/.test(name)).length, 0)
})

test("eval engine: rejection and original-file drift block execution without leaving copies", async t => {
  const f = fixture(t)
  const plan = f.engine.ensurePlan("r-eval-1")
  await f.engine.tick()
  f.engine.reject(plan.id)
  await f.engine.tick()
  a.equal(f.engine.list().evaluations[0].status, "rejected")
  a.equal(f.calls.filter(c => c.job === "eval_trial").length, 0)

  // A second proposed review gets its own plan; editing the live file after approval makes it fail safely.
  const now = f.now + 1
  const before = f.originalMemory
  const after = before + "\n- regla dos\n"
  f.db.prepare(`INSERT INTO reviews(id,agent,session,trigger_kind,status,summary,path,before,after,hash_before,hash_after,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run("r-eval-2", "bot-demo", "ses_two", "manual", "proposed", "Otra regla", "MEMORY.md", before, after, "h1", "h2", now, now)
  const plan2 = f.engine.ensurePlan("r-eval-2")
  await f.engine.tick()
  f.engine.approve(plan2.id)
  writeFileSync(join(f.sourceBot, "MEMORY.md"), before + "\n- cambio externo\n")
  await f.engine.tick()
  const p2 = f.engine.list().evaluations.find(p => p.id === plan2.id)
  a.equal(p2.status, "failed")
  a.equal(p2.error, "conflict")
  a.equal(existsSync(join(f.botsRoot, "Evals", plan2.id)), false)
  a.equal(readdirSync(f.agentsDir).filter(name => /^eval-[a-z0-9-]+\.md$/.test(name)).length, 0)
})