// Shared text rules. Everything that reaches a log, a label or the API passes here.

const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/
const SECRET_LABEL = /Bearer\s|(?:token|password|secret|api[_-]?key)\s*[:=]|sk-[\w-]{12,}/i

export const AGENT = /^bot-[a-z0-9][a-z0-9._-]{0,62}$/
export const SESSION = /^[\w-]{1,160}$/
export const ID = /^[A-Za-z0-9_-]{1,64}$/

const OBSERVER_AGENTS = new Set(["observer", "bot-observer"])

// Session titles and agent names are visible in a dashboard, so a value that looks
// like a credential is dropped instead of displayed.
export function label(value) {
  if (typeof value !== "string" || CONTROL.test(value) || SECRET_LABEL.test(value)) return ""
  return value.trim().slice(0, 100)
}

export function isBotAgent(value) {
  return typeof value === "string" && AGENT.test(value)
}

export function isObservedBot(value) {
  return isBotAgent(value) && !OBSERVER_AGENTS.has(value)
}

export function isSessionId(value) {
  return typeof value === "string" && SESSION.test(value)
}

export function isId(value) {
  return typeof value === "string" && ID.test(value)
}

// A summary is cut from the start: the first sentence is the useful one.
export function clip(value, max) {
  const text = typeof value === "string" ? value : ""
  return text.length <= max ? text : text.slice(0, max)
}

// File text is cut from the end so the most recent lines survive: knowledge files
// grow downwards, and an append is what a diff needs to show.
export function boundedText(value, max = 65_536) {
  const text = typeof value === "string" ? value : ""
  if (looksSecret(text)) return "[Contenido protegido]"
  if (text.length <= max) return text
  return "… (recortado)\n" + text.slice(text.length - max)
}

const SECRETS = [
  /\bbearer\s+\S+|github_pat_[\w-]+|(?:\b|_)(?:password|passwd|token|secret|secret_access_key|api[_-]?key)\s*[:=]\s*\S+/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
  /\b(?:bearer|token|password|passwd|secret|api[_-]?key)\b\s*[:=]\s*\S{8,}/i
]

// Used before a single byte is written to MEMORY.md: a memory is shared with every
// model turn, so a credential must never land there.
export function looksSecret(value) {
  if (typeof value !== "string" || !value) return false
  return SECRETS.some(pattern => pattern.test(value))
}
