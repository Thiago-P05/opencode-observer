import { newId } from "./ids.js"
import * as catalog from "./catalog.js"

// Reconciles the files read from disk with the stored inventory.
//
// Authorship: a hash the backend wrote itself is already in the catalog, so any
// difference observed here comes from outside this process and is recorded as
// "unknown" — that is the audit trail for a human or another tool editing a bot's
// knowledge. Additions are stored with an empty "before", removals with an empty
// "after"; the file disappears from the overview inventory at the same time.
export function reconcileBot({ db, agent, files, now }) {
  const known = new Map(catalog.allFiles(db, agent).map(file => [file.path, file]))
  const present = [...known.values()].filter(file => file.present === 1)
  const initial = known.size === 0
  const seen = new Set()
  let changes = 0

  for (const file of files) {
    seen.add(file.path)
    const previous = known.get(file.path)
    if (previous && previous.present === 1 && previous.hash === file.hash) {
      catalog.touchFile(db, agent, file.path, file.mtime, now)
      if (previous.editable !== Number(file.editable)) {
        db.prepare("UPDATE files SET editable=? WHERE agent=? AND path=?").run(Number(file.editable), agent, file.path)
      }
      continue
    }
    // Too large to snapshot: hash and version are tracked so the inventory is honest,
    // but no content is copied and no history entry is invented.
    if (file.text === null) {
      catalog.upsertFile(db, {
        agent, path: file.path, kind: file.kind, editable: file.editable,
        hash: file.hash, size: file.size, mtime: file.mtime, now,
        versions: (previous?.versions ?? 0) + 1
      })
      changes++
      continue
    }
    const before = catalog.lastContent(db, agent, file.path) ?? ""
    catalog.recordHistory(db, {
      id: newId("h", now), agent, path: file.path, author: "unknown",
      kind: initial ? "initial" : previous ? "change" : "added", before, after: file.text,
      hashBefore: previous?.hash ?? null, hashAfter: file.hash, now: initial ? Math.min(now,file.mtime || now) : now
    })
    catalog.upsertFile(db, {
      agent, path: file.path, kind: file.kind, editable: file.editable,
      hash: file.hash, size: file.size, mtime: file.mtime, now,
      versions: (previous?.versions ?? 0) + 1
    })
    changes++
  }

  for (const previous of present) {
    if (seen.has(previous.path)) continue
    const before = catalog.lastContent(db, agent, previous.path) ?? ""
    catalog.recordHistory(db, {
      id: newId("h", now), agent, path: previous.path, author: "unknown",
      kind: "removed", before, after: "", hashBefore: previous.hash, hashAfter: null, now
    })
    catalog.markRemoved(db, agent, previous.path, now)
    changes++
  }

  return changes
}
