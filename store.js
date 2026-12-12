import { DatabaseSync } from "node:sqlite"
import { mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs"
import { join } from "node:path"

export function openStore(root) {
  const folder = join(root, "inbox")
  mkdirSync(folder, { recursive:true, mode:0o700 })
  const db = new DatabaseSync(join(root, "activity.sqlite"))
  db.exec(`CREATE TABLE IF NOT EXISTS events (
    key TEXT PRIMARY KEY, session TEXT NOT NULL, kind TEXT NOT NULL, time INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS by_session ON events(session);
  CREATE VIEW IF NOT EXISTS activity AS SELECT session AS id,
    sum(kind='prompt') AS messages, sum(kind!='prompt') AS tools,
    sum(kind='error') AS errors, max(time) AS updatedAt FROM events GROUP BY session;`)
  const insert = db.prepare("INSERT OR IGNORE INTO events VALUES (?,?,?,?)")
  return {
    collect() {
      for (const name of readdirSync(folder)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
        const path = join(folder, name)
        try {
          const {sessionID,kind,time} = JSON.parse(readFileSync(path,"utf8"))
          if (typeof sessionID !== "string" || !/^[\w-]{1,160}$/.test(sessionID)
              || !["prompt","completed","error"].includes(kind) || !Number.isSafeInteger(time))
            throw new Error("Invalid event")
          insert.run(name, sessionID, kind, time)
          unlinkSync(path)
        } catch {
          console.warn("Observer: skipped unreadable event")
        }
      }
    },
    activity() {
      return {
        sessions: db.prepare("SELECT * FROM activity ORDER BY updatedAt DESC,id LIMIT 100").all(),
        pending: db.prepare("SELECT count(*) AS n FROM activity WHERE messages>=10").get().n
      }
    },
    close: () => db.close()
  }
}
