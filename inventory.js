import { looksSecret } from "./sanitize.js"
import { closeSync, constants, lstatSync, openSync, readSync, readdirSync, realpathSync, fstatSync } from "node:fs"
import { createHash } from "node:crypto"
import { join, sep } from "node:path"
import { LIMITS } from "./config.js"

// A bot directory: "bot-carlos", "bot-maria-lopez". The Observer itself is never a
// subject, so its own memory cannot be rewritten by a review.
const BOT = /^bot-[a-z0-9][a-z0-9._-]{0,62}$/
const TOPIC = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.md$/
const SKILL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

const OBSERVER = "bot-observer"

// A watched file is knowledge only. Code, credentials, conversations and any other
// file a bot happens to keep are out of scope by construction: this is an allowlist,
// not a denylist.
const ROOT_FILES = [
  { path: "MEMORY.md", kind: "memory", editable: true },
  { path: "AGENTS.md", kind: "instructions", editable: false },
  { path: "archive.md", kind: "archive", editable: false }
]

function inside(root, target) {
  if (target === root) return true
  return target.startsWith(root.endsWith(sep) ? root : root + sep)
}

function realDirectory(path) {
  try {
    const stat = lstatSync(path)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null
    return realpathSync(path)
  } catch {
    return null
  }
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex")
}

export function displayName(id) {
  return id
    .replace(/^bot-/, "")
    .split(/[-_.]+/)
    .filter(Boolean)
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ")
}

// Only real directories directly under the bots root, matching bot-*, excluding the
// Observer. A symlink is skipped even when it points inside, so a link swap cannot
// move the watched tree after the inventory was taken.
export function discoverBots(botsRoot, limits = LIMITS) {
  const realRoot = realDirectory(botsRoot)
  if (!realRoot) return []
  let entries
  try {
    entries = readdirSync(botsRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const bots = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    if (!BOT.test(entry.name) || entry.name === OBSERVER) continue
    const dir = join(botsRoot, entry.name)
    const real = realDirectory(dir)
    if (!real || !inside(realRoot, real)) continue
    bots.push({ id: entry.name, name: displayName(entry.name), dir })
    if (bots.length >= limits.maxBots) break
  }
  return bots.sort((a, b) => a.id.localeCompare(b.id))
}

// Reads one file only if it is a regular file, is not a symlink and resolves inside
// its own bot directory. The content is read twice around the stat so a write racing
// the scanner is retried by the next tick instead of being recorded half written.
export function readWatchedFile(abs, realBot, limits = LIMITS) {
  let before
  try {
    before = lstatSync(abs)
  } catch {
    return null
  }
  if (before.nlink !== 1 || !before.isFile() || before.isSymbolicLink()) return null
  let real
  try {
    real = realpathSync(abs)
  } catch {
    return null
  }
  if (!inside(realBot, real)) return null
  const size = before.size
  if (size > limits.maxReadBytes) {
    return { hash: "skipped", size, mtime: Math.round(before.mtimeMs), text: null, oversized: true }
  }
  let fd
  try {
    fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const buffer = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const read = readSync(fd, buffer, offset, size - offset, offset)
      if (read <= 0) break
      offset += read
    }
    if (offset !== size) return null
    const after = fstatSync(fd)
    if (after.ino !== before.ino || after.dev !== before.dev || after.nlink !== 1 || after.size !== size || after.mtimeMs !== before.mtimeMs) return null
    const text = size <= limits.maxSnapshotBytes ? buffer.toString("utf8") : null
    return {
      hash: sha256(buffer),
      size,
      mtime: Math.round(before.mtimeMs),
      text: looksSecret(text) ? null : text,
      oversized: size > limits.maxSnapshotBytes
    }
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function listTopics(botDir, realBot, limits) {
  const dir = join(botDir, "topics")
  if (!realDirectory(dir)) return []
  if (!inside(realBot, realpathSync(dir))) return []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter(entry => entry.isFile() && !entry.isSymbolicLink() && TOPIC.test(entry.name))
    .map(entry => entry.name)
    .sort()
    .slice(0, limits.maxTopics)
    .map(name => ({ path: "topics/" + name, kind: "topic", editable: false }))
}

function listSkills(botDir, realBot, limits) {
  const dir = join(botDir, ".agents", "skills")
  if (!realDirectory(join(botDir, ".agents")) || !realDirectory(dir)) return []
  if (!inside(realBot, realpathSync(dir))) return []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && SKILL.test(entry.name))
    .map(entry => entry.name)
    .sort()
    .slice(0, limits.maxSkills)
    .map(name => ({ path: ".agents/skills/" + name + "/SKILL.md", kind: "skill", editable: false }))
}

// The complete inventory of one bot: the three root documents, one level of topics
// and one level of bot skills. Nothing else is ever read.
export function scanBotFiles(botDir, limits = LIMITS) {
  const realBot = realDirectory(botDir)
  // null, not []: the caller must distinguish "no knowledge files" from "the
  // directory could not be read", or a transient error would look like a deletion.
  if (!realBot) return null
  const candidates = [...ROOT_FILES, ...listTopics(botDir, realBot, limits), ...listSkills(botDir, realBot, limits)]
  const files = []
  for (const candidate of candidates) {
    if (files.length >= limits.maxFilesPerBot) break
    const file = readWatchedFile(join(botDir, candidate.path), realBot, limits)
    if (!file) continue
    files.push({ ...candidate, ...file, editable: candidate.kind !== "archive" && typeof file.text === "string" && file.size <= limits.maxMemoryBytes && !!file.text.trim() })
  }
  return files
}

// The only target of automatic memory proposals. Returns "" when it does not exist yet
// and null when it must not be touched (symlink, directory, too large).
export function readMemory(botDir, limits = LIMITS) {
  const realBot = realDirectory(botDir)
  if (!realBot) return null
  const path = join(botDir, "MEMORY.md")
  let stat
  try {
    stat = lstatSync(path)
  } catch (error) {
    if (error.code === "ENOENT") return ""
    return null
  }
  if (stat.nlink !== 1 || !stat.isFile() || stat.isSymbolicLink()) return null
  if (stat.size > limits.maxMemoryBytes) return null
  try {
    if (!inside(realBot, realpathSync(path))) return null
    const file = readWatchedFile(path, realBot, { ...limits, maxSnapshotBytes: limits.maxMemoryBytes })
    return file && typeof file.text === "string" ? file.text : null
  } catch {
    return null
  }
}
