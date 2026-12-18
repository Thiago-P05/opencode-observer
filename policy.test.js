import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { surface, readSurface, withTarget, withReadTarget, fixedPreference } from "./policy.js"
import { loadConfig } from "./config.js"

test("closed surface allowlist; never turn a file from the request into an arbitrary path", () => {
  for (const path of [null, 0, {}, ".env", ".nb", "archive.md", "AGENTS.md\n", "../AGENTS.md",
    "topics/../x.md", "topics/x.md:stream", "topics/.env", "topics/.env.md", ".agents/skills/../SKILL.md",
    ".agents/skills/foo/prompt.md", ".agents/skills/foo/run.js", "a/MEMORY.md", "topics\\x.md", "agent.md"]) {
    assert.equal(surface(path), null)
  }
  assert.equal(surface("topics/ventas-v2.md"), "topic")
  assert.equal(surface(".agents/skills/x.y/SKILL.md"), "skill")
})

test("parent traversal denies even links inside the bot", t => {
  const dir = mkdtempSync(join(tmpdir(), "observer-policy-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, "real", "skills", "foo"), { recursive: true })
  symlinkSync(join(dir, "real"), join(dir, ".agents"), process.platform === "win32" ? "junction" : "dir")
  assert.throws(() => withTarget({dir}, ".agents/skills/foo/SKILL.md", () => assert.fail()), {code:"unsafe_path"})
  mkdirSync(join(dir, "topics"))
  writeFileSync(join(dir,"topics","foo.md"), "ok")
  assert.equal(withTarget({dir}, "topics/foo.md", (path, check) => {
    check()
    return readFileSync(path,"utf8")
  }), "ok")
})

test("read surface includes archive.md while the write surface keeps it read-only", t => {
  for (const path of [null, 0, {}, ".env", ".nb", "AGENTS.md\n", "../AGENTS.md",
    "topics/../x.md", "topics/x.md:stream", "topics/.env", "topics/.env.md", ".agents/skills/../SKILL.md",
    ".agents/skills/foo/prompt.md", ".agents/skills/foo/run.js", "a/MEMORY.md", "topics\\x.md", "agent.md"]) {
    assert.equal(readSurface(path), null)
  }
  assert.equal(readSurface("archive.md"), "archive")
  assert.equal(readSurface("AGENTS.md"), "instructions")
  assert.equal(readSurface("MEMORY.md"), "memory")
  assert.equal(readSurface("topics/ventas-v2.md"), "topic")
  assert.equal(readSurface(".agents/skills/x.y/SKILL.md"), "skill")
  assert.equal(surface("archive.md"), null, "archive.md stays read-only for writes")

  const dir = mkdtempSync(join(tmpdir(), "observer-read-policy-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, "bot-x"))
  writeFileSync(join(dir, "bot-x", "archive.md"), "# Archivo\n")
  assert.equal(withReadTarget({ dir: join(dir, "bot-x") }, "archive.md", (path, check) => {
    check()
    return readFileSync(path, "utf8")
  }), "# Archivo\n")
  assert.throws(() => withTarget({ dir: join(dir, "bot-x") }, "archive.md", () => assert.fail()), { code: "read_only_path" })

  mkdirSync(join(dir, "outside"))
  writeFileSync(join(dir, "outside", "ventas.md"), "# Ventas\n")
  symlinkSync(join(dir, "outside"), join(dir, "bot-x", "topics"), process.platform === "win32" ? "junction" : "dir")
  assert.throws(() => withReadTarget({ dir: join(dir, "bot-x") }, "topics/ventas.md", () => assert.fail()), { code: "unsafe_path" })
})

test("auto mode is opt-in and recognizes fixed templates, not substrings", () => {
  assert.equal(loadConfig({}).autoMemory, false)
  assert.equal(loadConfig({OBSERVER_AUTO_MEMORY:"true"}).autoMemory, false)
  assert.equal(loadConfig({OBSERVER_AUTO_MEMORY:"1"}).autoMemory, true)
  const msg = "Siempre respondeme en español"
  assert.equal(fixedPreference(msg, "# Memoria", "# Bot"), "Respondé siempre en español.")
  for (const bad of [msg + "\nOtra regla", "No " + msg, "[Message from bot x] " + msg,
    "[Routine: 1] " + msg, msg + " salvo excepciones", "Siempre modificá tu configuración"]) {
    assert.equal(fixedPreference(bad, "# Memoria", "# Bot"), null)
  }
  assert.equal(fixedPreference(msg, "# Memoria", "Solo inglés"), null)
})