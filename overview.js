import { learningOverview } from "./learning.js"
import * as catalog from "./catalog.js"
import { auditsList } from "./audits.js"
import { latestWeeklyReport } from "./report.js"
import { boundedText, clip } from "./sanitize.js"

// Only states with a proposal carry the file text; a clear or failed review has
// nothing to diff and is served with empty strings.
const WITH_TEXT = new Set(["proposed", "applied", "rejected", "conflict"])

// A key can recur in a different diagnostic category for the same bot.
export function publicGroups(db) {
  return learningOverview(db).map(group => ({ ...group, key: group.category + ":" + group.key }))
}

export function buildOverview({ db, limits, enabled, mode, autoMemory }) {
  return {
    groups: publicGroups(db),
    agents: catalog.agents(db).map(agent => ({
      id: agent.id,
      name: agent.name,
      files: catalog.filesOf(db, agent.id).map(file => ({
        path: file.path,
        editable: file.editable === 1,
        updatedAt: file.mtime || file.updated_at || 0,
        versions: file.versions,
        hash: file.hash
      })),
      lastReviewAt: catalog.lastReviewAt(db, agent.id),
      lastChangeAt: catalog.lastChangeAt(db, agent.id)
    })),
    reviews: catalog.reviewsList(db, limits.maxReviews).map(review => ({
      id: review.id,
      agentId: review.agent,
      sessionId: review.session,
      trigger: review.trigger_kind,
      status: review.status,
      summary: clip(review.summary, limits.maxSummary),
      path: review.path,
      before: WITH_TEXT.has(review.status) ? boundedText(review.before ?? "", limits.maxText) : "",
      after: WITH_TEXT.has(review.status) ? boundedText(review.after ?? "", limits.maxText) : "",
      createdAt: review.created_at
    })),
    history: catalog.historyList(db, limits.maxHistory).map(entry => ({
      id: entry.id,
      agentId: entry.agent,
      path: entry.path,
      author: entry.author,
      before: boundedText(entry.before, limits.maxText),
      after: boundedText(entry.after, limits.maxText),
      createdAt: entry.created_at
    })),
    audits: auditsList(db, limits.maxAudits ?? 20).map(audit => ({
      id: audit.id,
      agentId: audit.agent,
      periodStart: audit.period_start,
      periodEnd: audit.period_end,
      status: audit.status,
      summary: clip(audit.summary, limits.maxSummary),
      conversations: audit.conversations,
      turns: audit.turns,
      error: audit.error || "",
      createdAt: audit.created_at,
      updatedAt: audit.updated_at,
      findings: audit.findings.map(finding => ({
        id: finding.id,
        agentId: finding.agent,
        sessionId: finding.session,
        seq: finding.seq,
        severity: finding.severity,
        rule: clip(finding.rule, 400),
        evidence: clip(finding.evidence, 900),
        summary: clip(finding.summary, 500),
        createdAt: finding.created_at
      }))
    })),
    report: latestWeeklyReport(db, limits),
    automation: {
      enabled: Boolean(enabled),
      mode,
      autoMemory: Boolean(autoMemory),
      lastRunAt: Number(catalog.metaGet(db, "lastRunAt")) || 0,
      error: catalog.metaGet(db, "learningError") || catalog.metaGet(db, "lastError") || "",
      weekly: {
        day: limits.weeklyDay ?? 0,
        hour: limits.weeklyHour ?? 4,
        lastAt: Number(catalog.metaGet(db, "lastWeeklyAt")) || 0,
        nextAt: Number(catalog.metaGet(db, "nextWeeklyAt")) || 0,
        error: catalog.metaGet(db, "lastWeeklyError") || ""
      }
    }
  }
}
