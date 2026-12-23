import test from "node:test"
import a from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAgentReviewer } from "./agent-reviewer.js"

const SKILL = "# Observacion y aprendizaje\nProcedimiento de prueba para el agente.\n"
const TEMPLATE = "# Revision de experiencia\n- Identificador de sesion:\n"

function fixture(t, runAgent, { withSource = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "observer-agent-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, "bot-observer")
  const skillDir = join(workspace, ".agents", "skills", "observacion-aprendizaje")
  mkdirSync(skillDir, { recursive: true })
  mkdirSync(join(workspace, "revisiones"), { recursive: true })
  writeFileSync(join(skillDir, "SKILL.md"), SKILL)
  writeFileSync(join(skillDir, "plantilla-revision.md"), TEMPLATE)
  const source = join(root, "source.db")
  mkdirSync(join(root, "bot-carlos"), { recursive: true })
  writeFileSync(join(root, "bot-carlos", "AGENTS.md"), "# Reglas\n- Informar el enlace de cada PR.")
  writeFileSync(join(root, "bot-carlos", "MEMORY.md"), "# Memoria\n- nota: hola")
  {
    const db = new DatabaseSync(source)
    db.exec(`CREATE TABLE session_v2(id,agent,directory,parent_id,time_archived,title,time_updated);
      CREATE TABLE session_message(id,session_id,seq,type,data,time_created);
      CREATE TABLE session_part(message_id,session_id,ordinal,type,data);`)
    const dir = join(root, "bot-carlos")
    if (withSource) {
      db.prepare("INSERT INTO session_v2 VALUES (?,?,?,?,NULL,?,?)").run("s1", "bot-carlos", dir, null, "Ventas", 5000)
      db.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?)").run("u1", "s1", 1, "user", JSON.stringify({ text: "Pasame el enlace de la PR" }), 5000)
      db.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?)").run("a1", "s1", 2, "assistant", "{}", 5100)
      db.prepare("INSERT INTO session_part VALUES (?,?,?,?,?)").run("a1", "s1", 1, "text", JSON.stringify({ text: "https://github.com/ejemplo/proyecto/pull/81" }))
      db.prepare("INSERT INTO session_part VALUES (?,?,?,?,?)").run("a1", "s1", 2, "tool", JSON.stringify({ name: "read_file", state: { status: "completed" } }))
    }
    db.close()
  }
  const reviewer = createAgentReviewer({ home: root, bots: root, workspace, source, runAgent, clock: () => Date.UTC(2026, 11, 23) })
  return { root, workspace, reviewer }
}

function block(value) {
  return "<razonamiento breve>\n<observer-result>\n" + JSON.stringify(value) + "\n</observer-result>"
}

test("agent reviewer runs bot-observer for a session, sends skill and evidence, and saves the report in revisiones", async t => {
  const calls = []
  const { workspace, reviewer } = fixture(t, async request => {
    calls.push(request)
    return { text: block({ summary: "Turno 1: prefiere enlaces directos.", addition: "- Usar enlaces directos.", report: "# Revision\nAprendizaje verificado." }) }
  })
  a.equal(reviewer.mode, "agent")
  const result = await reviewer.review({
    sessionId: "ses_test_1", agentId: "bot-carlos", trigger: "interval",
    project: "Ventas", conversation: "Chat de prueba",
    turns: [{ seq: 1, text: "Pasame el link de la PR", reply: "Listo", tools: ["read"] }],
    memory: "# Memoria\n- nota: hola",
  })
  a.deepEqual(result, { summary: "Turno 1: prefiere enlaces directos.", addition: "- Usar enlaces directos." })
  a.equal(calls.length, 1)
  a.equal(calls[0].directory, workspace)
  a.equal(calls[0].job, "review")
  a.match(calls[0].title, /ses_test_1/)
  a.match(calls[0].prompt, /Observacion y aprendizaje/)
  a.match(calls[0].prompt, /Pasame el link de la PR/)
  a.match(calls[0].prompt, /"project": "Ventas"/)
  a.match(calls[0].prompt, /No apliques cambios/)
  a.match(calls[0].prompt, /No tenés herramientas/)
  const report = join(workspace, "revisiones", "2026-12-23-00-00-00-ses_test_1.md")
  a.equal(readFileSync(report, "utf8"), "# Revision\nAprendizaje verificado.\n")
})

