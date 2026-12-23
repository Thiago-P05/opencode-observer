import { surface, readSurface, withTarget, withReadTarget, fixedPreference } from "./policy.js"
import { initLearning, exportLearning } from "./learning.js"
import { createHash, randomBytes } from "node:crypto"
import { closeSync, constants, fchmodSync, fchownSync, fsyncSync, fstatSync, openSync, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import * as catalog from "./catalog.js"
import { reconcileBot } from "./changes.js"
import { LIMITS } from "./config.js"
import { HttpError } from "./errors.js"
import { discoverBots, readMemory, readWatchedFile, scanBotFiles } from "./inventory.js"
import { newId } from "./ids.js"
import { buildOverview, publicGroups } from "./overview.js"
import { automate } from "./queue.js"
import { auditOnce, nextWeeklyAt, queueWeekly, recoverAudits } from "./audits.js"
import { isBotAgent, isObservedBot, isSessionId, looksSecret } from "./sanitize.js"
import { reviewOnce, appendMemory } from "./worker.js"

const FILE_HASH = /^[0-9a-f]{64}$/

function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

function readText(path) {
  let stat
  try {
    stat = lstatSync(path)
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw new HttpError(409, "unsafe_path")
  }
  if (stat.nlink !== 1 || stat.size > LIMITS.maxMemoryBytes || !stat.isFile() || stat.isSymbolicLink()) throw new HttpError(409, "unsafe_path")
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== stat.dev || opened.ino !== stat.ino ||
        opened.size !== stat.size) throw new Error()
    const bytes = readFileSync(fd)
    if (bytes.length !== stat.size || !bytes.equals(Buffer.from(bytes.toString("utf8")))) throw new Error()
    return bytes.toString("utf8")
  } catch {
    throw new HttpError(409, "unsafe_path")
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// Approved changes and bounded preferences share the same writer. The original mode is preserved, the
// content goes to a sibling temporary file and the destination hash is checked once
// more immediately before the rename, so an edit that lands mid-approval produces a
// conflict instead of a lost update.
function writeAtomic(path, text, expectedHash, check) {
  check()
  let original
  try { original = lstatSync(path) } catch (err) { if (err.code !== "ENOENT") throw err }
  const temporary = join(dirname(path), ".observer-" + randomBytes(12).toString("hex") + ".tmp")
  const fd = openSync(temporary, "wx", 0o600)
  try {
    try {
      writeFileSync(fd, text)
      if (original && process.platform !== "win32") {
        const staged = fstatSync(fd)
        if (staged.uid !== original.uid || staged.gid !== original.gid) {
          fchownSync(fd, original.uid, original.gid)
        }
        fchmodSync(fd, original.mode & 0o777)
      }
      fsyncSync(fd)
    } finally { closeSync(fd) }
    if (sha256(readText(path) ?? "") !== expectedHash) throw new HttpError(409, "conflict")
    check()
    renameSync(temporary, path)
    if (process.platform === "linux") {
      const parent = openSync(dirname(path), constants.O_DIRECTORY | constants.O_RDONLY)
      try { fsyncSync(parent) } finally { closeSync(parent) }
    }
  } catch (error) {
    try { unlinkSync(temporary) } catch {}
    throw error
  }
}
export function createBackend({ store, cfg, reviewer = null, limits = {}, clock = Date.now, evals = null }) {
  const db = store.db
  initLearning(db)
  db.exec(`CREATE TABLE IF NOT EXISTS observer_writes (
    agent TEXT NOT NULL, path TEXT NOT NULL, before_text TEXT NOT NULL, after_text TEXT NOT NULL,
    author TEXT NOT NULL, review_id TEXT, PRIMARY KEY(agent,path))`)
  const l = { ...LIMITS, ...limits }
  let ticking = false
  let lastReviewAt = 0
  let lastAuditAt = 0
  let auditActive = false

  // A review interrupted by a restart goes back to the queue before the first tick.
  catalog.recoverRunning(db, clock())
  recoverAudits(db, clock())
  const storedWeekly = Number(catalog.metaGet(db, "nextWeeklyAt")) || 0
  let nextWeekly = storedWeekly > 0 ? storedWeekly : nextWeeklyAt(clock(), l.weeklyDay, l.weeklyHour)
  if (storedWeekly <= 0) catalog.metaSet(db, "nextWeeklyAt", String(nextWeekly))

  function enabled() {
    return Boolean(reviewer && reviewer.enabled === true) && cfg.automation !== false
  }

  function mode() {
    return reviewer && ["model", "agent"].includes(reviewer.mode) ? reviewer.mode : "local"
  }

  // A bot is resolved from disk every time a write or a review happens. The id never
  // becomes a path: it is looked up in the inventory and the path is derived from the
  // directory that was just verified as a real, non symlinked directory.
  function findBot(agentId) {
    if (!isObservedBot(agentId)) return null
    return discoverBots(cfg.botsRoot, l).find(bot => bot.id === agentId) ?? null
  }

  recoverWrites()

  function scan(affected) {
    recoverWrites()
    const now = clock()
    const bots = discoverBots(cfg.botsRoot, l)
    catalog.setAgents(db, bots, now)
    let changes = 0
    for (const bot of bots) {
      if (affected && !affected.has(bot.id)) continue
      // null means the directory could not be read this cycle: skipping it is the
      // only way to avoid recording every file as removed by a transient error.
      const files = scanBotFiles(bot.dir, l)
      if (files) changes += reconcileBot({ db, agent: bot.id, files, now })
    }
    catalog.metaSet(db, "lastScanAt", now)
    if (changes || !affected || catalog.metaGet(db, "learningError")) publish()
    return changes
  }

  async function tick() {
    if (ticking) return { skipped: true }
    ticking = true
    try {
      const now = clock()
      const events = store.collect()
      let queued = 0
      if (enabled() && events.length > 0) queued = automate({ db, store, now, limits: l, events })
      let reviewed = { status: "idle" }
      if (enabled() && clock() - lastReviewAt >= l.reviewIntervalMs) {
        reviewed = await reviewOnce({ db, reviewer, findBot, preferenceFor, readMemory: bot => readMemory(bot.dir, l), limits: l, clock })
        lastReviewAt = clock()
        if (reviewed.status === "proposed") {
          if (reviewed.fixed) {
            try {
              applyReview(reviewed.id, undefined, "automatic")
              reviewed.status = "applied"
            } catch { catalog.metaSet(db, "lastError", "auto_memory_blocked") }
          } else if (enabled() && evals && typeof evals.onProposed === "function") {
            try { evals.onProposed(reviewed.id) } catch {}
          }
          publish()
        }
      }
      let audited = { status: "idle" }
      let weeklyQueued = 0
      const canAudit = enabled() && ["model", "agent"].includes(mode()) && typeof reviewer.audit === "function"
      if (canAudit && now >= nextWeekly) {
        weeklyQueued = queueWeekly({ db, agents: discoverBots(cfg.botsRoot, l).map(bot => bot.id), now, limits: l })
        const upcoming = nextWeeklyAt(now, l.weeklyDay, l.weeklyHour)
        catalog.metaSet(db, "nextWeeklyAt", String(upcoming))
        nextWeekly = upcoming
      }
      if (canAudit && !auditActive && clock() - lastAuditAt >= l.reviewIntervalMs) {
        lastAuditAt = clock()
        if (l.auditInline) {
          audited = await runAudit()
        } else {
          // Weekly AI audits can take several minutes with the max reasoning
          // variant. Run them detached so HTTP, event collection and regular
          // reviews stay responsive; recoverAudits() handles a crash/restart.
          auditActive = true
          audited = { status: "scheduled" }
          Promise.resolve()
            .then(() => runAudit())
            .catch(() => {})
            .finally(() => { auditActive = false; lastAuditAt = clock() })
        }
      }
      if (enabled() && evals && typeof evals.tick === "function") {
        try { void evals.tick().catch(() => {}) } catch {}
      }
      return { collected: events.length, queued, reviewed, audited, weeklyQueued }
    } finally {
      ticking = false
    }
  }

  function requestReview(sessionId) {
    if (!isSessionId(sessionId)) throw new HttpError(400, "bad_request")
    if (!enabled()) throw new HttpError(503, "reviewer_disabled")
    if (catalog.pendingForSession(db, sessionId, ["queued", "running", "proposed"])) return { ok: true }
    if (catalog.countActive(db) >= l.maxQueue * 2) throw new HttpError(429, "queue_full")
    const now = clock()
    let agent = ""
    try {
      const session = store.activity().sessions.find(row => row.id === sessionId)
      if (session && typeof session.agent === "string" && isBotAgent(session.agent)) agent = session.agent
    } catch {}
    if (agent && !isObservedBot(agent)) throw new HttpError(403, "not_allowed")
    catalog.insertReview(db, {
      id: newId("r", now), agent, session: sessionId, trigger: "manual", status: "queued", createdAt: now, updatedAt: now
    })
    return { ok: true }
  }

  function requestWeekly() {
    if (!enabled()) throw new HttpError(503, "reviewer_disabled")
    if (!["model", "agent"].includes(mode()) || typeof reviewer.audit !== "function") throw new HttpError(503, "model_required")
    const now = clock()
    const queued = queueWeekly({ db, agents: discoverBots(cfg.botsRoot, l).map(bot => bot.id), now, limits: l })
    return { ok: true, queued }
  }

  function publish() {
    try {
      exportLearning(db, cfg.stateRoot)
      catalog.metaSet(db, "learningError", "")
    } catch {
      catalog.metaSet(db, "learningError", "learning_export_failed")
    }
  }

  async function runAudit() {
    const result = await auditOnce({ db, reviewer, findBot, limits: l, clock })
    if (result.status !== "idle") publish()
    return result
  }

  function propose({ agentId, key, path, addition }) {
    if (!isObservedBot(agentId) || !surface(path)) throw new HttpError(403, "read_only_path")
    if (typeof key !== "string" || !key || typeof addition !== "string" ||
        !addition.trim() || addition.length > 1500 || /\u0000/.test(addition)) throw new HttpError(400, "bad_request")
    const group = publicGroups(db).find(g => g.agentId === agentId && g.key === key)
    if (!group) throw new HttpError(404, "not_found")
    const bot = findBot(agentId)
    const file = catalog.fileOf(db, agentId, path)
    if (!bot || !file?.present || !file.editable) throw new HttpError(403, "read_only_path")
    if (db.prepare("SELECT count(*) AS n FROM reviews WHERE status='proposed'").get().n >= l.maxReviews)
      throw new HttpError(429, "queue_full")
    if (db.prepare("SELECT 1 FROM reviews WHERE agent=? AND path=? AND status='proposed'").get(agentId, path))
      throw new HttpError(409, "conflict")
    const before = withTarget(bot, path, target => readText(target))
    if (!before?.trim() || file.hash !== sha256(before)) throw new HttpError(409, "conflict")
    const after = appendMemory(before, addition.trim())
    if (looksSecret(after) || looksSecret(addition)) throw new HttpError(422, "secret_detected")
    if (Buffer.byteLength(after) > l.maxMemoryBytes) throw new HttpError(422, "text_too_large")
    const now = clock()
    const id = newId("r", now)
    db.prepare(`INSERT INTO reviews(id,agent,session,trigger_kind,status,path,summary,before,after,
        hash_before,hash_after,created_at,updated_at,next_at)
        VALUES(?,?,?,'diagnosis','proposed',?,?,?,?,?,?,?, ?,0)`)
      .run(id, agentId, "group-" + sha256(key), path, group.summary, before, after, file.hash, sha256(after), now, now)
    if (enabled() && evals && typeof evals.onProposed === "function") { try { evals.onProposed(id) } catch {} }
    publish()
    return { ok: true }
  }

  function preferenceFor(bot, text, memory) {
    if (!enabled() || cfg.autoMemory !== true || !memory?.trim()) return null
    // Existing instructions, rejected preferences and reverts always win.
    let instructions
    try { instructions = withTarget(bot, "AGENTS.md", target => readText(target)) }
    catch { return null }
    if (!instructions?.trim() || looksSecret(instructions)) return null
    const rule = fixedPreference(text, memory, instructions)
    if (!rule || db.prepare(`SELECT 1 FROM reviews WHERE agent=? AND path='MEMORY.md'
        AND (status='proposed' OR (status IN ('applied','rejected') AND instr(after,?)>0))`).get(bot.id, rule)) return null
    return rule
  }

  function approve(id, after) {
    return applyReview(id, after, "approval")
  }

  function applyReview(id, after, author) {
    recoverWrites()
    const review = catalog.reviewById(db, id)
    if (!review) throw new HttpError(404, "not_found")
    if (review.status !== "proposed") throw new HttpError(409, "not_proposed")
    const path = review.path
    const kind = surface(path)
    if (!kind || (kind !== "memory" && (review.trigger_kind !== "diagnosis" || author !== "approval")))
      throw new HttpError(403, "read_only_path")
    const bot = findBot(review.agent)
    if (!bot) throw new HttpError(409, "agent_unavailable")
    return withTarget(bot, path, (target, check) => {
      const current = readText(target)
      const currentHash = sha256(current ?? "")
      if (!review.hash_before || currentHash !== review.hash_before || (current ?? "") !== review.before) {
        catalog.updateReview(db, id, { status: "conflict", updated_at: clock() })
        throw new HttpError(409, "conflict")
      }
      const final = after === undefined ? review.after : after
      if (typeof final !== "string" || final.includes("\0")) throw new HttpError(400, "bad_request")
      if (!final.startsWith(review.before)) throw new HttpError(400, "append_only")
      if (!final.slice(review.before.length).trim()) throw new HttpError(400, "bad_request")
      if (Buffer.byteLength(final) > l.maxMemoryBytes || final.length > l.maxText) throw new HttpError(422, "text_too_large")
      if (looksSecret(final) || looksSecret(final.slice(review.before.length))) throw new HttpError(422, "secret_detected")
      if (review.trigger_kind === "diagnosis" && final.slice(review.before.length).trim().length > 1500)
        throw new HttpError(422, "text_too_large")
      commitFile({agent:review.agent, path, target, check, before:current ?? "", after:final, author, reviewId:id})
      return { ok: true }
    })
  }

  // SQLite cannot atomically commit a rename. Persist intent first, and clear it
  // in the very transaction that records history. Recovery never rewrites a bot.
  function recoverWrites() {
    for (const item of db.prepare("SELECT * FROM observer_writes").all()) {
      const bot = findBot(item.agent)
      if (!bot) continue
      let actual
      try { actual = withTarget(bot, item.path, target => readText(target) ?? "") }
      catch { continue }
      if (actual === item.after_text) {
        record(item.agent, item.path, item.before_text, item.after_text, item.author, item.review_id)
      } else {
        if (actual !== item.before_text && item.review_id) {
          catalog.updateReview(db, item.review_id, { status:"conflict", updated_at:clock() })
        }
        db.prepare("DELETE FROM observer_writes WHERE agent=? AND path=?").run(item.agent, item.path)
      }
    }
  }

  function commitFile({ agent, path, target, check, before, after, author, reviewId = null }) {
    const inserted = db.prepare(`INSERT OR IGNORE INTO observer_writes
      (agent,path,before_text,after_text,author,review_id) VALUES (?,?,?,?,?,?)`)
      .run(agent, path, before, after, author, reviewId)
    if (!inserted.changes) throw new HttpError(409, "conflict")
    try {
      writeAtomic(target, after, sha256(before), check)
    } catch (err) {
      // If a post-rename sync failed, leave the intent for reconciliation.
      if (readText(target) !== after) db.prepare("DELETE FROM observer_writes WHERE agent=? AND path=?").run(agent,path)
      throw err
    }
    record(agent, path, before, after, author, reviewId)
  }
  function record(agent, path, before, after, author, reviewId) {
    const now = clock()
    const file = catalog.fileOf(db, agent, path)
    const hash = sha256(after)
    db.exec("BEGIN IMMEDIATE")
    try {
      catalog.upsertFile(db, {
        agent, path, kind: surface(path), editable: true, hash, size: Buffer.byteLength(after),
        mtime: now, now, versions: (file?.versions ?? 0) + 1
      })
      catalog.recordHistory(db, {
        id: newId("h", now), agent, path, author, kind: author === "revert" ? "revert" : "change",
        before, after, hashBefore: sha256(before), hashAfter: hash, now
      })
      if (reviewId) catalog.updateReview(db, reviewId, { status: "applied", after, hash_after: hash, updated_at: now })
      db.prepare("DELETE FROM observer_writes WHERE agent=? AND path=?").run(agent, path)
      db.exec("COMMIT")
    } catch (err) {
      db.exec("ROLLBACK")
      throw err
    }
    publish()
  }

  function reject(id) {
    recoverWrites()
    if (db.prepare("SELECT 1 FROM observer_writes WHERE review_id=?").get(id)) throw new HttpError(409, "conflict")
    const review = catalog.reviewById(db, id)
    if (!review) throw new HttpError(404, "not_found")
    if (review.status !== "proposed") throw new HttpError(409, "not_proposed")
    catalog.updateReview(db, id, { status: "rejected", updated_at: clock() })
    publish()
    return { ok: true }
  }

  function revert(id) {
    const entry = catalog.historyById(db, id)
    if (!entry) throw new HttpError(404, "not_found")
    const path = entry.path
    if (!surface(path) || (path !== "MEMORY.md" && !["approval","revert"].includes(entry.author)))
      throw new HttpError(403, "read_only_path")
    const bot = findBot(entry.agent)
    if (!bot) throw new HttpError(409, "agent_unavailable")
    return withTarget(bot, path, (target, check) => {
      const current = readText(target)
      if (!entry.hash_after || current === null || sha256(current) !== entry.hash_after) throw new HttpError(409, "conflict")
      if (Buffer.byteLength(entry.before) > l.maxMemoryBytes || !entry.hash_before ||
          sha256(entry.before) !== entry.hash_before || !entry.before.trim()) throw new HttpError(409, "not_reversible")
      if (looksSecret(entry.before)) throw new HttpError(422, "secret_detected")
      commitFile({agent:entry.agent, path, target, check, before:current, after:entry.before, author:"revert"})
      return { ok: true }
    })
  }

  // Management reads one current inventoried Markdown file only when it knows
  // the expected hash. It goes through the same inventory allowlist, bot
  // discovery, parent-chain, symlink and secret defenses; nothing is written.
  function readFile(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "bad_request")
    const { agentId, path, hash } = input
    if (typeof agentId !== "string" || typeof path !== "string" || typeof hash !== "string")
      throw new HttpError(400, "bad_request")
    if (!isObservedBot(agentId) || !readSurface(path)) throw new HttpError(403, "read_only_path")
    if (!FILE_HASH.test(hash)) throw new HttpError(400, "bad_request")
    const bot = findBot(agentId)
    if (!bot) throw new HttpError(404, "not_found")
    const maxContent = Math.min(l.maxText ?? LIMITS.maxText, l.maxMemoryBytes ?? LIMITS.maxMemoryBytes)
    return withReadTarget(bot, path, (target, check) => {
      let stat
      try {
        stat = lstatSync(target)
      } catch (error) {
        if (error.code === "ENOENT") throw new HttpError(404, "not_found")
        throw new HttpError(409, "unsafe_path")
      }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new HttpError(409, "unsafe_path")
      if (stat.size > maxContent) throw new HttpError(422, "text_too_large")
      let realBot
      try {
        realBot = realpathSync(bot.dir)
      } catch {
        throw new HttpError(409, "unsafe_path")
      }
      const file = readWatchedFile(target, realBot, { ...l, maxReadBytes: maxContent, maxSnapshotBytes: maxContent })
      if (!file) throw new HttpError(409, "unsafe_path")
      if (file.oversized || file.size > maxContent) throw new HttpError(422, "text_too_large")
      if (file.hash !== hash) throw new HttpError(409, "conflict")
      // readWatchedFile returns null text for a secret match; it never carries
      // the sensitive snapshot further or persists it.
      if (file.text === null) throw new HttpError(422, "secret_detected")
      if (sha256(Buffer.from(file.text, "utf8")) !== file.hash) throw new HttpError(409, "unsafe_path")
      check()
      const indexed = catalog.fileOf(db, agentId, path)
      if (!indexed?.present) throw new HttpError(404, "not_found")
      if (indexed.hash !== file.hash) throw new HttpError(409, "conflict")
      return { agentId, path, hash: file.hash, content: file.text }
    })
  }

  return {
    propose,
    readFile,
    activity: () => store.activity(),
    overview: () => buildOverview({ db, limits: l, enabled: enabled(), mode: mode(), autoMemory: enabled() && cfg.autoMemory === true }),
    scan,
    tick,
    requestReview,
    requestWeekly,
    approve,
    reject,
    revert,
    evaluations: () => { if (!evals) throw new HttpError(503, "unavailable"); return evals.list() },
    requestEvaluation: reviewId => {
      if (!evals) throw new HttpError(503, "unavailable")
      return evals.ensurePlan(reviewId, { retry: true })
    },
    approveEvaluation: id => {
      if (!evals) throw new HttpError(503, "unavailable")
      return evals.approve(id)
    },
    rejectEvaluation: id => {
      if (!evals) throw new HttpError(503, "unavailable")
      return evals.reject(id)
    },
    close: () => { try { evals?.close?.() } catch {}; store.close() }
  }
}
