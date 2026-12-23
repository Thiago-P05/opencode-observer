import { createHash } from "node:crypto"
import * as catalog from "./catalog.js"
import { looksSecret, clip } from "./sanitize.js"

// Transient codes are retried with a backoff; the rest are terminal on purpose.
const RETRYABLE = new Set(["inspect_failed", "review_failed", "review_timeout", "session_unavailable"])

function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

function signatureOf(session, turns) {
  const hash = createHash("sha256")
  hash.update(session)
  for (const turn of turns) {
    hash.update("\n" + turn.seq + "\u0000" + turn.text + "\u0000" + turn.reply + "\u0000" + turn.tools.join(","))
  }
  // Only the digest is stored: the conversation never reaches the database.
  return hash.digest("hex").slice(0, 32)
}

function normalizeTurns(value, limits) {
  if (!Array.isArray(value)) return null
  const turns = []
  for (const turn of value.slice(-limits.maxTurns)) {
    if (!turn || typeof turn !== "object") return null
    if (!Number.isSafeInteger(turn.seq)) return null
    if (typeof turn.text !== "string" || typeof turn.reply !== "string") return null
    const tools = Array.isArray(turn.tools) ? turn.tools.filter(tool => typeof tool === "string").slice(0, 20) : []
    turns.push({ seq: turn.seq, text: turn.text, reply: turn.reply, tools })
  }
  return turns.sort((a, b) => a.seq - b.seq)
}

// MEMORY.md is append only: the reviewer's addition is placed after the last line,
// with exactly one blank line between blocks.
export function appendMemory(memory, addition) {
  const block = addition.endsWith("\n") ? addition : addition + "\n"
  if (!memory) return block
  if (memory.endsWith("\n\n")) return memory + block
  if (memory.endsWith("\n")) return memory + "\n" + block
  return memory + "\n\n" + block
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

// Runs at most one review. The contract with reviewer.js is fixed: inspect() is
// synchronous and may return null, review() is async and returns {summary, addition}.
export async function reviewOnce({ db, reviewer, findBot, preferenceFor, readMemory, limits, clock }) {
  if (!reviewer || reviewer.enabled !== true) return { status: "disabled" }
  const claimed = catalog.claimReview(db, clock())
  if (!claimed) return { status: "idle" }

  const now = clock()
  const finish = (status, fields = {}) => {
    catalog.updateReview(db, claimed.id, { status, updated_at: now, ...fields })
    if (status !== "queued") catalog.metaSet(db, "lastRunAt", now)
    // A successful pass clears the previous failure: automation.error describes the
    // current state, not the whole history.
    if (status === "proposed" || status === "clear") catalog.metaSet(db, "lastError", "")
    return { status, id: claimed.id }
  }
  const fail = code => {
    const attempts = claimed.attempts + 1
    if (RETRYABLE.has(code) && attempts < limits.maxAttempts) {
      catalog.updateReview(db, claimed.id, {
        status: "queued", attempts, next_at: now + limits.retryBackoffMs * attempts, error: code, updated_at: now
      })
      return { status: "retry", id: claimed.id }
    }
    catalog.metaSet(db, "lastError", code)
    return finish("failed", { attempts, error: code })
  }

  let inspection
  try {
    inspection = reviewer.inspect(claimed.session)
  } catch {
    return fail("inspect_failed")
  }
  if (!inspection || typeof inspection !== "object") return fail("session_unavailable")
  if (!inspection.idle) {
    // A working agent is not reviewed: the conversation would change under the
    // reviewer and the memory could be proposed from a half turn. Deferrals are
    // counted so a session that never idles cannot occupy the queue forever.
    const deferrals = claimed.attempts + 1
    if (deferrals >= limits.maxDeferrals) {
      catalog.metaSet(db, "lastError", "agent_busy")
      return finish("failed", { attempts: deferrals, error: "agent_busy" })
    }
    catalog.updateReview(db, claimed.id, {
      status: "queued", attempts: deferrals, next_at: now + limits.busyRetryMs, updated_at: now
    })
    return { status: "deferred", id: claimed.id }
  }

  const agent = typeof inspection.agentId === "string" ? inspection.agentId : ""
  const bot = agent ? findBot(agent) : null
  if (!bot || (claimed.agent && claimed.agent !== agent)) return fail("agent_unknown")

  const turns = normalizeTurns(inspection.turns, limits)
  if (turns === null) return fail("invalid_result")
  if (turns.length === 0) {
    return finish("clear", { agent, summary: "", before: null, after: null, signature: "" })
  }

  const signature = signatureOf(claimed.session, turns)
  if (catalog.duplicateSignature(db, claimed.session, signature, claimed.id)) {
    // The same conversation state was already reviewed: the queued entry is dropped
    // instead of producing a second identical proposal.
    catalog.deleteReview(db, claimed.id)
    // A duplicate is still a completed pass: do not silently delete the row
    // without moving the last-run marker (otherwise an automatic pass looks stale).
    catalog.metaSet(db, "lastRunAt", now)
    catalog.metaSet(db, "lastError", "")
    return { status: "duplicate", id: claimed.id }
  }

  const memory = readMemory(bot)
  if (looksSecret(memory)) return fail("secret_detected")
  if (memory === null) return fail("memory_too_large")

  let result, fixed
  try {
    if (claimed.trigger_kind === "correction" && claimed.agent === agent) {
      fixed = preferenceFor?.(bot, turns.at(-1).text, memory)
    }
    result = fixed ? { summary: "Preferencia explícita de formato (regla fija).", addition: fixed } : await withTimeout(
      Promise.resolve(reviewer.review({
        sessionId: claimed.session, agentId: agent, trigger: claimed.trigger_kind, turns, memory,
        project: inspection.project || "", conversation: inspection.title || ""
      })),
      limits.reviewTimeoutMs
    )
  } catch (error) {
    return fail(error?.code === "review_timeout" ? "review_timeout" : "review_failed")
  }

  if (!result || typeof result !== "object") return fail("invalid_result")
  if (typeof result.summary !== "string" || typeof result.addition !== "string") return fail("invalid_result")
  const addition = result.addition.trim()
  if (addition.length > limits.maxAddition) return fail("invalid_result")
  if (looksSecret(result.summary)) return fail("secret_detected")
  const summary = clip(result.summary, limits.maxSummary)

  // An empty addition is a valid, successful review: the rule is already in memory.
  if (!addition) return finish("clear", { agent, summary, before: null, after: null, signature })
  if (looksSecret(addition)) {
    catalog.metaSet(db, "lastError", "secret_detected")
    return finish("failed", { agent, summary: "", error: "secret_detected" })
  }

  const after = appendMemory(memory, addition)
  if (Buffer.byteLength(after, "utf8") > limits.maxMemoryBytes) return fail("memory_too_large")

  const proposal = finish("proposed", {
    agent, summary, path: "MEMORY.md", before: memory, after,
    signature, hash_before: sha256(memory), hash_after: sha256(after)
  })
  return fixed ? { ...proposal, fixed: true } : proposal
}
