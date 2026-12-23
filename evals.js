import { newId } from "./ids.js"
import { HttpError } from "./errors.js"
import { looksSecret, clip } from "./sanitize.js"

export const EVAL_STATUSES = ["queued", "generating", "pending_approval", "approved", "running", "completed", "failed", "rejected", "cancelled"]
export const TRIALS = 3
const ALLOWED_TOOLS = new Set(["read", "grep", "glob", "list"])
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

export function initEvals(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS eval_plans (
      id TEXT PRIMARY KEY,
      review_id TEXT NOT NULL UNIQUE,
      agent TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      approved_at INTEGER NOT NULL DEFAULT 0,
      completed_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS eval_plans_status ON eval_plans(status, created_at);
    CREATE TABLE IF NOT EXISTS eval_cases (
      id TEXT PRIMARY KEY,
      plan_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      kind TEXT NOT NULL,
      prompt TEXT NOT NULL,
      tools TEXT NOT NULL,
      success_condition TEXT NOT NULL,
      verification TEXT NOT NULL,
      check_json TEXT NOT NULL DEFAULT '{}',
      rubric TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS eval_cases_plan ON eval_cases(plan_id, position);
    CREATE TABLE IF NOT EXISTS eval_runs (
      id TEXT PRIMARY KEY,
      plan_id TEXT NOT NULL,
      case_id TEXT NOT NULL,
      version TEXT NOT NULL,
      trial INTEGER NOT NULL,
      status TEXT NOT NULL,
      passed INTEGER,
      reason TEXT NOT NULL DEFAULT '',
      output TEXT NOT NULL DEFAULT '',
      duration_ms INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      finished_at INTEGER NOT NULL DEFAULT 0,
      UNIQUE(plan_id, case_id, version, trial)
    );
    CREATE INDEX IF NOT EXISTS eval_runs_plan ON eval_runs(plan_id, version, case_id, trial);
  `)
}

function badRequest(detail) {
  const error = new HttpError(400, "bad_request")
  error.detail = detail
  return error
}

function textField(value, max, field) {
  if (typeof value !== "string") throw badRequest(field)
  const text = value.replace(/\r\n?/g, "\n").trim()
  if (!text || text.length > max || CONTROL.test(text) || looksSecret(text)) throw badRequest(field)
  return text
}

export function normalizeCases(raw) {
  const input = Array.isArray(raw) ? raw : raw && Array.isArray(raw.cases) ? raw.cases : null
  if (!input || input.length < 4 || input.length > 5) throw badRequest("cases")
  const cases = []
  let targets = 0, regressions = 0
  for (const item of input) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw badRequest("case")
    const kind = item.kind === "target" ? "target" : item.kind === "regression" ? "regression" : null
    if (!kind) throw badRequest("kind")
    if (kind === "target") targets++
    else regressions++
    const prompt = textField(item.prompt, 2000, "prompt")
    const successCondition = textField(item.successCondition, 500, "successCondition")
    if (!Array.isArray(item.tools) || item.tools.length > 8) throw badRequest("tools")
    const tools = []
    for (const rawTool of item.tools) {
      if (typeof rawTool !== "string") throw badRequest("tools")
      const tool = rawTool.trim().toLowerCase()
      if (!ALLOWED_TOOLS.has(tool)) throw badRequest("tools")
      if (!tools.includes(tool)) tools.push(tool)
    }
    const verification = item.verification === "deterministic" ? "deterministic" : item.verification === "judge" ? "judge" : null
    if (!verification) throw badRequest("verification")
    let check = {}
    if (verification === "deterministic") {
      if (!item.check || typeof item.check !== "object" || Array.isArray(item.check)) throw badRequest("check")
      const type = item.check.type
      if (!["output_contains", "output_not_contains", "output_matches_regex"].includes(type)) throw badRequest("check.type")
      if (type === "output_matches_regex") {
        const pattern = textField(item.check.pattern, 200, "check.pattern")
        try { new RegExp(pattern, "i") } catch { throw badRequest("check.pattern") }
        check = { type, pattern }
      } else {
        const value = textField(item.check.value, 300, "check.value")
        check = { type, value }
      }
    }
    cases.push({
      id: newId("c", Date.now()),
      kind, prompt, tools, successCondition, verification,
      check, rubric: verification === "judge" ? successCondition : "",
    })
  }
  if (targets !== 3 || regressions < 1 || regressions > 2) throw badRequest("case counts: 3 target and 1-2 regression")
  return cases
}

export function deterministicVerdict(check, output) {
  const text = typeof output === "string" ? output : ""
  if (!check || typeof check !== "object") return { passed: false, reason: "invalid_check" }
  if (check.type === "output_contains") {
    const passed = text.includes(check.value)
    return { passed, reason: passed ? "output_contains" : "missing_output_contains" }
  }
  if (check.type === "output_not_contains") {
    const passed = !text.includes(check.value)
    return { passed, reason: passed ? "output_not_contains" : "forbidden_output_present" }
  }
  if (check.type === "output_matches_regex") {
    let passed = false
    try { passed = new RegExp(check.pattern, "i").test(text) } catch {}
    return { passed, reason: passed ? "output_matches_regex" : "output_did_not_match_regex" }
  }
  return { passed: false, reason: "invalid_check" }
}

// Percentages in [0, 100], one decimal. Pass^1 is successful trials / all trials;
// Pass^3 is cases whose three independent trials all succeeded.
export function aggregateMetrics(cases, runs) {
  function versionMetrics(version, kind) {
    const list = cases.filter(c => c.kind === kind)
    let trials = 0, passedTrials = 0, passedCases = 0
    for (const item of list) {
      const relevant = runs.filter(r => r.case_id === item.id && r.version === version)
      const complete = relevant.length >= TRIALS
      let all = complete
      for (const run of relevant) {
        trials++
        if (run.passed === 1) passedTrials++
        else all = false
      }
      if (complete && all && relevant.every(r => r.passed === 1)) passedCases++
    }
    const pct = (n, d) => d ? Math.round((n / d) * 1000) / 10 : null
    return { cases: list.length, trials, passedTrials, passedCases, pass1: pct(passedTrials, trials), pass3: pct(passedCases, list.length) }
  }
  const out = {}
  for (const version of ["baseline", "candidate"]) {
    out[version] = { target: versionMetrics(version, "target"), regression: versionMetrics(version, "regression") }
  }
  const delta = (a, b) => a === null || b === null ? null : Math.round((b - a) * 10) / 10
  out.delta = {
    targetPass1: delta(out.baseline.target.pass1, out.candidate.target.pass1),
    targetPass3: delta(out.baseline.target.pass3, out.candidate.target.pass3),
    regressionPass1: delta(out.baseline.regression.pass1, out.candidate.regression.pass1),
    regressionPass3: delta(out.baseline.regression.pass3, out.candidate.regression.pass3),
  }
  return out
}

export function planById(db, id) {
  return db.prepare("SELECT * FROM eval_plans WHERE id=?").get(id)
}

export function planForReview(db, reviewId) {
  return db.prepare("SELECT * FROM eval_plans WHERE review_id=?").get(reviewId)
}

export function casesForPlan(db, planId) {
  return db.prepare("SELECT * FROM eval_cases WHERE plan_id=? ORDER BY position ASC, id ASC").all(planId).map(row => ({
    id: row.id, kind: row.kind, prompt: row.prompt, tools: JSON.parse(row.tools), success_condition: row.success_condition,
    verification: row.verification, check: JSON.parse(row.check_json || "{}"), rubric: row.rubric,
  }))
}

export function runsForPlan(db, planId) {
  return db.prepare("SELECT * FROM eval_runs WHERE plan_id=? ORDER BY version ASC, case_id ASC, trial ASC").all(planId)
}

export function listPlans(db, limit = 20) {
  return db.prepare(`SELECT p.*, r.summary AS review_summary, r.path AS review_path, r.status AS review_status
    FROM eval_plans p LEFT JOIN reviews r ON r.id=p.review_id
    ORDER BY p.created_at DESC, p.id DESC LIMIT ?`).all(limit)
}

export function evaluationsPayload(db) {
  const plans = listPlans(db, 20).map(plan => {
    const cases = casesForPlan(db, plan.id)
    const runs = runsForPlan(db, plan.id)
    return {
      id: plan.id, reviewId: plan.review_id, agentId: plan.agent,
      reviewStatus: plan.review_status || "", reviewSummary: plan.review_summary || "", path: plan.review_path || "",
      status: plan.status, error: plan.error || "", createdAt: plan.created_at, updatedAt: plan.updated_at,
      approvedAt: plan.approved_at || 0, completedAt: plan.completed_at || 0,
      cases: cases.map(c => ({ id: c.id, kind: c.kind, prompt: c.prompt, tools: c.tools, successCondition: c.success_condition, verification: c.verification, check: c.check, rubric: c.rubric })),
      runs: runs.map(r => ({ id: r.id, caseId: r.case_id, version: r.version, trial: r.trial, status: r.status, passed: r.passed, reason: r.reason, output: r.output, durationMs: r.duration_ms, error: r.error, finishedAt: r.finished_at })),
      metrics: aggregateMetrics(cases.map(c => ({ id: c.id, kind: c.kind })), runs.map(r => ({ case_id: r.case_id, version: r.version, passed: r.passed }))),
    }
  })
  return { evaluations: plans }
}

export function ensurePlanRow(db, reviewId, agent, now) {
  const existing = planForReview(db, reviewId)
  if (existing) return existing
  const id = newId("e", now)
  db.prepare(`INSERT INTO eval_plans(id,review_id,agent,status,created_at,updated_at) VALUES(?,?,?,'queued',?,?)`)
    .run(id, reviewId, agent, now, now)
  return planById(db, id)
}

export function retryPlanRow(db, reviewId, agent, now) {
  const existing = planForReview(db, reviewId)
  if (!existing) return ensurePlanRow(db, reviewId, agent, now)
  if (["failed", "rejected", "cancelled"].includes(existing.status)) {
    db.prepare("DELETE FROM eval_runs WHERE plan_id=?").run(existing.id)
    db.prepare("DELETE FROM eval_cases WHERE plan_id=?").run(existing.id)
    db.prepare(`UPDATE eval_plans SET status='queued', error='', approved_at=0, completed_at=0, updated_at=? WHERE id=?`).run(now, existing.id)
  }
  return planById(db, existing.id)
}

export function claimPlanForGeneration(db, now) {
  db.exec("BEGIN IMMEDIATE")
  let row
  try {
    row = db.prepare("SELECT * FROM eval_plans WHERE status='queued' ORDER BY created_at ASC, id ASC LIMIT 1").get()
    if (row) db.prepare("UPDATE eval_plans SET status='generating', error='', updated_at=? WHERE id=?").run(now, row.id)
    db.exec("COMMIT")
  } catch (error) { try { db.exec("ROLLBACK") } catch {}; throw error }
  return row ? planById(db, row.id) : null
}

export function claimPlanForRun(db, now) {
  db.exec("BEGIN IMMEDIATE")
  let row
  try {
    row = db.prepare(`SELECT p.* FROM eval_plans p JOIN reviews r ON r.id=p.review_id
      WHERE p.status='approved' AND r.status='proposed' ORDER BY p.created_at ASC, p.id ASC LIMIT 1`).get()
    if (row) {
      db.prepare("UPDATE eval_plans SET status='running', error='', updated_at=? WHERE id=?").run(now, row.id)
      db.prepare("DELETE FROM eval_runs WHERE plan_id=?").run(row.id)
    }
    db.exec("COMMIT")
  } catch (error) { try { db.exec("ROLLBACK") } catch {}; throw error }
  return row ? planById(db, row.id) : null
}

export function saveCases(db, planId, cases, now) {
  db.exec("BEGIN IMMEDIATE")
  try {
    db.prepare("DELETE FROM eval_cases WHERE plan_id=?").run(planId)
    const insert = db.prepare(`INSERT INTO eval_cases(id,plan_id,position,kind,prompt,tools,success_condition,verification,check_json,rubric,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    cases.forEach((c, index) => insert.run(c.id, planId, index, c.kind, c.prompt, JSON.stringify(c.tools), c.successCondition, c.verification, JSON.stringify(c.check || {}), c.rubric || "", now))
    db.prepare("UPDATE eval_plans SET status='pending_approval', error='', updated_at=? WHERE id=?").run(now, planId)
    db.exec("COMMIT")
  } catch (error) { try { db.exec("ROLLBACK") } catch {}; throw error }
}

export function approvePlan(db, id, now) {
  const plan = planById(db, id)
  if (!plan) throw new HttpError(404, "not_found")
  const review = db.prepare("SELECT status FROM reviews WHERE id=?").get(plan.review_id)
  if (!review || review.status !== "proposed") throw new HttpError(409, "not_proposed")
  if (plan.status !== "pending_approval") throw new HttpError(409, "conflict")
  db.prepare("UPDATE eval_plans SET status='approved', approved_at=?, updated_at=? WHERE id=?").run(now, now, id)
  return { ok: true }
}

export function rejectPlan(db, id, now) {
  const plan = planById(db, id)
  if (!plan) throw new HttpError(404, "not_found")
  if (!["pending_approval", "queued", "failed"].includes(plan.status)) throw new HttpError(409, "conflict")
  db.prepare("UPDATE eval_plans SET status='rejected', updated_at=? WHERE id=?").run(now, id)
  return { ok: true }
}

export function failPlan(db, id, code, now) {
  db.prepare("UPDATE eval_plans SET status='failed', error=?, updated_at=? WHERE id=?").run(String(code || "eval_failed").slice(0, 80), now, id)
}

export function completePlan(db, id, now) {
  db.prepare("UPDATE eval_plans SET status='completed', error='', completed_at=?, updated_at=? WHERE id=?").run(now, now, id)
}

export function recoverPlans(db, now) {
  db.prepare("UPDATE eval_plans SET status='queued', error='', updated_at=? WHERE status='generating'").run(now)
  const running = db.prepare("SELECT id FROM eval_plans WHERE status='running'").all()
  for (const row of running) {
    db.prepare("DELETE FROM eval_runs WHERE plan_id=?").run(row.id)
    db.prepare("UPDATE eval_plans SET status='approved', error='', updated_at=? WHERE id=?").run(now, row.id)
  }
  db.prepare("UPDATE eval_plans SET status='cancelled', error='not_proposed', updated_at=? WHERE status IN ('pending_approval','approved') AND review_id IN (SELECT id FROM reviews WHERE status!='proposed')").run(now)
}

export function startRun(db, { planId, caseId, version, trial, now, id }) {
  const runId = id || newId("er", now)
  db.prepare(`INSERT OR REPLACE INTO eval_runs(id,plan_id,case_id,version,trial,status,passed,reason,output,duration_ms,error,created_at,finished_at)
    VALUES(?,?,?,?,?,'running',NULL,'','',0,'',?,0)`).run(runId, planId, caseId, version, trial, now)
  return runId
}

export function finishRun(db, id, { passed, reason, output, durationMs, error, now }) {
  const safeReason = typeof reason === "string" ? clip(reason.replace(CONTROL, " "), 500) : ""
  const safeOutput = typeof output === "string" ? clip(looksSecret(output) ? "[contenido omitido]" : output, 2000) : ""
  const safeError = typeof error === "string" ? clip(error.replace(CONTROL, " "), 120) : ""
  db.prepare(`UPDATE eval_runs SET status=?, passed=?, reason=?, output=?, duration_ms=?, error=?, finished_at=? WHERE id=?`)
    .run(passed ? "passed" : error ? "error" : "failed", passed ? 1 : 0, safeReason, safeOutput, Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : 0, safeError, now, id)
}