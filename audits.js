import * as catalog from "./catalog.js"
import { newId } from "./ids.js"
import { initLearning, learningContext, normalizeClassification, recordLearning } from "./learning.js"
import { clip, looksSecret } from "./sanitize.js"

const WEEK = 7 * 24 * 60 * 60 * 1000
const SEVERITIES = new Set(["high", "medium", "low"])

function clean(value, max) {
  if (typeof value !== "string") return ""
  return clip(value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ").trim(), max)
}

function withTimeout(work, ms) {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error("timeout")
      error.code = "review_timeout"
      reject(error)
    }, ms)
    timer.unref?.()
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

export function nextWeeklyAt(now, day = 0, hour = 4) {
  const date = new Date(now)
  date.setDate(date.getDate() - ((date.getDay() - day + 7) % 7))
  date.setHours(hour, 0, 0, 0)
  if (+date <= now) date.setDate(date.getDate() + 7)
  return +date
}

export function insertAudit(db, { id, agent, periodStart, periodEnd, now }) {
  db.prepare(`INSERT INTO audits(id,agent,period_start,period_end,status,summary,conversations,turns,error,created_at,updated_at)
    VALUES (?,?,?,?,'queued','',0,0,NULL,?,?)`).run(id, agent, periodStart, periodEnd, now, now)
}

export function activeAuditForAgent(db, agent) {
  return Boolean(db.prepare("SELECT 1 AS found FROM audits WHERE agent=? AND status IN ('queued','running') LIMIT 1").get(agent))
}

export function claimAudit(db, now) {
  const row = db.prepare("SELECT * FROM audits WHERE status='queued' ORDER BY created_at, id LIMIT 1").get()
  if (!row) return null
  db.prepare("UPDATE audits SET status='running', updated_at=? WHERE id=? AND status='queued'").run(now, row.id)
  return row
}

export function recoverAudits(db, now) {
  db.prepare("UPDATE audits SET status='queued', updated_at=? WHERE status='running'").run(now)
}

export function updateAudit(db, id, fields) {
  const allowed = ["status", "summary", "conversations", "turns", "error", "updated_at"]
  const keys = Object.keys(fields).filter(key => allowed.includes(key))
  if (!keys.length) return
  db.prepare("UPDATE audits SET " + keys.map(key => key + "=?").join(",") + " WHERE id=?").run(...keys.map(key => fields[key]), id)
}

export function replaceFindings(db, auditId, agent, findings, now) {
  db.prepare("DELETE FROM findings WHERE audit=?").run(auditId)
  const insert = db.prepare("INSERT INTO findings(id,audit,agent,session,seq,severity,rule,evidence,summary,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
  for (const finding of findings) {
    insert.run(newId("f", now), auditId, agent, finding.session, finding.seq, finding.severity, finding.rule, finding.evidence, finding.summary, now)
  }
}

export function auditById(db, id) {
  return db.prepare("SELECT * FROM audits WHERE id=?").get(id)
}

export function auditsList(db, limit) {
  return db.prepare("SELECT * FROM audits ORDER BY created_at DESC, id DESC LIMIT ?").all(limit).map(row => ({
    ...row,
    findings: db.prepare("SELECT * FROM findings WHERE audit=? ORDER BY rowid").all(row.id)
  }))
}

export function queueWeekly({ db, agents, now, limits, periodMs = WEEK }) {
  if (!Array.isArray(agents)) return 0
  let queued = 0
  for (const agent of agents) {
    const id = typeof agent === "string" ? agent : agent?.id
    if (typeof id !== "string" || !id) continue
    if (activeAuditForAgent(db, id)) continue
    if (db.prepare("SELECT count(*) AS n FROM audits WHERE status IN ('queued','running')").get().n >= (limits.maxQueue ?? 50)) break
    insertAudit(db, { id: newId("a", now), agent: id, periodStart: now - periodMs, periodEnd: now, now })
    queued++
  }
  return queued
}

// Runs one queued weekly audit. It never edits agent files: the result is a
// finding report that a human can read and act on.
export async function auditOnce({ db, reviewer, findBot, limits, clock }) {
  if (!reviewer || reviewer.enabled !== true || !["model", "agent"].includes(reviewer.mode) || typeof reviewer.audit !== "function") {
    return { status: "disabled" }
  }
  const claimed = claimAudit(db, clock())
  if (!claimed) return { status: "idle" }
  const now = clock()
  const finish = (status, fields = {}) => {
    updateAudit(db, claimed.id, { status, updated_at: now, ...fields })
    if (status === "failed") catalog.metaSet(db, "lastWeeklyError", fields.error || "audit_failed")
    else {
      catalog.metaSet(db, "lastWeeklyAt", now)
      catalog.metaSet(db, "lastWeeklyError", "")
    }
    return { status, id: claimed.id }
  }
  const fail = code => finish("failed", { error: code, summary: "" })
  if (!findBot(claimed.agent)) return fail("agent_unavailable")
  let context = ""
  try {
    context = learningContext(db, claimed.agent, { maxChars: limits.maxAuditContext ?? 600 })
  } catch {
    context = ""
  }
  let result
  try {
    result = await withTimeout(Promise.resolve(reviewer.audit({
      agentId: claimed.agent, since: claimed.period_start, until: claimed.period_end, context
    })), limits.auditTimeoutMs ?? limits.reviewTimeoutMs)
  } catch (error) {
    return fail(error?.code === "review_timeout" ? "audit_timeout" : "audit_failed")
  }
  if (!result || typeof result !== "object" || typeof result.summary !== "string" || !Array.isArray(result.findings)) {
    return fail("invalid_result")
  }
  const summary = clean(result.summary, limits.maxSummary ?? 2000)
  const findings = []
  for (const raw of result.findings.slice(0, 12)) {
    if (!raw || typeof raw !== "object") continue
    const rule = clean(raw.rule, 400)
    const evidence = clean(raw.evidence, 900)
    const text = clean(raw.summary, 500)
    if (!text) continue
    if (looksSecret([rule, evidence, text].join("\n"))) continue
    const classification = normalizeClassification(raw, { rule, summary: text })
    if (looksSecret([classification.rootCause, classification.component, classification.recommendation, classification.key].join("\n"))) continue
    findings.push({
      session: clean(raw.session, 160),
      seq: Number.isSafeInteger(raw.seq) ? raw.seq : null,
      severity: SEVERITIES.has(raw.severity) ? raw.severity : "medium",
      rule, evidence, summary: text,
      ...classification
    })
  }
  const conversations = Math.max(0, Number.isSafeInteger(result.conversations) ? result.conversations : (result.conversations | 0))
  const turns = Math.max(0, Number.isSafeInteger(result.turns) ? result.turns : (result.turns | 0))
  try {
    initLearning(db)
    db.exec("BEGIN IMMEDIATE")
    replaceFindings(db, claimed.id, claimed.agent, findings, now)
    recordLearning(db, { auditId: claimed.id, agent: claimed.agent, findings, now })
    updateAudit(db, claimed.id, {
      status: findings.length ? "flagged" : "clear", summary,
      conversations: Number.isFinite(conversations) ? conversations : 0,
      turns: Number.isFinite(turns) ? turns : 0,
      error: null, updated_at: now
    })
    db.exec("COMMIT")
  } catch {
    try { db.exec("ROLLBACK") } catch {}
    return fail("storage_failed")
  }
  catalog.metaSet(db, "lastWeeklyAt", now)
  catalog.metaSet(db, "lastWeeklyError", "")
  return { status: findings.length ? "flagged" : "clear", id: claimed.id, findings: findings.length }
}
