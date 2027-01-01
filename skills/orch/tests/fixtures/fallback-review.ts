import type { ReviewEvidence, ReviewTrust } from "../../scripts/core/fallback-review.ts"

const source = { workflow: 12, path: ".github/workflows/review.yml", blob: "b".repeat(40), tool: "d".repeat(40) }
export const trust: ReviewTrust = { ...source, repository: "github.com/owner/repo", repoId: 10, publisher: 11, codex: 13, required: ["CI"], events: ["pull_request", "workflow_dispatch"] }

export function evidence(pr = 1, head = "a".repeat(40), branch = "feat-1"): ReviewEvidence {
  const scope = { pr, head, repoId: 10, ancestor: "c".repeat(40) }
  const latest = { run: 41, attempt: 2 }
  const base = "e".repeat(40)
  const input = "changes"
  const body = "<!-- codex-review-state:v1 " + JSON.stringify({ code_review: { status: "completed", commit_sha: head } }) + " -->"
  return {
    version: 1,
    current: { ...scope, base, branch, baseBranch: "main", headRepoId: 10 },
    complete: true,
    labels: [],
    files: [],
    requiredChecks: [{ name: "CI", head, conclusion: "SUCCESS" }],
    blockingFindings: 0,
    unresolvedThreads: 0,
    after: { ...scope, ...latest, base, baseBranch: "main" },
    latest: { ...latest },
    attempts: [
      {
        ...latest,
        ...scope,
        ...source,
        event: "pull_request",
        headRepoId: 10,
        status: "success",
        prepared: { ...latest, ...scope, base, input, count: 2 },
        parts: [
          { ...latest, index: 1, input, result: "completed" },
          { ...latest, index: 2, input, result: "usage_exhausted" },
        ],
        published: { ...latest, result: "usage_exhausted", checkId: 19, requestId: 27 },
      },
    ],
    check: { id: 19, app: 11, head, name: "claude-review-quota", conclusion: "neutral", externalId: "claude-review-quota:v1:" + pr, url: "https://github.com/owner/repo/actions/runs/41/attempts/2" },
    request: {
      ...scope,
      id: 27,
      author: "github-actions[bot]",
      publisher: 11,
      body: "@codex review\n<!-- orch-bot-review-request:" + head + " -->",
      state: "confirmed",
      before: { sequence: 7, task: 6, completedHead: null },
      created: 100,
      changes: [{ sequence: 8, commentId: 57, app: 13, author: "chatgpt-codex-connector[bot]", task: 8, requestId: 27, started: 101, body, scope: { ...scope } }],
    },
  }
}

export function skippedRetry(e: ReviewEvidence): ReviewEvidence {
  const retry = structuredClone(e.attempts[0])
  const previous = e.latest
  e.latest = { run: previous.run, attempt: previous.attempt + 1 }
  Object.assign(e.after, e.latest)
  Object.assign(retry, e.latest)
  Object.assign(retry.prepared, e.latest, { count: 0 })
  retry.parts = []
  retry.published = { ...e.latest, result: "skipped", previous }
  e.attempts.unshift(retry)
  return e
}
