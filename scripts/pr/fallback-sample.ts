import assert from "node:assert/strict"
import { evidence, trust } from "../../skills/orch/tests/fixtures/fallback-review.ts"
import { RequestStore, type Snapshot, type History } from "./fallback-request.ts"

export function sample(head?: string, pr = 1) {
  const e = evidence(pr, head)
  const { before, changes, state: _, ...raw } = e.request!
  const comment = { ...raw, kind: "request" as const }
  delete e.request
  delete e.attempts[0].published.requestId
  const s: Snapshot = {
    storage: "available",
    comments: [],
    before,
    movement: 4,
    input: {
      pr: { number: pr, head: e.current.head, branch: e.current.branch, base: "main", repository: trust.repository },
      trust: structuredClone(trust),
      evidence: e,
      threads: [],
      plan: [1, 2].map((number) => ({ number, threads: [] })),
      executions: [
        { ...e.latest, index: 1, input: "changes", outcome: "success", finalError: null, output: JSON.stringify({ complete: true, summary: "정상", findings: [], previous: [] }) },
        { ...e.latest, index: 2, input: "changes", outcome: "failure", finalError: { code: "usage_exhausted" }, output: "" },
      ],
    },
  }
  const history: History = { last: 8, changes }
  const store = new RequestStore()
  const scope = e.current
  const lease = store.lock(scope)!
  const receipt = { ...e.latest, scope: structuredClone(changes[0].scope), id: comment.id, created: comment.created }
  return { store, scope, lease, s, comment, receipt, history }
}

export function sent(pr = 1) {
  const x = sample(undefined, pr)
  const { store, lease, s, comment, receipt } = x
  assert.ok(store.reserve(s, lease))
  const post = store.send(s, lease)
  assert.equal(post?.body, comment.body)
  assert.equal(post?.run, receipt.run)
  assert.equal(store.send(s, lease), null)
  s.comments.push(comment)
  return x
}

export function confirmed(pr = 1) {
  const x = sent(pr)
  assert.ok(x.store.confirm(x.s, x.lease, x.receipt))
  x.s.input.evidence.attempts[0].published.requestId = x.receipt.id
  return x
}
