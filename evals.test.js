import test from "node:test"
import a from "node:assert/strict"
import { normalizeCases, deterministicVerdict, aggregateMetrics } from "./evals.js"

function validCase(overrides = {}) {
  return {
    kind: "target", prompt: "Pasame la PR 82", tools: ["read"], successCondition: "Incluye el enlace",
    verification: "deterministic", check: { type: "output_contains", value: "pull/82" }, ...overrides,
  }
}

test("eval cases require 3 target, 1-2 regression and safe deterministic checks", () => {
  const cases = normalizeCases({ cases: [validCase(), validCase({ prompt: "Otra PR" }), validCase({ prompt: "Tercera PR" }), validCase({ kind: "regression", prompt: "Otra tarea", check: { type: "output_not_contains", value: "pull/" } })] })
  a.equal(cases.length, 4)
  a.equal(cases.filter(c => c.kind === "target").length, 3)
  a.equal(cases.filter(c => c.kind === "regression").length, 1)
  a.equal(cases[0].check.type, "output_contains")
  a.throws(() => normalizeCases({ cases: [validCase(), validCase(), validCase()] }))
  a.throws(() => normalizeCases({ cases: [validCase(), validCase(), validCase(), validCase({ kind: "regression", prompt: "r" }), validCase({ kind: "regression", prompt: "r2" }), validCase({ kind: "regression", prompt: "r3" })] }))
  a.throws(() => normalizeCases({ cases: [validCase({ tools: ["shell"] }), validCase(), validCase(), validCase({ kind: "regression", prompt: "r" })] }))
  a.throws(() => normalizeCases({ cases: [validCase({ check: { type: "output_matches_regex", pattern: "(" } }), validCase(), validCase(), validCase({ kind: "regression", prompt: "r" })] }))
  const judged = normalizeCases({ cases: [validCase({ verification: "judge", check: undefined }), validCase({ verification: "judge", check: undefined }), validCase({ verification: "judge", check: undefined }), validCase({ kind: "regression", prompt: "r", verification: "judge", check: undefined })] })
  a.equal(judged[0].verification, "judge")
  a.equal(judged[3].rubric, "Incluye el enlace")
})

test("deterministic verifier checks contains, absent and regex", () => {
  a.deepEqual(deterministicVerdict({ type: "output_contains", value: "pull/82" }, "Mirá https://github.com/x/pull/82"), { passed: true, reason: "output_contains" })
  a.equal(deterministicVerdict({ type: "output_contains", value: "pull/82" }, "sin enlace").passed, false)
  a.equal(deterministicVerdict({ type: "output_not_contains", value: "error" }, "todo bien").passed, true)
  a.equal(deterministicVerdict({ type: "output_matches_regex", pattern: "pull/[0-9]+" }, "PR pull/82").passed, false)
})

test("errored runs are excluded from eval metrics", () => {
  const cases = [{ id: "t1", kind: "target" }, { id: "t2", kind: "target" }, { id: "t3", kind: "target" }, { id: "r1", kind: "regression" }]
  const runs = []
  for (const id of ["t1", "t2", "t3"]) for (const version of ["baseline", "candidate"]) for (let trial = 1; trial <= 3; trial++) runs.push({ case_id: id, version, trial, passed: 1, error: "" })
  runs[0] = { ...runs[0], passed: 0, error: "review_timeout" }
  runs.push({ case_id: "r1", version: "baseline", trial: 1, passed: 0, error: "invalid_agent_result" })
  const m = aggregateMetrics(cases, runs)
  a.equal(m.baseline.target.trials, 8)
  a.equal(m.baseline.target.pass1, 100)
  a.equal(m.baseline.regression.trials, 0)
  a.equal(m.baseline.regression.pass1, null)
})

test("Pass^1 and Pass^3 aggregate per kind and version", () => {
  const cases = [
    { id: "t1", kind: "target" }, { id: "t2", kind: "target" }, { id: "t3", kind: "target" }, { id: "r1", kind: "regression" },
  ]
  const runs = []
  const set = (caseId, version, outcome, trial) => runs.push({ case_id: caseId, version, trial, passed: outcome ? 1 : 0 })
  set("t1", "baseline", false, 1); set("t1", "baseline", false, 2); set("t1", "baseline", false, 3)
  set("t2", "baseline", false, 1); set("t2", "baseline", true, 2); set("t2", "baseline", false, 3)
  set("t3", "baseline", true, 1); set("t3", "baseline", false, 2); set("t3", "baseline", false, 3)
  for (const id of ["t1", "t2", "t3"]) for (let trial = 1; trial <= 3; trial++) set(id, "candidate", true, trial)
  for (let trial = 1; trial <= 3; trial++) { set("r1", "baseline", true, trial); set("r1", "candidate", true, trial) }
  const m = aggregateMetrics(cases, runs)
  a.equal(m.baseline.target.trials, 9)
  a.equal(m.baseline.target.pass1, 22.2)
  a.equal(m.baseline.target.pass3, 0)
  a.equal(m.candidate.target.pass1, 100)
  a.equal(m.candidate.target.pass3, 100)
  a.equal(m.delta.targetPass1, 77.8)
  a.equal(m.delta.targetPass3, 100)
  a.equal(m.candidate.regression.pass3, 100)
})