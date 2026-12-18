// SQL only. Every function takes the shared DatabaseSync opened by store.js so the
// metrics, the catalog, the queue and the audit trail stay in one transaction scope.

export function filesOf(db, agent, present = 1) {
  return db.prepare("SELECT * FROM files WHERE agent=? AND present=? ORDER BY path").all(agent, present)
}

// Includes files that are currently absent, so a removal followed by a new version
// keeps the same version counter instead of restarting it.
export function allFiles(db, agent) {
  return db.prepare("SELECT * FROM files WHERE agent=? ORDER BY path").all(agent)
}

export function fileOf(db, agent, path) {
  return db.prepare("SELECT * FROM files WHERE agent=? AND path=?").get(agent, path)
}

export function lastContent(db, agent, path) {
  const row = db.prepare("SELECT after FROM history WHERE agent=? AND path=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(agent, path)
  return row ? row.after : null
}

export function upsertFile(db, { agent, path, kind, editable, hash, size, mtime, now, versions }) {
  db.prepare(`INSERT INTO files(agent,path,kind,hash,size,mtime,updated_at,versions,present,editable)
    VALUES (?,?,?,?,?,?,?,?,1,?)
    ON CONFLICT(agent,path) DO UPDATE SET kind=excluded.kind, hash=excluded.hash, size=excluded.size,
      mtime=excluded.mtime, updated_at=excluded.updated_at, versions=excluded.versions,
      present=1, editable=excluded.editable`)
    .run(agent, path, kind, hash, size, mtime, now, versions, editable ? 1 : 0)
}

export function touchFile(db, agent, path, mtime, now) {
  db.prepare("UPDATE files SET mtime=?, updated_at=? WHERE agent=? AND path=? AND present=1").run(mtime, now, agent, path)
}

export function markRemoved(db, agent, path, now) {
  db.prepare("UPDATE files SET present=0, updated_at=? WHERE agent=? AND path=?").run(now, agent, path)
}

export function recordHistory(db, { id, agent, path, author, kind, before, after, hashBefore, hashAfter, now }) {
  db.prepare(`INSERT INTO history(id,agent,path,author,kind,before,after,hash_before,hash_after,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, agent, path, author, kind, before, after, hashBefore, hashAfter, now)
}

export function historyById(db, id) {
  return db.prepare("SELECT * FROM history WHERE id=?").get(id)
}

export function historyList(db, limit) {
  return db.prepare("SELECT * FROM history ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit)
}

export function setAgents(db, bots, now) {
  db.exec("UPDATE agents SET present=0")
  const stmt = db.prepare(`INSERT INTO agents(id,name,present,seen_at) VALUES (?,?,1,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, present=1, seen_at=excluded.seen_at`)
  for (const bot of bots) stmt.run(bot.id, bot.name, now)
}

export function agents(db) {
  return db.prepare("SELECT id,name FROM agents WHERE present=1 ORDER BY id").all()
}

export function lastReviewAt(db, agent) {
  const row = db.prepare("SELECT max(updated_at) AS at FROM reviews WHERE agent=? AND status IN ('clear','proposed','applied','rejected','conflict')").get(agent)
  return Number(row?.at) || 0
}

export function lastChangeAt(db, agent) {
  const row = db.prepare("SELECT max(changed) AS at FROM (SELECT mtime AS changed FROM files WHERE agent=? AND present=1 UNION ALL SELECT created_at FROM history WHERE agent=? AND kind!='initial')").get(agent,agent)
  return Number(row?.at) || 0
}

export function insertReview(db, { id, agent, session, trigger, status, createdAt, updatedAt }) {
  db.prepare(`INSERT INTO reviews(id,agent,session,trigger_kind,status,path,created_at,updated_at,next_at)
    VALUES (?,?,?,?,?,'MEMORY.md',?,?,0)`).run(id, agent, session, trigger, status, createdAt, updatedAt)
}

export function updateReview(db, id, fields) {
  const entries = Object.entries(fields)
  if (!entries.length) return
  const sql = "UPDATE reviews SET " + entries.map(([key]) => key + "=?").join(", ") + " WHERE id=?"
  db.prepare(sql).run(...entries.map(([, value]) => value ?? null), id)
}

export function reviewById(db, id) {
  return db.prepare("SELECT * FROM reviews WHERE id=?").get(id)
}

export function deleteReview(db, id) {
  db.prepare("DELETE FROM reviews WHERE id=?").run(id)
}

export function countActive(db) {
  return db.prepare("SELECT count(*) AS n FROM reviews WHERE status IN ('queued','running')").get().n
}

export function pendingForSession(db, session, statuses) {
  const marks = statuses.map(() => "?").join(",")
  return Boolean(db.prepare("SELECT 1 AS found FROM reviews WHERE session=? AND status IN (" + marks + ") LIMIT 1").get(session, ...statuses))
}

export function duplicateSignature(db, session, signature, exceptId) {
  return Boolean(db.prepare(`SELECT 1 AS found FROM reviews
    WHERE session=? AND signature=? AND id<>? AND status IN ('proposed','applied','clear','rejected')
    LIMIT 1`).get(session, signature, exceptId))
}

// A single service owns the database, so a row left in running at boot can only be
// the remains of a crash. It is given back to the queue instead of being lost.
export function recoverRunning(db, now) {
  db.prepare("UPDATE reviews SET status='queued', updated_at=?, next_at=0 WHERE status='running'").run(now)
}

// Claim is a single conditional update: a queued row whose next_at allows it becomes
// running, and only the caller that won the update owns it.
export function claimReview(db, now) {
  const row = db.prepare("SELECT * FROM reviews WHERE status='queued' AND next_at<=? ORDER BY created_at ASC, rowid ASC LIMIT 1").get(now)
  if (!row) return null
  const result = db.prepare("UPDATE reviews SET status='running', updated_at=? WHERE id=? AND status='queued'").run(now, row.id)
  return result.changes === 1 ? { ...row, status: "running" } : null
}

export function reviewsList(db, limit) {
  return db.prepare("SELECT * FROM reviews ORDER BY (status='proposed') DESC, created_at DESC, rowid DESC LIMIT ?").all(limit)
}

export function seenGet(db, session) {
  return db.prepare("SELECT * FROM seen WHERE session=?").get(session)
}

export function seenSet(db, session, agent, messages, now) {
  db.prepare(`INSERT INTO seen(session,agent,messages,updated_at) VALUES (?,?,?,?)
    ON CONFLICT(session) DO UPDATE SET agent=excluded.agent, messages=excluded.messages, updated_at=excluded.updated_at`)
    .run(session, agent, messages, now)
}

export function metaGet(db, key) {
  const row = db.prepare("SELECT value FROM meta WHERE key=?").get(key)
  return row ? row.value : null
}

export function metaSet(db, key, value) {
  db.prepare("INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, String(value))
}