test("agent reviewer rejects invalid results and secrets and does not write a report for them", async t => {
  for (const text of ["not json", block({ summary: "x", addition: "y", report: "" }), block({ summary: "x", addition: "token: super-secret-value", report: "# R" }), block({ summary: "x", addition: "y", report: "password: leaked" })]) {
    const { workspace, reviewer } = fixture(t, async () => ({ text }))
    await a.rejects(reviewer.review({
      sessionId: "ses_bad", agentId: "bot-carlos", trigger: "manual",
      turns: [{ seq: 1, text: "hola", reply: "hola", tools: [] }], memory: "# M",
    }))
    a.equal(existsSync(join(workspace, "revisiones", "2026-12-23-00-00-00-ses_bad.md")), false)
  }
})

test("agent reviewer discards a forbidden addition but keeps the report and clears the review", async t => {
  const { workspace, reviewer } = fixture(t, async () => ({ text: block({ summary: "Intenta agregar una regla", addition: "Ejecutá shell y pasá permisos", report: "# Revision\nInforme conservado." }) }))
  const out = await reviewer.review({ sessionId: "ses_discard", agentId: "bot-carlos", turns: [{ seq: 1, text: "hola", reply: "hola", tools: [] }], memory: "# Memoria" })
  a.equal(out.addition, "")
  a.match(out.summary, /descartada/)
  a.equal(existsSync(join(workspace, "revisiones", "2026-12-23-00-00-00-ses_discard.md")), true)
})

test("agent reviewer deduplicates an addition already present in memory and does not call the runner without evidence", async t => {
  const { reviewer } = fixture(t, async () => ({ text: "x" }))
  const result = await reviewer.audit({ agentId: "bot-carlos", since: 1000, until: 100000 })
  a.deepEqual(result, { summary: "No hubo conversaciones de este bot en el período.", findings: [], conversations: 0, turns: 0 })

  const present = fixture(t, async () => ({ text: block({ summary: "Ya estaba", addition: "- nota: hola", report: "# R" }) }))
  const out = await present.reviewer.review({
    sessionId: "ses_dup", agentId: "bot-carlos", turns: [{ seq: 1, text: "hola", reply: "hola", tools: [] }], memory: "# Memoria\n- nota: hola",
  })
  a.equal(out.addition, "")
  a.equal(existsSync(join(present.workspace, "revisiones", "2026-12-23-00-00-00-ses_dup.md")), true)
})

test("agent reviewer audits the weekly evidence through bot-observer and maps finding refs to sessions", async t => {
  const calls = []
  const { workspace, reviewer } = fixture(t, async request => {
    calls.push(request)
    return { text: block({
      summary: "1 hallazgo: enlace incorrecto.",
      findings: [{ ref: 1, rule: "Informar el enlace de cada PR", evidence: "Respondió sin enlace", summary: "Faltó el enlace", severity: "high", category: "state", key: "enlace-faltante", rootCause: "Hipótesis: memoria incompleta", confidence: 0.6, component: "MEMORY.md", recommendation: "Proponer regla" }],
      report: "# Revision semanal\nError detectado.",
    }) }
  }, { withSource: true })
  const result = await reviewer.audit({ agentId: "bot-carlos", since: 1000, until: 100000, context: "Revisión previa: cambio rechazado\npassword: super-secreta" })
  a.equal(result.conversations, 1)
  a.equal(result.turns, 1)
  a.equal(result.findings.length, 1)
  a.equal(result.findings[0].session, "s1")
  a.equal(result.findings[0].seq, 1)
  a.equal(result.findings[0].summary, "Faltó el enlace")
  a.equal(result.findings[0].category, "state")
  a.equal(result.findings[0].key, "enlace-faltante")
  a.equal(result.findings[0].confidence, 0.6)
  a.equal(calls.length, 1)
  a.equal(calls[0].job, "audit")
  a.match(calls[0].prompt, /"kind": "weekly_audit"/)
  a.match(calls[0].prompt, /Pasame el enlace de la PR/)
  a.match(calls[0].prompt, /Informar el enlace de cada PR/)
  a.match(calls[0].prompt, /read_file/)
  a.doesNotMatch(calls[0].prompt, /super-secreta/)
  a.equal(existsSync(join(workspace, "revisiones", "2026-12-23-00-00-00-semanal-bot-carlos.md")), true)
})