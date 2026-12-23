// 작업 하나의 처리 로그(model-measurement 스펙 REQ8).
import assert from "node:assert/strict"
import { test } from "node:test"
import { timeline } from "./task-timeline.ts"

const opus = { agent: "claude", model: "claude-opus-5-5", effort: "medium" }
const sol = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }

test("띄우기, 질문과 답, 리뷰, CI, 모델 교체, 준비됨, 머지를 시각순으로 펼친다", () => {
  const steps = timeline({
    merged_at: "2026-12-10T12:00:00Z",
    dispatches: [
      { dispatch: "b", at: "2026-12-10T10:00:00Z", effective: sol },
      { dispatch: "a", at: "2026-12-10T08:00:00Z", effective: opus },
    ],
    reviews: [{ source: "review-bot", at: "2026-12-10T09:30:00Z" }],
    events: { ready_at: "2026-12-10T11:00:00Z", questions: [{ at: "2026-12-10T08:30:00Z", answered_at: "2026-12-10T08:40:00Z" }], ci: [{ at: "2026-12-10T09:00:00Z", conclusion: "failure" }] },
  })
  assert.deepEqual(
    steps.map((s) => s.kind),
    ["launch", "question", "answer", "ci", "review", "model-change", "ready", "merged"],
  )
  assert.match(steps[5].text, /claude-opus-5-5.*→.*gpt-6.2-sol/)
  assert.match(steps[4].text, /리뷰 1회차/)
})

test("기록이 없는 단계는 나오지 않고 같은 후보로 다시 띄우면 다시 띄우기다", () => {
  const steps = timeline({
    dispatches: [
      { dispatch: "a", at: "2026-12-10T08:00:00Z", effective: opus },
      { dispatch: "b", at: "2026-12-10T09:00:00Z", effective: { ...opus, model: "opus" } },
    ],
    events: null,
  })
  assert.deepEqual(
    steps.map((s) => s.kind),
    ["launch", "relaunch"],
  )
})
