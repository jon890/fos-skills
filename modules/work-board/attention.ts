import { isExpired } from "../../skills/orch/scripts/core/questions.ts"
import { normalizeLines, stepRows } from "./wait-reasons.ts"
import { parseStepMark } from "./step-marks.ts"
import { byPriority } from "./priority.ts"
import { cloudNeedsLook, cloudMovedAt, longStuckText, prMovedAt } from "./pulls.ts"

// 사용자 결정 질문 형식(첫 줄 `결정:`, 줄 머리 `권장:`)이면 제목과 권장안을 꺼낸다. 아니면 null 이다.
// `결정:` 줄이 여럿이면(spec 인터뷰의 결정 블록 묶음) 첫 결정의 제목 뒤에 「외 N개」 를 붙이고 첫 권장안을 보인다.
export function decisionOf(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
  if (!lines[0] || !lines[0].startsWith("결정:")) return null
  const first = lines[0].slice("결정:".length).trim()
  return first ? decisionSummary(first, lines.slice(1)) : null
}

function decisionSummary(first: string, lines: string[]) {
  const recommend = lines.find((line) => line.startsWith("권장:"))
  const more = lines.filter((line) => line.startsWith("결정:")).length
  const title = more > 0 ? `${first} 외 ${more}개` : first
  return { title, recommend: recommend ? recommend.slice("권장:".length).trim() : null }
}

// 질문 원문은 답 대기 판정에 남겨 두고 창과 상태 줄에는 제목과 권장안만 넘긴다.
export function decisionQuestions(questions, run: string, open, now: number) {
  return (questions ?? []).flatMap(({ id, type, dispatch, repeats, text }) => {
    const decision = userDecision(text, now)
    if (!decision || open.some((card) => card.run === run && card.id === "decision-" + id)) return []
    return [
      {
        id,
        type,
        dispatch,
        repeats,
        ...decisionSummary(
          decision.title,
          decision.body.split(/\r?\n/).map((line) => line.trim()),
        ),
      },
    ]
  })
}

// decide 항목의 남은 결정 수. 항목마다 details 와 next 의 끝나지 않은 줄을 세고, 줄이 없는 항목은 1 로 센다
export function decideCount(items) {
  return items
    .filter((item) => item.status === "decide")
    .reduce((sum, item) => {
      const lines = [...normalizeLines(item.details), ...normalizeLines(item.next)].filter((line) => line.text.trim())
      return sum + (lines.length === 0 ? 1 : lines.filter((line) => !line.done).length)
    }, 0)
}

// ---- 항목 상태 확인 ----

// 제목 줄을 눌러 상태 확인 요청문을 채울 수 있는 항목. 진행 중과 대기 모두다
export function checkable(item) {
  return Boolean(item) && (item.status === "doing" || item.status === "wait")
}

export function directActions(items, open) {
  return [...items].sort(byPriority).flatMap((item) => {
    if (!checkable(item)) return []
    const step = parseStepMark(stepRows(item).find((row) => row.state === "now")?.text)
    if (step?.mark !== "ask" || open.some((entry) => entry.item === item.id && Number(entry.step) === step.number)) return []
    return [{ item, text: step.body }]
  })
}

export function blockedWork(prs, clouds, groupOf, now: number) {
  const failingPrs = prs.filter((pr) => groupOf(pr) === "fail")
  const lookClouds = (clouds?.sessions ?? []).filter((row) => cloudNeedsLook(row, prs) && !failingPrs.some((pr) => pr.number === row.pr))
  return {
    lookClouds,
    lines: [
      longStuckText(
        "막힌 PR",
        failingPrs.map((pr) => prMovedAt(pr, clouds)),
        now,
      ),
      longStuckText(
        "막힌 클라우드 작업",
        lookClouds.map((row) => cloudMovedAt(row, prs)),
        now,
      ),
    ],
  }
}

// 답을 기다리는 담당자 판정에는 내부 질문도 쓰지만 사용자에게는 결정 본문만 넘긴다.
export function userDecision(text: string, now: number) {
  const raw = text.trim()
  if (!raw.startsWith("결정:") || isExpired({ body: raw }, now / 1000)) return null
  const message = raw.slice("결정:".length).trimStart()
  const [heading] = message.split(/\r?\n/, 1)
  return heading ? { title: heading.trim(), body: message.slice(heading.length).trim() } : null
}

// 웹은 연속한 사용자 단계와 로그인 대기도 표시한다. 첫 자동 단계부터는 아직 차례가 아니다.
export function userSteps(steps: readonly { done: boolean; text: string; number: number }[], covered?: ReadonlySet<number | null>) {
  const actions: { kind: "blocker" | "decision"; body: string }[] = []
  for (const step of steps) {
    if (step.done) continue
    const mark = parseStepMark(step.text)
    const wait = mark?.mark === "wait" && mark.condition?.startsWith("사용자")
    if (mark?.mark !== "ask" && !wait) break
    if (!covered?.has(step.number)) actions.push({ kind: wait ? "blocker" : "decision", body: mark.body || mark.condition || "" })
  }
  return actions
}
