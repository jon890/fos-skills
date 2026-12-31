// 보드 항목의 단계 줄과 대기 사유. 보드 창(register.js)과 orch 의 세션 마무리(skills/orch/scripts/session/report.ts)가 같은 판정을 쓴다.
// 훅이 불러오므로 Node 내장 모듈을 불러오지 않는다.
import { waitEventOf, waitTimeMs } from "../../skills/orch/scripts/core/step-ready.ts"
import { STEP, hideEventTag, parseEventTag, stageTag } from "./event-tags.ts"
import { parseStepMark } from "./step-marks.ts"
import { hasPrRows, rowsProgress, hiddenStageLine, prRowsOf, rowMerged, rowText } from "./pr-rows.ts"
import { withoutEvidence } from "../../skills/orch/scripts/core/evidence.ts"
import { withoutWaitBasis } from "../../skills/orch/scripts/core/wait-basis.ts"
import { prNumbers, stagesOf } from "../../skills/orch/scripts/core/board-pr-stages.ts"

const PROGRESS = /^\s*(\d+)\s*\/\s*(\d+)\s*$/

// progress 가 「N/M」 이면 그 값을, 아니면 details 의 단계, 그것도 없으면 next 의 줄을 센다. 없으면 null
export function itemProgress(item) {
  const match = PROGRESS.exec(String(item.progress || ""))
  if (match && Number(match[2]) > 0) return Math.min(Number(match[1]), Number(match[2])) + "/" + Number(match[2])
  if (hasPrRows(item)) {
    // 숨긴 자동 단계 줄은 빼고, 묶어 보이는 머지된 줄도 PR 수만큼 센다
    const steps = stepRows(item).filter((row) => row.step && row.counted)
    const [merged, rows] = rowsProgress(item)
    return steps.filter((row) => row.state === "done").length + merged + "/" + (steps.length + rows)
  }
  return stepProgress(item.details) || stepProgress(normalizeLines(item.next))
}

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
  const steps = lines.map(parseStep).filter((step) => step !== null)
  if (steps.length === 0) return null
  return steps.filter((step) => step.done).length + "/" + steps.length
}

export function stepBody(text) {
  return String(text).replace(LEAD_MARK, "")
}

