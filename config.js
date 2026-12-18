import { homedir } from "node:os"
import { isAbsolute, join, normalize } from "node:path"

// Hard bounds for every loop of the backend. They exist so a malformed tree, a huge
// file or a burst of events can never turn one tick into unbounded work or memory.
export const LIMITS = Object.freeze({
  maxBots: 32,
  maxFilesPerBot: 300,
  maxTopics: 200,
  maxSkills: 100,
  maxSnapshotBytes: 1_048_576, // above this a file is tracked by hash but not snapshotted
  maxReadBytes: 8_388_608, // above this only a prefix hash is kept
  maxMemoryBytes: 65_536, // upper bound for approved Markdown edits
  maxText: 65_536, // before/after served by the API
  maxSummary: 2_000,
  maxAddition: 16_384,
  maxTurns: 30,
  maxReviews: 20,
  maxHistory: 30,
  maxQueue: 50,
  maxBodyBytes: 8_192,
  activityLimit: 100,
  pollIntervalMs: 1_000,
  reviewIntervalMs: 1_000,
  busyRetryMs: 60_000,
  reviewTimeoutMs: 120_000,
  maxAttempts: 3,
  maxDeferrals: 20,
  retryBackoffMs: 30_000,
  intervalMessages: 10,
  dailyHour: 3,
  weeklyDay: 0,
  weeklyHour: 4,
  maxAudits: 20,
  auditTimeoutMs: 900_000,
  auditInline: false,
  maxAuditSessions: 24,
  maxAuditTurns: 10,
  maxAuditChars: 60_000
})

function absolute(value, name) {
  if (typeof value !== "string" || !value || !isAbsolute(value)) {
    throw new Error("Observer: " + name + " must be an absolute path")
  }
  return normalize(value)
}

// Roots are fixed and absolute on purpose: the backend never accepts a path from a
// request, so a typo or a hostile environment value fails closed at boot.
export function loadConfig(env = process.env, home = homedir()) {
  return {
    stateRoot: absolute(env.OBSERVER_STATE_ROOT || join(home, ".local", "state", "opencode-observer"), "OBSERVER_STATE_ROOT"),
    botsRoot: absolute(env.OBSERVER_BOTS_ROOT || join(home, "projects", "bots"), "OBSERVER_BOTS_ROOT"),
    sourceDb: absolute(env.OBSERVER_SOURCE_DB || join(home, ".local", "share", "opencode", "opencode.db"), "OBSERVER_SOURCE_DB"),
    autoMemory: env.OBSERVER_AUTO_MEMORY === "1",
    automation: env.OBSERVER_AUTOMATION !== "0"
  }
}
