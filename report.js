import * as catalog from "./catalog.js"
import { learningOverview } from "./learning.js"
import { looksSecret } from "./sanitize.js"

const SENSITIVE = /bearer\s|(?:token|password|contraseña|secret|api[_-]?key)\s*[:=]|sk-[\w-]{10}|gh[pousr]_|github_pat_|-----BEGIN|[\w/+_-]{48,}|[\w.+-]+@[\w.-]+\.\w+/i

function stamp(ms) {
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC"
}

function oneLine(value, max) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max)
}

// Learning groups and intervention summaries come from model output and stored
// data; they are untrusted text, so they are collapsed to one line and redacted
// if they look like a credential before entering the report.
function safeLine(value, max) {
  if (typeof value !== "string") return ""
  if (looksSecret(value) || SENSITIVE.test(value)) return "[redactado]"
  return oneLine(value.replace(/[<>]/g, ""), max)
}

// Builds the latest weekly report from audits, reviews and history. It is
// deterministic and read-only: the same data always produces the same report.
export function latestWeeklyReport(db, limits = {}) {
  const latest = db.prepare("SELECT max(period_end) AS p FROM audits WHERE status IN ('clear','flagged','failed')").get()?.p
  if (!latest) return null
  const audits = db.prepare("SELECT * FROM audits WHERE period_end=? ORDER BY agent").all(latest)
  if (!audits.length) return null
  const periodStart = Math.min(...audits.map(audit => audit.period_start))
  const names = new Map(catalog.agents(db).map(agent => [agent.id, agent.name]))
  const lines = []
  lines.push("# Informe semanal de Observer")
  lines.push("")
  lines.push("Período analizado: " + stamp(periodStart) + " — " + stamp(latest))
  lines.push("")
  lines.push("## Qué analicé")
  let totalConversations = 0, totalTurns = 0, totalFindings = 0
  for (const audit of audits) {
    const findings = db.prepare("SELECT * FROM findings WHERE audit=? ORDER BY rowid").all(audit.id)
    totalConversations += audit.conversations
    totalTurns += audit.turns
    totalFindings += findings.length
    const label = safeLine(names.get(audit.agent) || audit.agent, 80)
    const outcome = audit.status === "failed" ? "análisis fallido (" + safeLine(audit.error || "error", 60) + ")"
      : audit.status === "clear" ? "sin incumplimientos verificables"
      : findings.length + (findings.length === 1 ? " posible incumplimiento" : " posibles incumplimientos")
    lines.push("- **" + label + "** (`" + safeLine(audit.agent, 80) + "`): " + audit.conversations + (audit.conversations === 1 ? " conversación" : " conversaciones") + ", " + audit.turns + " turnos analizados. Resultado: " + outcome + ".")
  }
  lines.push("")
  lines.push("Total: " + totalConversations + " conversaciones, " + totalTurns + " turnos, " + totalFindings + " hallazgos.")
  lines.push("")
  lines.push("## Decisiones del Observer")
  lines.push("")
  lines.push("### Hallazgos semanales")
  if (totalFindings === 0) lines.push("No se registraron incumplimientos verificables en este período.")
  for (const audit of audits) {
    const findings = db.prepare("SELECT * FROM findings WHERE audit=? ORDER BY rowid").all(audit.id)
    const label = safeLine(names.get(audit.agent) || audit.agent, 80)
    for (const finding of findings) {
      lines.push("- **" + label + "** · severidad " + safeLine(finding.severity, 16) + " · " + safeLine(finding.summary, 220))
      if (finding.rule) lines.push("  - Regla: " + safeLine(finding.rule, 240))
      if (finding.evidence) lines.push("  - Evidencia: " + safeLine(finding.evidence, 300))
      if (finding.session) lines.push("  - Origen: sesión `" + safeLine(finding.session, 80) + "`" + (Number.isInteger(finding.seq) ? ", turno " + finding.seq : ""))
    }
  }
  lines.push("")
  lines.push("### Aprendizajes agrupados")
  let groups = []
  try { groups = learningOverview(db) } catch { groups = [] }
  if (!groups.length) lines.push("No hay grupos de aprendizaje registrados.")
  else {
    lines.push("Los grupos son hipótesis sobre una muestra; los resultados de las intervenciones no se midieron.")
    for (const group of groups.slice(0, 20)) {
      const label = names.get(group.agentId) || group.agentId
      lines.push("- **" + safeLine(label, 80) + "** · categoría " + safeLine(group.category, 32) + " · clave " +
        safeLine(group.key, 64) + " · " + group.count + (group.count === 1 ? " recurrencia" : " recurrencias") +
        " · " + safeLine(group.summary, 220))
      lines.push("  - Hipótesis: " + safeLine(group.rootCause, 220) + " · confianza " +
        (Number.isFinite(Number(group.confidence)) ? Number(group.confidence).toFixed(2) : "0.00") +
        " · componente " + safeLine(group.component, 80))
      lines.push("  - Intervención recomendada: " + safeLine(group.recommendation, 220) + " · resultado medido: no")
    }
    if (groups.length > 20) lines.push("- … y " + (groups.length - 20) + " grupos más.")
  }
  lines.push("")
  const reviews = db.prepare("SELECT * FROM reviews WHERE created_at>=? AND created_at<=? ORDER BY created_at DESC").all(periodStart, latest)
  lines.push("### Revisiones y propuestas")
  if (!reviews.length) lines.push("No hubo revisiones en el período.")
  else {
    const counts = {}
    for (const review of reviews) counts[review.status] = (counts[review.status] || 0) + 1
    lines.push("Se registraron " + reviews.length + " revisiones: " + Object.entries(counts).map(([k, v]) => k + " " + v).join(", ") + ".")
    for (const review of reviews.slice(0, 30)) {
      lines.push("- " + stamp(review.created_at) + " · " + safeLine(names.get(review.agent) || review.agent || "sin agente", 80) + " · disparador " + safeLine(review.trigger_kind, 32) + " · estado " + safeLine(review.status, 32) + (review.summary ? " · " + safeLine(review.summary, 220) : ""))
    }
    if (reviews.length > 30) lines.push("- … y " + (reviews.length - 30) + " revisiones más.")
  }
  lines.push("")
  lines.push("## Cambios aplicados")
  const changes = db.prepare("SELECT * FROM history WHERE created_at>=? AND created_at<=? AND kind!='initial' ORDER BY created_at DESC, rowid DESC").all(periodStart, latest)
  if (!changes.length) lines.push("No se registraron cambios en archivos de conocimiento en el período.")
  else {
    lines.push("Observer no modifica archivos por su cuenta: solo registra cambios y aplica los que se aprueban o revierten desde el panel.")
    for (const entry of changes.slice(0, 40)) {
      const author = entry.author === "approval" ? "aprobado mediante Observer"
        : entry.author === "revert" ? "reversión mediante Observer"
        : entry.author === "automatic" ? "aplicado automáticamente mediante Observer"
        : "cambio externo detectado"
      const before = entry.before?.length ?? 0, after = entry.after?.length ?? 0
      lines.push("- " + stamp(entry.created_at) + " · " + safeLine(names.get(entry.agent) || entry.agent, 80) + " · `" + safeLine(entry.path, 120) + "` · " + author + " · " + before + " → " + after + " caracteres (" + safeLine(entry.kind, 24) + ")")
    }
    if (changes.length > 40) lines.push("- … y " + (changes.length - 40) + " cambios más.")
  }
  let markdown = lines.join("\n")
  const limit = Math.min(16_000, limits.maxReportText ?? 16_000)
  if (markdown.length > limit) markdown = markdown.slice(0, limit - 1) + "…"
  return { periodStart, periodEnd: latest, generatedAt: latest, markdown }
}
