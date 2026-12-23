// 보드 항목의 단계 줄과 대기 사유. 보드 창(register.js)과 orch 의 세션 마무리(skills/orch/scripts/session/report.ts)가 같은 판정을 쓴다.
// 훅이 불러오므로 Node 내장 모듈을 불러오지 않는다.
import { STEP, hideEventTag, parseEventTag, stageTag } from "./event-tags.js"
import { parseStepMark } from "./step-marks.js"
import { hiddenStageLine, prRowsOf, rowMerged, rowText } from "../../../modules/work-board/pr-rows.ts"

const DONE_MARKS = ["✓", "[x]", "[X]"]
const LEAD_MARK = /^\s*(✓|\[[xX ]\]|▶|◇)\s*/

// 옛 문자열의 앞 표시를 떼고 객체의 done 값은 그대로 쓴다.
function normalizeLine(line) {
  const object = line && typeof line === "object"
  const text = object ? String(line.text || "") : String(line)
  const mark = LEAD_MARK.exec(text)
  return { text: text.replace(LEAD_MARK, ""), done: object ? line.done === true : Boolean(mark && DONE_MARKS.includes(mark[1])) }
}

export function normalizeLines(value) {
  return (Array.isArray(value) ? value : String(value || "").split("\n")).map(normalizeLine)
}

// 단계 줄이면 { number, done } 을, 아니면 null 을 돌려준다.
export function parseStep(line) {
  const normalized = normalizeLine(line)
  const match = STEP.exec(normalized.text)
  return match ? { number: Number(match[2]), done: normalized.done } : null
}

// 줄 가운데 단계 줄을 세어 「끝낸/전체」 문자열로 돌려준다. 단계가 없으면 null
export function stepProgress(lines) {
  if (!Array.isArray(lines)) return null
  const steps = lines.map(parseStep).filter(Boolean)
  if (steps.length === 0) return null
  return steps.filter((step) => step.done).length + "/" + steps.length
}

export function stepBody(text) {
  return String(text).replace(LEAD_MARK, "")
}

// stepRows 의 줄에 사건 꼬리표를 떼기 전 글(raw)을 붙인 것. 외부 대기 판정이 꼬리표를 본다
function stepRowsWithRaw(item) {
  const shown = (lines) => lines.filter((line) => !hiddenStageLine(item, line.text.trim(), line.done))
  const details = shown(normalizeLines(item.details))
  const counted = stepProgress(details) ? "details" : "next"
  const checked = new Set((Array.isArray(item.checks) ? item.checks : []).map((one) => one && one.step))
  const rows = [...details.map((line) => ({ ...line, from: "details" })), ...shown(normalizeLines(item.next)).map((line) => ({ ...line, from: "next" }))]
    .filter((row) => row.text.trim())
    .map((row) => {
      const text = row.text.trim()
      const parsed = parseStep(text)
      const step = Boolean(parsed)
      const check = !row.done && row.from === counted && parsed !== null && checked.has(parsed.number)
      return { text: hideEventTag(text), state: row.done ? "done" : step ? "todo" : "note", step, counted: row.from === counted, ...(check ? { check } : {}), raw: text }
    })
  let current = rows.findIndex((row) => row.state === "todo" && row.counted)
  if (current < 0) current = rows.findIndex((row) => row.state === "todo")
  if (current < 0 && !rows.some((row) => row.step)) current = rows.findIndex((row) => row.state === "note")
  return rows.map((row, i) => (i === current ? { ...row, state: "now" } : row))
}

// 항목의 details 와 next 를 줄마다 나눠 상태를 붙인다. 빈 줄은 뺀다
// state: done(끝낸 줄), now(지금 단계), todo(남은 단계), note(번호 없는 참고 줄)
// step 은 단계 줄인지, counted 는 진행률을 세는 쪽(details 에 단계가 있으면 details, 아니면 next)의 줄인지다
// check 는 세는 쪽의 끝나지 않은 단계에 배포 뒤 확인(항목의 checks 칸)이 붙었을 때만 true 로 둔다
// 지금 단계는 세는 쪽의 끝나지 않은 첫 단계다
// 거기 없으면 다른 쪽의 끝나지 않은 첫 단계, 단계 줄이 하나도 없으면 첫 참고 줄을 지금 단계로 둔다
// 단계가 모두 끝났으면 지금 단계는 없다
// PR 줄이 있는 항목은 구현 이후 자동 단계 줄을 뺀다. 그 진행은 PR 줄이 보인다(prRowLines). PR 줄이 모두 머지된 뒤 끝나지 않은 기능 verify, docs-consolidate 줄은 보인다
export function stepRows(item) {
  return stepRowsWithRaw(item).map(({ raw: _raw, ...row }) => row)
}

// 끝나지 않은 PR 줄의 글. 상태 확인 요청문과 대기 사유, 압축 뒤 복원 목록이 단계 줄과 함께 쓴다
export function openPrRowTexts(item) {
  return prRowsOf(item)
    .filter((row) => !rowMerged(row))
    .map(rowText)
}

// 대기 사유로 보는 줄. 끝나지 않은 단계와, 끝나지 않은 참고 줄 가운데 기다림을 적은 줄이다
const WAIT_WORDS = /대기|기다|회신/
const waitRow = (row) => row.state === "now" || row.state === "todo" || (row.state === "note" && WAIT_WORDS.test(row.text))
export function waitReasons(item) {
  return [
    ...stepRows(item)
      .filter(waitRow)
      .map((row) => stepBody(row.text)),
    ...openPrRowTexts(item),
  ]
}

// 외부 대기. waitReasons 의 후보 줄 가운데 다른 사람의 답, 외부 회신, 배포를 기다리는 줄만 고른다(docs/features/orch/coordinator-session-wrapup/design.md 「보고 자료」).
//   - 사건 꼬리표나 사건 표시가 deploy, release 인 단계(배포 대기)
//   - [wait: <조건>] 이나 [wait] 단계는 조건(없으면 본문)에 외부 낱말이 있을 때
//   - 표시 없는 옛 줄은 기다림 낱말과 외부 낱말이 함께 적혔을 때
//   - PR 줄은 기다림 칸(wait, wait-note)에 외부 낱말이 있을 때
// 큐, 체크, 차례, 승인 낱말이 든 줄은 내부 대기라 뺀다. 사유가 불명확한 줄은 보드 대기 항목으로만 보인다
const EXTERNAL_WORDS = /답|회신|배포|릴리스|외부/
const INTERNAL_WORDS = /큐|체크|CI|차례|승인/i
const external = (text) => EXTERNAL_WORDS.test(text) && !INTERNAL_WORDS.test(text)
const DEPLOY_EVENTS = ["deploy", "release"]
function externalStep(row) {
  const event = parseEventTag(row.raw)
  if ((event && DEPLOY_EVENTS.includes(event.event)) || DEPLOY_EVENTS.includes(stageTag(row.raw))) return true
  const mark = parseStepMark(row.raw)
  if (mark && mark.mark === "wait") return external(mark.condition ?? mark.body)
  return WAIT_WORDS.test(row.text) && external(row.text)
}
export function externalWaitReasons(item) {
  const steps = stepRowsWithRaw(item)
    .filter((row) => waitRow(row) && externalStep(row))
    .map((row) => stepBody(row.text))
  const prs = prRowsOf(item)
    .filter((row) => !rowMerged(row) && external(String(row["wait-note"] ?? row.wait ?? "")))
    .map(rowText)
  return [...steps, ...prs]
}
