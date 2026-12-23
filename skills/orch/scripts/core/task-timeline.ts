// 작업 하나의 처리 로그(model-measurement 스펙 REQ8). 기록에 남은 시각을 단계마다 한 줄로 바꿔 시각순으로 낸다.
// 단계: 띄우기(첫 dispatch), 다시 띄우기(같은 후보), 모델 교체(다른 후보), 질문과 답, 리뷰 회차, CI 실행, 준비됨, 머지 또는 닫힘.
// 기록이 없는 단계는 나오지 않는다. 시각이 같으면 위 단계 순서를 따른다.
// 진행 중인 작업은 호출하는 쪽이 띄우기 이력과 메일함으로 같은 꼴(events)을 만들어 넘긴다.
import { sameWorker } from "./model-names.ts"
import { workerOf, type Worker } from "./routing-candidates.ts"

export type Step = { at: string; kind: "launch" | "relaunch" | "model-change" | "question" | "answer" | "review" | "ci" | "ready" | "merged" | "closed"; text: string }
type TimelineRecord = {
  merged_at?: string | null
  closed_at?: string | null
  dispatches: Array<{
    dispatch: string
    at: string
    agent?: string | null
    model?: string | null
    effort?: string | null
    effective?: { agent?: string | null; model?: string | null; effort?: string | null } | null
  }>
  reviews?: Array<{ source: string; at: string }> | null
  events?: { ready_at?: string | null; questions?: Array<{ at: string; answered_at: string | null }> | null; ci?: Array<{ at: string; conclusion: string | null }> | null } | null
}

const ORDER: Step["kind"][] = ["launch", "relaunch", "model-change", "question", "answer", "review", "ci", "ready", "merged", "closed"]
const label = (w: Worker) => [w.agent, w.model, w.effort].filter(Boolean).join(" ") || "모델 모름"
const valid = (at: string | null | undefined): at is string => typeof at === "string" && Number.isFinite(Date.parse(at))

export function timeline(record: TimelineRecord): Step[] {
  const steps: Step[] = []
  const dispatches = [...record.dispatches].filter((d) => valid(d.at)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  let previous: Worker | null = null
  for (const d of dispatches) {
    const w = workerOf(d)
    if (!previous) steps.push({ at: d.at, kind: "launch", text: `띄우기 ${label(w)}` })
    else if (sameWorker(previous, w)) steps.push({ at: d.at, kind: "relaunch", text: `다시 띄우기 ${label(w)}` })
    else steps.push({ at: d.at, kind: "model-change", text: `모델 교체 ${label(previous)} → ${label(w)}` })
    previous = w
  }
  for (const q of record.events?.questions ?? []) {
    if (valid(q.at)) steps.push({ at: q.at, kind: "question", text: "질문" })
    if (valid(q.answered_at)) steps.push({ at: q.answered_at, kind: "answer", text: "답" })
  }
  ;(record.reviews ?? []).filter((r) => valid(r.at)).forEach((r, i) => steps.push({ at: r.at, kind: "review", text: `리뷰 ${i + 1}회차 (${r.source})` }))
  for (const run of record.events?.ci ?? []) if (valid(run.at)) steps.push({ at: run.at, kind: "ci", text: `CI ${run.conclusion ?? "진행 중"}` })
  if (valid(record.events?.ready_at)) steps.push({ at: record.events!.ready_at!, kind: "ready", text: "준비됨" })
  if (valid(record.merged_at)) steps.push({ at: record.merged_at, kind: "merged", text: "머지" })
  else if (valid(record.closed_at)) steps.push({ at: record.closed_at, kind: "closed", text: "닫힘" })
  return steps.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))
}
