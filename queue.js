import * as catalog from "./catalog.js"
import { newId } from "./ids.js"
import { isObservedBot } from "./sanitize.js"

// One active review per session, a hard queue ceiling for automatic work and a
// stable signature later: those three rules are what keeps a burst of events from
// turning into a backlog of reviews.
export function enqueue(db, { agent, session, trigger, now, limits, automated = true }) {
  if (automated && catalog.countActive(db) >= limits.maxQueue) return null
  if (catalog.pendingForSession(db, session, ["queued", "running"])) return null
  const id = newId("r", now)
  catalog.insertReview(db, {
    id, agent: agent || "", session, trigger, status: "queued", createdAt: now, updatedAt: now
  })
  return id
}

// Triggers are evaluated from the same aggregate the dashboard reads, so the queue
// can never disagree with the metrics. On the first tick every existing session is
// baselined instead of reviewed: installing the Observer never replays history.
export function automate({ db, store, now, limits, events = [] }) {
  const activity = store.activity().sessions
  const rows = new Map(activity.map(row => [row.id, row]))
  let queued = 0

  for (const event of events) {
    if (!event.correction) continue
    const row = rows.get(event.session)
    if (!row || !isObservedBot(row.agent)) continue
    if (enqueue(db, { agent: row.agent, session: row.id, trigger: "correction", now, limits })) queued++
  }

  for (const row of activity) {
    if (!isObservedBot(row.agent)) continue
    const seen = catalog.seenGet(db, row.id)
    if (!seen) {
      catalog.seenSet(db, row.id, row.agent, row.messages, now)
      continue
    }
    if (row.messages >= seen.messages + limits.intervalMessages) {
      catalog.seenSet(db, row.id, row.agent, row.messages, now)
      if (enqueue(db, { agent: row.agent, session: row.id, trigger: "interval", now, limits })) queued++
    } else if (seen.agent !== row.agent) {
      catalog.seenSet(db, row.id, row.agent, row.messages, now)
    }
  }

  queued += daily({ db, activity, now, limits })
  return queued
}

// One daily pass per local day, after the configured hour, only for agents with
// activity in the last 24 hours. meta persists the day so a restart cannot repeat it.
function daily({ db, activity, now, limits }) {
  const day = localDay(now)
  if (catalog.metaGet(db, "daily") === day) return 0
  if (new Date(now).getHours() < limits.dailyHour) return 0
  catalog.metaSet(db, "daily", day)
  const cutoff = now - 86_400_000
  const handled = new Set()
  let queued = 0
  for (const row of activity) {
    if (!isObservedBot(row.agent) || handled.has(row.agent) || row.updatedAt < cutoff) continue
    handled.add(row.agent)
    if (enqueue(db, { agent: row.agent, session: row.id, trigger: "daily", now, limits })) queued++
  }
  return queued
}

export function localDay(now) {
  const date = new Date(now)
  return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0") + "-" + String(date.getDate()).padStart(2, "0")
}
