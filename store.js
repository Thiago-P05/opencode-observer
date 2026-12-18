import { DatabaseSync } from "node:sqlite"
import { chmodSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { label, isSessionId } from "./sanitize.js"
import { SCHEMA } from "./schema.js"

const EVENT = /^[a-f0-9]{64}\.json$/
const KINDS = new Set(["prompt", "completed", "error"])

// Optional lookup: never replicate OpenCode's session records into the event log.
export function identify(rows, path) {
  if (!path || !rows.length) return rows
  let source
  try {
    source = new DatabaseSync(path, { readOnly: true })
    const lookup = source.prepare(
      "SELECT s.agent, s.title, p.name AS project FROM session_v2 s LEFT JOIN project p ON p.id=s.project_id WHERE s.id=? AND s.time_archived IS NULL"
    )
    return rows.map(row => {
      const meta = lookup.get(row.id)
      if (!meta) return row
      return { ...row, agent: label(meta.agent), conversation: label(meta.title), project: label(meta.project) }
    })
  } catch {
    return rows
  } finally {
    source?.close()
  }
}


export function openStore(root, sourcePath) {
  const folder = join(root, "inbox")
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  // Private state: the database holds snapshots of every watched file, so the
  // directory and the file are closed to group and others whenever the platform
  // supports it.
  const database = join(root, "activity.sqlite")
  try {
    chmodSync(root, 0o700)
  } catch {}
  const db = new DatabaseSync(database, { timeout: 5000 })
  try {
    chmodSync(database, 0o600)
  } catch {}
  db.exec(SCHEMA)
  const insert = db.prepare("INSERT OR IGNORE INTO events(key,session,kind,time) VALUES (?,?,?,?)")
  return {
    db,
    // Drains the plugin inbox. Returns only the events that were new, so the queue can
    // react to a correction without re-reading anything already processed.
    collect() {
      const fresh = []
      for (const name of readdirSync(folder)) {
        if (!EVENT.test(name)) continue
        const path = join(folder, name)
        try {
          const raw = JSON.parse(readFileSync(path, "utf8"))
          const { sessionID, kind, time } = raw
          const correction = raw.correction === true ? 1 : 0
          if (!isSessionId(sessionID) || !KINDS.has(kind) || !Number.isSafeInteger(time)) {
            throw new Error("Invalid event")
          }
          const result = insert.run(name, sessionID, kind, time)
          if (result.changes === 1) fresh.push({ session: sessionID, kind, time, correction: correction === 1 })
          unlinkSync(path)
        } catch {
          // A corrupt event is dropped so it cannot be retried on every tick.
          console.warn("Observer: skipped unreadable event")
          try {
            unlinkSync(path)
          } catch {}
        }
      }
      return fresh
    },
    activity() {
      return {
        sessions: identify(db.prepare("SELECT * FROM activity ORDER BY updatedAt DESC,id LIMIT 100").all(), sourcePath),
        pending: db.prepare("SELECT count(*) AS n FROM activity WHERE messages>=10").get().n
      }
    },
    close: () => db.close()
  }
}