// stepRows 의 줄에 사건 꼬리표를 떼기 전 글(raw)을 붙인 것. 외부 대기 판정이 꼬리표를 본다
export function stepRowsWithRaw(item) {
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
  if ((event && DEPLOY_EVENTS.includes(event.event)) || DEPLOY_EVENTS.includes(stageTag(row.raw) ?? "")) return true
  const mark = parseStepMark(row.raw)
  if (mark && mark.mark === "wait") return external(mark.condition ?? mark.body)
  const text = withoutWaitBasis(row.text)
  return WAIT_WORDS.test(text) && external(text)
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

const MERGE_CONDITION = /^(?:PR\s+)?#([1-9]\d*)\s+(?:머지|merge)$/i // 자동 완료(skills/orch/scripts/lib/board/board-ops.ts 의 mergeWaitStep)와 같은 꼴만 받는다
const WAIT_TAIL = /(?:\s*대기(?:\s*중)?|(?:을|를)?\s*기다(?:림|리는\s*중))$/
const EVENT_LABELS = { pr: "열기", merge: "머지", deploy: "배포", release: "릴리스" }

// 번호가 걸린 PR 줄의 저장소, 없으면 feature-repo. 보드 창의 foreignPr 과 같은 기준이다
function prRepo(item, number) {
  const home = item["feature-repo"] || ""
  const linked = prRowsOf(item).flatMap((row) => row.prs.filter((pr) => pr.number === number).map((pr) => pr.repo || home))
  return linked.length === 0 || linked.includes(home) ? home : linked[0]
}

function prCause(item, number, event) {
  return { kind: "pr", text: `PR #${number} ${EVENT_LABELS[event]}`, pr: number, event, repo: prRepo(item, number) }
}

function textCause(item, value) {
  const whole = value.replace(/\s+/g, " ").trim()
  const text = whole.replace(WAIT_TAIL, "").trim() || whole
  if (!text) return null
  const merge = MERGE_CONDITION.exec(text)
  if (merge) return prCause(item, Number(merge[1]), "merge")
  const at = waitTimeMs(text)
  if (at !== null) return { kind: "time", text, at }
  const name = waitEventOf(text)
  return name === null ? { kind: "text", text } : { kind: "event", text, name }
}

function rowCause(item, row) {
  const mark = parseStepMark(row.raw)
  if (mark?.mark === "ask") return null
  if (mark?.condition) return textCause(item, mark.condition)
  const tag = parseEventTag(row.raw)
  if (tag) return prCause(item, Number(tag.pr), tag.event)
  // 날짜 대기의 이유는 남은 기다림이 아니다. 시각이 지나 표시를 뗀 줄에 남아 있어도 원인으로 읽지 않는다
  if (mark?.mark !== "wait" && !WAIT_WORDS.test(withoutWaitBasis(row.text))) return null
  return textCause(item, withoutWaitBasis(mark ? mark.body : stepBody(row.text)))
}

// 단계 번호가 같은 참고 쪽 줄에는 저장된 사건·확인을 붙이지 않는다. 줄이 직접 가리키는 PR은 어느 쪽이든 보인다.
export function stepPrNumbers(item, row) {
  if (!row.step) return []
  const parsed = parseStepMark(row.raw)
  if (!parsed) return []
  const body = withoutEvidence(parsed.body)
  const workers = (Array.isArray(item.workers) ? item.workers : []).filter((worker) => worker?.role === "impl" || worker?.role === "follow")
  const linked = prNumbers([item.pr, ...workers.map((worker) => worker.pr)])
  const known = new Set([...linked, ...prNumbers(item["merged-pr"]), ...prRowsOf(item).flatMap((one) => one.prs.map((pr) => String(pr.number)))])
  const explicit = [...body.matchAll(/\bPRs?\s*#\d+(?![A-Za-z0-9])(?:\s*[,/]\s*#\d+(?![A-Za-z0-9]))*/gi)].flatMap((match) => [...match[0].matchAll(/#(\d+)/g)].map((part) => part[1]))
  const knownInText = [...body.matchAll(/(?<![\w/.-])#([1-9]\d*)(?![A-Za-z0-9])/g)].map((match) => match[1]).filter((pr) => known.has(pr))
  const cause = rowCause(item, row)
  const refs = new Set([...(cause?.kind === "pr" && "pr" in cause ? [String(cause.pr)] : []), ...explicit, ...knownInText])
  if (row.counted) {
    const base = stagesOf(item)
    const groups = new Map()
    // 최근 후속 worker의 PR·머지 단계가 항목의 같은 단계를 대신한다. 배포와 릴리스는 항목에 하나씩이다.
    for (const worker of workers.sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")))) {
      const stages = stagesOf(worker)
      if (stages?.merge !== undefined) for (const number of prNumbers(worker.pr)) groups.set(number, stages)
    }
    for (const pr of linked) {
      const own = groups.get(pr) || base
      if ([own?.pr, own?.merge, base?.deploy, base?.release].includes(parsed.number)) refs.add(pr)
    }
    for (const check of Array.isArray(item.checks) ? item.checks : []) {
      if (check?.step === parsed.number && check.pr) refs.add(String(check.pr))
    }
  }
  return [...refs].map(Number)
}

// 기다림의 원인. 열린 줄마다 무엇을 기다리는지 하나씩 읽어 줄 순서대로 낸다. 인자는 보드 항목 목록뿐이고 완료 항목은 뺀다.
//   - [wait: <조건>] 은 조건, 조건 없는 [wait] 는 줄 끝 사건 꼬리표나 본문, 표시 없는 줄은 사건 꼬리표나 기다림 낱말이 든 본문을 읽는다
//   - [ask] 는 사용자에게 물을 단계라 원인이 아니다. PR 줄(pr-rows)의 기다림은 접힌 보기에도 그 줄에 보이므로 넣지 않는다
// 값: { id, status, step(단계 번호, 참고 줄이면 null), kind, text(보일 글) } 와 종류마다의 칸
//   - pr: pr(번호), event(pr, merge, deploy, release), repo(다른 저장소의 주 checkout 경로일 수 있다. 적지 않은 항목은 빈 글)
//   - time: at(ms), event: name, text: 더 없음
export function waitCauses(items) {
  return items
    .filter((item) => item.status !== "done")
    .flatMap((item) =>
      stepRowsWithRaw(item)
        .filter((row) => row.state !== "done")
        .flatMap((row) => {
          const cause = rowCause(item, row)
          return cause ? [{ id: item.id, status: item.status, step: parseStep(row.raw)?.number ?? null, ...cause }] : []
        }),
    )
}

// 같은 원인끼리 묶은 것. 항목이 많은 순서, 같으면 단계가 많은 순서, 그것도 같으면 보드에 나온 순서다. orch board audit 의 막힘 목록이 쓴다.
// PR 은 사건이 달라도 저장소와 번호가 같으면 하나로 묶는다. root(이 보드의 주 checkout)를 주면 그 경로를 적은 PR 을 저장소를 적지 않은 PR 과 같게 본다.
// 값: { cause(첫 원인), items(항목 수), doing(그 가운데 진행 중 항목 수), steps(단계 수. 참고 줄은 세지 않는다), waits({ id, step } 목록) }
export function groupCauses(causes, root = "") {
  const groups = new Map()
  for (const found of causes) {
    const cause = found.kind === "pr" && found.repo === root ? { ...found, repo: "" } : found
    const key = JSON.stringify(cause.kind === "pr" ? ["pr", cause.repo, cause.pr] : [cause.kind, cause.text])
    const group = groups.get(key) ?? { cause, ids: new Set(), doing: new Set(), steps: 0, waits: [] }
    group.ids.add(cause.id)
    if (cause.status === "doing") group.doing.add(cause.id)
    if (cause.step !== null) group.steps += 1
    group.waits.push({ id: cause.id, step: cause.step })
    groups.set(key, group)
  }
  return [...groups.values()].map(({ cause, ids, doing, steps, waits }) => ({ cause, items: ids.size, doing: doing.size, steps, waits })).sort((a, b) => b.items - a.items || b.steps - a.steps)
}

// 항목 둘 이상이 함께 기다리는 원인. 보드 창의 대기 묶음이 쓴다
export function waitCauseGroups(causes, root = "") {
  return groupCauses(causes, root).filter((group) => group.items > 1)
}

// PR 줄을 끼울 자리. 스펙과 설계 단계 줄 가운데 마지막 줄의 순서다(stepRows 의 인덱스). 없으면 -1 이라 맨 앞이다
const DESIGN_STAGE = /^\d+[.)]?\s+(?:\[[^\]]*\]\s+)?기능 (?:spec|technical-design)(?:\s|:|$)/

export function prRowsAfter(rows) {
  return rows.reduce((last, row, at) => (row.step && DESIGN_STAGE.test(stepBody(row.text)) ? at : last), -1)
}
