import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { HttpError } from "./errors.js"

const TOPIC = /^topics\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.md$/
const SKILL = /^\.agents\/skills\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/SKILL\.md$/

export function surface(path) {
  if (typeof path !== "string" || /[\r\n]/.test(path)) return null
  if (path === "MEMORY.md") return "memory"
  if (path === "AGENTS.md") return "instructions"
  if (TOPIC.test(path)) return "topic"
  if (SKILL.test(path)) return "skill"
  return null
}

// The inventory also lists archive.md as read-only. Reads may request it with a
// known hash; surface() remains the write allowlist and never accepts it.
export function readSurface(path) {
  if (typeof path !== "string" || /[\r\n]/.test(path)) return null
  if (path === "archive.md") return "archive"
  return surface(path)
}

// Bind the entire parent chain on Linux (VPS), not a user-supplied absolute path.
// Re-check identity before rename. Never allow a symlink, even within one bot.
function bindTarget(bot, path, allowed, work, missing = false) {
  if (!allowed(path)) throw new HttpError(403, "read_only_path")
  const names = path.split("/")
  const file = names.pop()
  const handles = []
  const parents = []
  const unsafe = () => { throw new HttpError(409, "unsafe_path") }
  const absent = error => {
    if (missing && error?.code === "ENOENT") throw new HttpError(404, "not_found")
  }
  let dir
  try {
    try {
      for (const name of [bot.dir, ...names]) {
        const absolute = dir ? join(dir, name) : name
        let stat
        try { stat = lstatSync(absolute) } catch (error) { absent(error); throw error }
        if (!stat.isDirectory() || stat.isSymbolicLink()) unsafe()
        parents.push({ absolute, stat })
        dir = absolute
        if (process.platform === "linux") {
          const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
          handles.push(fd)
          const pinned = fstatSync(fd)
          if (pinned.dev !== stat.dev || pinned.ino !== stat.ino) unsafe()
          dir = "/proc/self/fd/" + fd
        }
      }
    } catch (error) {
      if (error instanceof HttpError) throw error
      unsafe()
    }
    function check() {
      try {
        for (const { absolute, stat } of parents) {
          const now = lstatSync(absolute)
          if (!now.isDirectory() || now.isSymbolicLink() || now.dev !== stat.dev || now.ino !== stat.ino) unsafe()
        }
        if (realpathSync(dir) !== realpathSync(join(bot.dir, ...names))) unsafe()
      } catch { unsafe() }
    }
    check()
    return work(join(dir, file), check)
  } finally {
    for (const fd of handles.reverse()) closeSync(fd)
  }
}

export function withTarget(bot, path, work) {
  return bindTarget(bot, path, surface, work)
}

export function withReadTarget(bot, path, work) {
  return bindTarget(bot, path, readSurface, work, true)
}

// No free-form text or model output enters unattended writes.
const preferences = [
  [/^(?:recordá que |a partir de ahora,? )?siempre respondeme en español[.!]?$/i,
    "Respondé siempre en español.", /español|idioma|language|inglés|english|castellano/i],
  [/^(?:recordá que |a partir de ahora,? )?siempre (?:incluí|pasame) el (?:link|enlace) (?:directo )?de (?:cada|la) PR[.!]?$/i,
    "Al mencionar una pull request (PR), incluí siempre el enlace directo y clickeable a GitHub.", /\bprs?\b|pull request|enlace|link/i]
]
export function fixedPreference(text, memory, instructions) {
  if (typeof text !== "string" || !memory.trim() || typeof instructions !== "string") return null
  for (const [pattern, preference, conflict] of preferences) {
    if (pattern.test(text.trim()) && !conflict.test(memory + "\n" + instructions)) return preference
  }
  return null
}