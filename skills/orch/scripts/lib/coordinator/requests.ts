import { checkInquiry, ensureRoots, isInquiry, planInquiry, type InquiryInput } from "./inquiry-delivery.ts"
// 메인 사이 요청의 기록, 번호, 보드 항목, 메시지 한 벌이다. 판정은 core/main-coordinator.ts 가, 계약은
// docs/features/orch/orch-main-coordinator/design.md 의 「요청 기록」, 「보드 항목」, 「메시지」 가 소유한다.
//
// 위치: 받는 저장소의 <orch 루트>/state/requests/. seq.json.lock 안에서 전송 식별자를 찾고 번호를 잡아 원본을 만든다.
//     R<n>.json 이 요청 하나다. 형식은 같은 폴더의 request*.schema.ts 가 정의한다. 옆 파일에 쓰고 rename 한다. 요청 기록은 받는 저장소에만 있고 보낸 저장소는 보드 항목만 갖는다.
//     정기 정리는 끝난 요청을 closed.json(번호에서 기록으로)에 남긴 뒤 R<n>.json 을 휴지통으로 옮긴다. 번호나 전송 식별자로 찾는 조회와 답은
//     파일이 없으면 이 보관본을 읽는다. 그래서 늦은 답은 REQUEST-CLOSED 를 받고, 다시 온 전송은 새 요청이 되지 않는다. 목록(listRequests)에는 나오지 않는다.
// 보드: 양쪽 항목 id 는 req-<받는 저장소 이름>-<n> 이다. 보드를 함께 쓰면 받는 쪽 하나만 쓴다. 옛 id 는 기록에서 읽는다.
//     하위 줄은 기록의 이력을 한 줄씩 쓴다. 연동 요청은 보드와 알림의 남은 일을 원본에 보관해 루프가 재시도한다.
//     보드 경로는 쪽마다 따로 구한다. 한쪽 설정이 깨졌으면 그쪽만 failed 로 남기고 다른 쪽 쓰기와 알림은 이어 간다. 일반 요청은 그쪽을 board.retry 에 적어 루프가 알림 없이 다시 쓴다.
// 메시지: lib/coordinator/run-notice.ts 의 notifyRun 으로 `orca orchestration send --to run:<Run>` 을 보낸다. payload 의 source 는 orch-request 다.
//     답의 대상은 core 의 replyTarget 이다. 보낸 Run 에 닿는지는 lib/coordinator/main-coordinator.ts 의 runReachable 로 본다. 터미널이 바뀌었어도 루프가 그 Run 으로 살아 있으면 닿는다.

import { payloadOf, recipientOf } from "../../core/message-fields.ts"
import { orcaJson } from "../orca.ts"
import { existsSync, readdirSync, unlinkSync } from "node:fs"
import { basename } from "node:path"
import type { LockOptions } from "../../../../../modules/file-lock.ts"
import { lineBody, lineProblem, MAX_BODY } from "../../../../../modules/work-board/line-rules.ts"
import { requestDisplayName } from "../../../../../modules/work-board/request-tag.ts"
import { itemObject, readBoard, stepsOf, type PurePlan } from "../../../../../modules/work-board/store.ts"
import { absorbedIds, detailLines, detailText, prNumbers, type BoardDetail } from "../../core/board.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import { boardIds, canFinishScope, isClosed, nextRequestState, replyKind, replyTarget } from "../../core/main-coordinator.ts"
import type { RequestAction, RequestState } from "../../core/main-coordinator.ts"
import { orchWord } from "../commands.ts"
import { withNext } from "../help/next.ts"
import { boardItemObject, defaultMilestones, untouchedDefaultSteps } from "../board/board.ts"
import { boardPath, writeBoard } from "../board/board-file.ts"
import { leftWork, waitsForItem } from "../board/board-ops.ts"
import { ignoredPrs } from "../board/board-unmatched.ts"
import type { BoardOp, Fields } from "../../../../../modules/work-board/ops.ts"
import { isIntactRequest, isRequest, type PrEvidence, type RequestHistory, type RequestRecord, type RequestResult, type ScopeNotice, type ScopeProposal } from "./request.schema.ts"
import { parseClosedRequests, type ClosedRequests } from "./request-closed.schema.ts"
import { parseRequestSeq, type RequestSeq } from "./request-seq.schema.ts"
import { realPath } from "../fs.ts"
import { peekFollowups } from "../advance/followups.ts"
import { findReachableMain, runReachable } from "./main-coordinator.ts"
import { namesIn, saveText, savedText, withLongStateLock, withStateLock } from "../fs.ts"
import { handOverStatePath, stateFile, type StateFile } from "../state-layout.ts"
import { releaseClaim, takeClaim } from "../queue/pr-claim.ts"
import { shQuote } from "../py.ts"
import { notifyRun } from "./run-notice.ts"
import { receiverNotes } from "../../core/request-consent.ts"
import { closingSection, type HarvestLine, isKnowledgeDelivery, SECTION_TITLE, withSection } from "../../core/knowledge-harvest.ts"
import { isPublicDelivery } from "../../core/knowledge-public.ts"
import { chosenLines, requestWorkerLines } from "../records/knowledge-harvest.ts"

export { validResult } from "./request.schema.ts"
export type { PrEvidence, RequestRecord, RequestResult } from "./request.schema.ts"

// 닫을 때의 지식 점검(docs/features/knowledge/knowledge-harvest/design.md 의 「요청 닫기」). 사람이 닫으면 person, 머지 뒤 마무리와 루프는 auto 다
export type KnowledgeInput = { mode: "person"; ids: string[]; none: string | null } | { mode: "auto" }
// knowledge 는 모든 동작에서 필수 칸이다. 받음, 보류, 거절은 읽지 않지만 부르는 쪽이 닫기에서 빠뜨리지 않게 기본값을 두지 않는다
// direct 는 PR 마무리(finish-pr)를 거치지 않은 PR 의 머지 근거다. 완료할 때만 기록하고, 거절되면 남기지 않는다
// redeployed 는 뒤에 성공한 배포 실행으로 확인해 success 로 바꿀 근거, deployNotes 는 바꾸지 못한 까닭이다(request/orch-request.ts)
type Completion = {
  scopeVersion?: number
  result?: RequestResult
  deploymentRequired?: boolean
  direct?: PrEvidence[]
  redeployed?: PrEvidence[]
  deployNotes?: string[]
  knowledge: KnowledgeInput
}

export const SOURCE = "orch-request"

export const requestsDir = (repo: string): StateFile => stateFile(repo, "requests")

export function requestId(number: number): string {
  return `R${number}`
}

// `R12`, `r12`, `12` 를 번호로 읽는다. 읽지 못하면 null
export function parseRequestId(text: string): number | null {
  const found = /^[Rr]?(\d+)$/.exec(text.trim())
  return found ? Number(found[1]) : null
}

const seqFile = (repo: string): StateFile => stateFile(repo, "requests", "seq.json")

function recordFile(repo: string, number: number): StateFile {
  return stateFile(repo, "requests", `${requestId(number)}.json`)
}

function write(file: StateFile, value: unknown): void {
  saveText(file, `${JSON.stringify(value, null, 1)}\n`)
}

// 다음 번호를 잡는다. 잠금 안에서 읽고 올린다. 번호는 다시 쓰지 않는다
export function allocateNumber(repo: string): number {
  return withStateLock(seqFile(repo), () => allocateLocked(repo))
}

function allocateLocked(repo: string, last?: number): number {
  const file = seqFile(repo)
  let next = 1
  const text = savedText(file)
  if (text !== null) {
    const seq = parseRequestSeq(JSON.parse(text))
    if (seq) next = seq.next
    else if (last !== undefined) throw new Error(`요청 번호 기록이 손상됐다: ${file}`)
  }
  if (last !== undefined && (next <= last || next >= Number.MAX_SAFE_INTEGER)) throw new Error(`요청 번호 기록을 확인한다: ${file}`)
  write(file, { next: next + 1 } satisfies RequestSeq)
  return next
}

const archiveFile = (repo: string): StateFile => stateFile(repo, "requests", "closed.json")

function readArchive(repo: string): ClosedRequests {
  const raw = savedText(archiveFile(repo))
  if (raw === null) return {}
  const closed = parseClosedRequests(JSON.parse(raw))
  if (!closed) throw new Error(`끝난 요청 보관본이 손상됐다: ${archiveFile(repo)}`)
  return closed
}

// 요청 기록이나 정리가 남긴 보관본. 둘 다 없으면 undefined 다
function readRaw(repo: string, number: number): unknown {
  const text = savedText(recordFile(repo, number))
  return text === null ? readArchive(repo)[requestId(number)] : (JSON.parse(text) as unknown)
}

export function readRequest(repo: string, number: number): RequestRecord | null {
  try {
    const parsed = readRaw(repo, number)
    return isRequest(parsed) ? parsed : null
  } catch {
    return null
  }
}

// 오늘 끝낸 일 목록용이다. 파일이 없으면 record 가 null 이다. 읽기, JSON, 기본 형식이 실패하면 error 에 이유를 담고 예외를 던지지 않는다
export function readRequestReport(repo: string, number: number): { record: RequestRecord | null; error: string | null } {
  const file = recordFile(repo, number)
  let raw: string | null
  try {
    raw = savedText(file)
    if (raw === null) return { record: null, error: null }
  } catch (error) {
    return { record: null, error: `${file}: ${(error as Error).message}` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { record: null, error: `${file}: ${(error as Error).message}` }
  }
  if (!isRequest(parsed)) return { record: null, error: `요청 기록이 손상됐다: ${file}` }
  return { record: parsed, error: null }
}

export function readRequestStrict(repo: string, number: number): RequestRecord | null {
  const raw = readRaw(repo, number)
  return raw === undefined ? null : checked(repo, number, raw)
}

function checked(repo: string, number: number, r: unknown): RequestRecord {
  const file = recordFile(repo, number)
  if (!isRequest(r) || r.id !== requestId(number) || r.number !== number || !isIntactRequest(r)) {
    throw new Error(`요청 기록이 손상됐다: ${file}`)
  }
  return r
}

export function deliveryRecords(repo: string, liveOnly = false): RequestRecord[] {
  const names = requestsDir(repo).read((dir) => (existsSync(dir) ? readdirSync(dir) : []))
  const found = names
    .filter((name) => /^R\d+\.json$/.test(name))
    .map((name) => {
      const record = readRequestStrict(repo, Number(name.slice(1, -5)))
      if (!record) throw new Error(`요청 기록을 읽지 못했다: ${name}`)
      return record
    })
  if (liveOnly) return found
  const live = new Set(found.map((record) => record.id))
  const closed = Object.entries(readArchive(repo)).filter(([id]) => !live.has(id))
  return [...found, ...closed.map(([id, record]) => checked(repo, Number(id.slice(1)), record))]
}

export function panelRequests(repo: string) {
  return deliveryRecords(repo).filter((r) => r.panel_notice && !isInquiry(r) && r.repo === repo && r.from.repo === repo && r.from.run === null && r.delivery_id?.startsWith("panel-"))
}

type DeliveryKey = { repo: string; run: string | null; id: string }

function findDelivery(records: RequestRecord[], repo: string, delivery: DeliveryKey): RequestRecord | null {
  return records.find((r) => r.repo === repo && r.from.repo === delivery.repo && r.from.run === delivery.run && r.delivery_id === delivery.id) ?? null
}

export function readDelivery(repo: string, delivery: DeliveryKey): RequestRecord | null {
  return findDelivery(deliveryRecords(repo), repo, delivery)
}

// `orch request` 의 send --json, get, propose-scope, answer-scope, mark-scope-applied, done --json, fail --json 이 표준 출력에 한 줄로 쓰는 JSON 이다.
// 경고와 진단은 표준 오류로 나간다. 받는 메인의 `get` 은 title, body(최초 본문), applied_scope_version(계획에 반영한 범위 버전)을 더한다.
// 알림은 다시 조회하라는 신호로만 쓰고, 최신 response_version 을 확인한다. 실패 응답은 request/orch-request.ts 의 RequestFailure 가 정한다
export type RequestResponse = {
  // 받는 저장소의 요청 번호
  id: string
  // 전송 ID. 전송 ID 없이 보낸 요청은 null 이다
  delivery_id: string | null
  // sent, accepted, held, rejected, done, failed
  state: RequestState
  reason: string | null
  // 생성, 전달, 보드 반영, 상태, 이유, 범위, 결과가 바뀔 때마다 오른다. 첫 응답이 3일 수 있으니 이전에 받은 값보다 큰지만 비교한다
  response_version: number
  // 전체 응답은 늘 true 다. `--after-version` 이 현재 버전과 같으면 id, response_version, changed: false 만 온다
  changed: true
  // 메인 알림이 확인되거나 메인이 답했으면 delivered, 아직이면 pending
  delivery_state: "pending" | "delivered"
  // to 와 from 은 보드 항목 ID 다. 같은 보드를 쓰면 from 은 null 이다. pending 은 보드 반영을 기다리는 쪽의 목록이다
  board: { to: string; from: string | null; pending: Array<"to" | "from"> }
  // 머지된 PR 주소, 배포(success, not_required, unknown), 요약. 기록한 결과가 없으면 null 이다. `--result-file` 도 이 꼴이다
  result: RequestResult | null
  // 현재 범위의 버전과 본문. 처음에는 1 과 최초 본문이다
  scope_version: number
  scope_body: string
  // 범위 변경 제안 목록. 제안의 scope_version 은 기준 버전, body 는 새 범위다
  scope_proposals: ScopeProposal[]
  // 요청으로 올린 기능 항목의 GitHub 이슈 주소. 이슈가 없으면 칸이 없다
  issue?: string
}

export function requestResponse(record: RequestRecord): RequestResponse {
  return {
    id: record.id,
    delivery_id: record.delivery_id ?? null,
    state: record.state,
    reason: record.reason,
    response_version: record.response_version ?? 1,
    changed: true,
    delivery_state: record.delivery_state ?? "delivered",
    board: { to: record.board.to, from: record.board.from, pending: record.board.pending ?? [] },
    result: record.result ?? null,
    scope_version: record.scope_version ?? 1,
    scope_body: record.scope_body ?? record.body,
    scope_proposals: record.scope_proposals ?? [],
    ...(record.issue ? { issue: record.issue } : {}),
  }
}

export function writeRequest(record: RequestRecord): void {
  write(recordFile(record.repo, record.number), record)
}

export function forgetRequest(repo: string, number: number): void {
  recordFile(repo, number).write((path) => {
    try {
      unlinkSync(path)
    } catch {
      /* 없으면 그만이다 */
    }
  })
}

// 번호 순
export function listRequests(repo: string): RequestRecord[] {
  return namesIn(requestsDir(repo))
    .filter((name) => /^R\d+\.json$/.test(name))
    .map((name) => readRequest(repo, Number(name.slice(1, -5))))
    .filter((r): r is RequestRecord => r !== null)
    .sort((a, b) => a.number - b.number)
}

export function openRequests(repo: string): RequestRecord[] {
  return listRequests(repo).filter((r) => !isClosed(r.state))
}

export function repoName(repo: string): string {
  return basename(repo)
}

export function newRecord(input: { repo: string; number: number; title: string; body: string; from: RequestRecord["from"]; toRun: string; now: string }): RequestRecord {
  const same = input.from.repo === input.repo || realPath(boardPath(input.from.repo)) === realPath(boardPath(input.repo))
  const board = boardIds(input.number, repoName(input.repo), same)
  return {
    id: requestId(input.number),
    number: input.number,
    repo: input.repo,
    title: input.title,
    body: input.body,
    state: "sent",
    reason: null,
    from: input.from,
    to_run: input.toRun,
    created_at: input.now,
    updated_at: input.now,
    ack_notice_at: null,
    board: { ...board, pending: board.from ? ["to", "from"] : ["to"] },
    history: [{ at: input.now, state: "sent", reason: null, run: input.from.run }],
  }
}

const STATE_WORD: Record<RequestState, string> = { sent: "보냄", accepted: "받음", held: "보류", rejected: "거절", done: "완료", failed: "실패" }

export function stateWord(state: RequestState): string {
  return STATE_WORD[state]
}

// 보드 줄은 work-board 의 줄 규칙(lineProblem)을 지켜야 한다. 본문이 MAX_BODY(80자)를 넘으면 이유를 줄이고 `…` 를 붙인다.
// 그래도 다른 규칙(기다림 문장, 줄 안의 ✓ 등)에 걸리면 이유를 빼고 머리만 쓴다. 이유 전문은 기록과 답 메시지에 남는다
function historyLine(h: RequestHistory): string {
  const head = `${h.at.slice(0, 16).replace("T", " ")} 요청 ${STATE_WORD[h.state]}`
  const reason = (h.reason ?? "").replace(/\s+/g, " ").trim()
  if (!reason) return head
  const full = `${head}: ${reason}`
  const room = Math.max(0, MAX_BODY - [...head].length - ": …".length)
  const line = [...lineBody(full)].length <= MAX_BODY ? full : `${head}: ${[...reason].slice(0, room).join("").trimEnd()}…`
  return lineProblem(line) ? head : line
}

// Run 이 없는 세션이 보낸 요청은 from.run 이 null 이다. 답 알림을 받을 Run 이 없어 답은 받는 저장소의 요청 목록(orch request get)에서 확인한다
export function runLabel(record: Pick<RequestRecord, "from">): string {
  return record.from.run === null ? "Run 없는 세션" : `Run ${record.from.run}`
}

// 확인 생략 문장이나 화면 변경이 있는 요청에 붙이는 안내. 없으면 빈 줄도 더하지 않는다
function noteBlock(title: string, body: string): string[] {
  const notes = receiverNotes(title, body)
  return notes.length ? [...notes, ""] : []
}

export function requestText(record: RequestRecord): string {
  const word = orchWord()
  const repo = shQuote(record.repo)
  if (isInquiry(record))
    return [
      requestName(record),
      record.body,
      'JSON 예시 {"merged_prs":[],"deployment":"not_required","summary":"현재 상태와 다음 조치"}',
      `답변: ${word} request done ${record.number} --repo ${repo} --run ${shQuote(record.to_run)} --scope-version 1 --result-file <JSON> --no-knowledge "상태 문의"`,
    ].join("\n\n")
  // 지식 묶음 요청은 결과 요약이 후보별 회신 자리라 지식 점검을 하지 않는다
  const knowledge = isKnowledgeDelivery(record.delivery_id) ? "" : ' --knowledge <후보 id> 나 --no-knowledge "<이유>"'
  return [
    `${repoName(record.from.repo)} 의 ${runLabel(record)} 이 ${repoName(record.repo)} 에 새 요청을 보냈다: ${requestName(record)}`,
    "",
    record.body,
    "",
    ...noteBlock(record.title, record.body),
    ...(record.issue ? [`이슈: ${record.issue}`, ""] : []),
    `답(받음·보류·거절 가운데 하나): ${word} request accept ${record.number} --repo ${repo} | ${word} request hold ${record.number} --reason "<이유>" --repo ${repo} | ${word} request reject ${record.number} --reason "<이유>" --repo ${repo}`,
    `끝낼 때: 이 요청의 보드 항목을 확인한 뒤 worker 지시서에 \`보드 항목 id: ${record.board.to}\` 를 두면 마지막 PR 마무리가 완료를 보낸다. 그 밖은 ${word} request done ${record.number} --repo ${repo}${record.delivery_id === undefined ? "" : " --scope-version <버전> --result-file <JSON>"}${knowledge} 나 ${word} request fail ${record.number} --reason "<이유>" --repo ${repo}${knowledge}`,
  ].join("\n")
}

export type BoardOutcome = { repo: string; item: string; result: "written" | "skipped" | "failed"; error?: string }

type RequestBoardItem = { workers?: unknown; status?: string; lines?: { text: string; in: string }[] }

function receiverBoardHead(record: RequestRecord): string {
  if (record.delivery_id === undefined) return `보낸 곳: ${repoName(record.from.repo)} ${runLabel(record)}`
  return `보낸 곳: ${record.from.repo} ${runLabel(record)} → ${record.repo}`
}

function hasDetail(item: RequestBoardItem, text: string): boolean {
  return item.lines?.some((line) => line.in === "details" && line.text === text) ?? false
}

function latestHistoryLine(item: RequestBoardItem): string | undefined {
  return item.lines?.findLast((line) => line.in === "details" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} 요청 /.test(line.text))?.text
}

function failure(repo: string, item: string, done: { code: number; stdout: string; stderr: string }): BoardOutcome {
  return { repo, item, result: "failed", error: (done.stderr || done.stdout).trim().split("\n").at(-1) ?? `종료 코드 ${done.code}` }
}

// 만들 때 넣은 기본 단계를 아무도 손대지 않았고 PR 도 worker 줄도 없는 wait 항목이면 시작한 계획이 없는 것이다. PR 없이 끝난 worker 줄도 시작한 것이다.
// 그 단계 줄을 뺀 항목을 돌려주고, 아니면 null 이다
export function unstartedSeed(repo: string, item: ReturnType<typeof readBoard>["items"][number]): { rest: BoardDetail[] } | null {
  const raw = item as unknown as Parameters<typeof untouchedDefaultSteps>[1]
  if (raw.status !== "wait" || raw.pr || boardWorkerRows(itemObject(item)).length > 0) return null
  const seed = untouchedDefaultSteps(repo, raw)
  if (!seed) return null
  return { rest: (Array.isArray(raw.details) ? (raw.details as BoardDetail[]) : []).filter((line) => !seed.details.includes(detailText(line))) }
}

// 답이 끝난 요청 항목의 쓰기. 잠금 안에서 읽은 항목으로 정해, 그 사이 아침 정리가 합친 항목을 덮지 않는다.
// 합친 항목(absorbed 칸)은 이 요청을 기다리던 [wait] 단계만 끝내고, 남은 일이 있으면 doing 으로 둔다. 정할 것이 남은 항목(decide)의 상태는 두고 닫지 않는다
export function closeAnswered(repo: string, id: string, recover = false): PurePlan {
  return (board) => {
    const item = board.items.find((row) => row.id === id)
    if (item && absorbedIds(item).length > 0) {
      if (item.status === "done") return []
      const waits = stepsOf(item).steps.filter((step) => !step.done && waitsForItem(step.text, id))
      const ops = waits.map((step): BoardOp => ({ kind: "step", id, number: step.number, exact: true }))
      const left = leftWork(item, { closing: waits.map((step) => step.number) })
      return item.status === "decide" ? ops : [...ops, { kind: "set", id, status: left ? "doing" : "done" }]
    }
    if (item && (recover ? item.status === "done" : Array.isArray(item.workers) && item.workers.length > 0)) return []
    // 시작하지 않은 기본 단계는 빼고 닫는다. 남기면 끝난 항목이 0/1 로 보인다
    const unstarted = item ? unstartedSeed(repo, item) : null
    return [{ kind: "set", id, status: "done", exact: true, ...(unstarted ? { fields: { stages: "" }, detail: detailLines(unstarted.rest) } : {}) }]
  }
}

// 보드 항목 하나를 만들거나 고친다(머리 주석의 「보드」).
// 새 항목은 마일스톤 단계(lib/board/milestones.ts)를 갖고 wait 로 만든다. 받은 메인이 `보드 항목 id: <id>` 로 worker 를 붙이면
// lib/board/board.ts 의 기존 항목 분기가 doing 으로 바꾸고, finish-pr 이 마일스톤 항목으로 머지와 배포를 반영한다.
// 있는 항목은 이력 한 줄만 detail-add 로 더한다. 단계 줄을 지우지 않으려는 것이다. 끝 상태면 done 으로 바꾸되
// worker 가 붙은 받는 쪽 항목(workers 칸이 있다)은 상태를 마무리(finish-pr)에 맡긴다. 끝 상태의 쓰기는 closeAnswered 가 정한다
// recover 는 연동 요청, again 은 일반 요청의 board.retry 를 다시 쓰는 때다. 둘 다 되풀이할 수 있어 앞서 쓴 항목과 이력을 확인한다
function writeItem(repo: string, file: string, item: string, title: string, tag: Fields, head: string, line: string, closed: boolean, created: boolean, recover = false, again = false): BoardOutcome {
  if (!existsSync(file)) return { repo, item, result: "skipped" }
  let shownItem: RequestBoardItem = {}
  // send 때 보드가 없어 건너뛴 항목은 지금 만든다
  if (!created || recover || again) {
    const shown = boardItemObject(file, item)
    if (shown === null) created = true
    else {
      shownItem = shown as RequestBoardItem
      if (recover || created) {
        if (!hasDetail(shownItem, head)) return { repo, item, result: "failed", error: "같은 번호의 다른 보드 항목이 있다" }
        created = false
      }
    }
  }
  if (created) {
    // 단계가 없으면 받은 쪽은 머지 마무리가 실패하고, 보낸 쪽 대기 항목은 「진행률 없음」 이 된다. 닫힌 요청은 단계가 필요 없다
    const seed = closed ? null : defaultMilestones(repo)
    const done = writeBoard(file, [
      {
        kind: "set",
        id: item,
        status: closed ? "done" : "wait",
        createOnly: true,
        fields: { title, ...tag, ...(seed?.stages ? { stages: seed.stages } : {}) },
        detail: [head, line, ...(seed?.details ?? [])],
      },
    ])
    return done.code === 0 ? { repo, item, result: "written" } : failure(repo, item, done)
  }
  // 보드 쓰기 직후 요청 파일을 갱신하기 전에 끊겨도 같은 줄을 또 붙이지 않는다
  if (!(recover || again) || latestHistoryLine(shownItem) !== line) {
    const added = writeBoard(file, [{ kind: "detail-add", id: item, text: line }])
    if (added.code !== 0) return failure(repo, item, added)
  }
  if (closed) {
    const done = writeBoard(file, closeAnswered(repo, item, recover))
    if (done.code !== 0) return failure(repo, item, done)
  }
  return { repo, item, result: "written" }
}

type BoardSide = "to" | "from"

// 보드 파일의 실경로. 설정이 깨졌으면 예외 대신 이유를 돌려준다
function boardFileOf(repo: string): { path: string } | { error: string } {
  try {
    return { path: realPath(boardPath(repo)) }
  } catch (e) {
    return { error: (e as Error).message.replace(/\s+/g, " ") }
  }
}

// 아직 만들지 못한 항목은 다음 답에서도 생성만 시도한다. 같은 id 의 다른 항목에 이력을 붙이지 않는다.
// again 이면 일반 요청의 board.retry 에 적힌 쪽만 쓴다
function syncBoards(record: RequestRecord, again = false): { record: RequestRecord; outcomes: BoardOutcome[] } {
  if (isInquiry(record)) return { record, outcomes: [] }
  const closed = isClosed(record.state)
  const line = historyLine(record.history.at(-1)!)
  const pending = record.board.pending ?? []
  const retry = record.board.retry ?? []
  const recover = record.delivery_id !== undefined
  const toFile = boardFileOf(record.repo)
  const fromFile = record.board.from ? boardFileOf(record.from.repo) : null
  // 두 경로를 모두 알 때만 같은 보드로 본다. 한쪽이라도 모르면 보낸 쪽 반영을 끝난 것으로 적지 않는다
  const shared = fromFile !== null && "path" in fromFile && "path" in toFile && fromFile.path === toFile.path
  const wanted = (side: BoardSide) => (recover ? pending.includes(side) : !again || retry.includes(side))
  // 저장하는 제목은 요청 제목 그대로다. 보낸 곳과 번호는 칸과 항목 id 로 남기고 보드 창이 제목 뒤에 흐리게 붙인다
  const put = (side: BoardSide, repo: string, file: ReturnType<typeof boardFileOf>, item: string, tag: Fields, head: string): BoardOutcome =>
    "error" in file ? { repo, item, result: "failed", error: file.error } : writeItem(repo, file.path, item, record.title, tag, head, line, closed, pending.includes(side), recover, again)
  const to = wanted("to") ? put("to", record.repo, toFile, record.board.to, record.repo !== record.from.repo ? { "request-from": repoName(record.from.repo) } : {}, receiverBoardHead(record)) : null
  const from =
    record.board.from && fromFile && !shared && wanted("from") ? put("from", record.from.repo, fromFile, record.board.from, { "request-to": repoName(record.repo) }, `받는 곳: ${record.repo}`) : null
  const left = pending.filter((side) => !(side === "from" && recover && shared) && (side === "to" ? to : from)?.result !== "written")
  // 연동 요청은 pending 이 다시 쓸 쪽을 갖는다. 일반 요청은 경로를 모르던 쪽만 적고, 쓰거나 보드 파일이 없다고 확인할 때까지 남긴다
  const unknown = (side: BoardSide) => "error" in (side === "to" ? toFile : (fromFile ?? {}))
  const retryLeft = recover ? [] : (["to", "from"] as const).filter((side) => (side === "to" ? to : from)?.result === "failed" && (unknown(side) || retry.includes(side)))
  let updated = record
  if (retryLeft.join() !== retry.join()) {
    const { retry: _, ...board } = record.board
    updated = { ...record, board: retryLeft.length ? { ...board, retry: retryLeft } : board }
  }
  if (left.length !== pending.length) updated = updateResponse(updated, { board: { ...updated.board, pending: left } })
  else if (updated !== record) writeRequest(updated)
  return { record: updated, outcomes: [to, from].filter((outcome): outcome is BoardOutcome => outcome !== null) }
}

function updateResponse(record: RequestRecord, changes: Partial<RequestRecord>): RequestRecord {
  const updated = { ...record, ...changes, response_version: (record.response_version ?? 1) + 1 }
  writeRequest(updated)
  return updated
}

// 답을 보낼 Run(스펙 REQ8). 보낸 Run 이 살아 있는지 읽지 못하면 살아 있는 것으로 본다. 메시지는 Run 메일함에 남는다
export function replyRunOf(record: RequestRecord): string | null {
  return replyPlan(record).target
}

// 답 대상과, 받을 곳이 확실히 없을 때의 이유. 보낸 Run 이 닿지 않는 것이 확실하고(runReachable 가 false) 보낸 저장소에 메인도 없을 때만
// unreachable 을 채운다. 이유 끝에 보낸 쪽 세션에서 칠 송신 쪽 조회(request get --to --repo --run --id)를 붙인다. 받는 쪽 조회는 받는 메인만 쓸 수 있다. Orca 조회가 실패해 모르면 null 이다
// 보낸 세션에 Run 이 없으면 알릴 곳이 없으므로 target 이 null 이고 unreachable 에 이유를 둔다
export function replyPlan(record: RequestRecord): { target: string; unreachable: null } | { target: string | null; unreachable: string } {
  if (record.from.run === null)
    return { target: null, unreachable: `${repoName(record.from.repo)} 의 보낸 세션에 Run 이 없어 답 알림을 보내지 않는다. 받는 저장소의 요청 목록(orch request get)에서 확인한다` }
  const alive = runReachable(record.from.run, record.from.repo)
  if (alive !== false) return { target: record.from.run, unreachable: null }
  const main = findReachableMain(record.from.repo)
  const target = replyTarget(record.from.run, false, main.kind === "main" ? main.run : null)
  const fallback = `${repoName(record.from.repo)} 세션에서 ${orchWord()} request get --to ${shQuote(record.repo)} --repo ${shQuote(record.from.repo)} --run ${shQuote(record.from.run)} --id ${record.number} 로 확인한다`
  return { target, unreachable: main.kind === "none" ? `보낸 Run ${record.from.run} 이 끝났고 ${repoName(record.from.repo)} 에 메인이 없다. ${fallback}` : null }
}

// 사람에게 전하는 요청 이름 「REQ46 「보드 단계 정리」」 이다. 꼴은 work-board 의 requestDisplayName 하나다.
// 명령 출력 줄 끝과 알림 본문이 이 함수를 쓴다. 알림 제목은 requestDisplayName 을 직접 쓴다.
// 명령 인자와 기록 파일 이름은 R46 을 그대로 쓴다
export function requestName(record: Pick<RequestRecord, "number" | "title">): string {
  return requestDisplayName(record.number, record.title)
}

const NOTICE_WORDS: Record<string, [string, string]> = {
  REQUEST: ["새 요청", "보냄"],
  "REQUEST-ACCEPTED": ["요청 받음", "받음"],
  "REQUEST-HELD": ["요청 보류", "보류함"],
  "REQUEST-REJECTED": ["요청 거절", "거절함"],
  "REQUEST-DONE": ["요청 완료", "완료함"],
  "REQUEST-FAILED": ["요청 실패", "실패로 닫음"],
  "REQUEST-NO-ACK": ["요청 답 없음", "아직 답하지 않음"],
  "REQUEST-SCOPE-PROPOSED": ["요청 범위 변경 제안", "제안함"],
  "REQUEST-SCOPE-ANSWERED": ["요청 범위 변경 답변", "답함"],
}
const SUBJECT_MAX = 120

// 알림 제목. 「새 요청 · ai-analysis 가 보냄 · REQ46 「보드 단계 정리」」 꼴이다.
// 새 요청은 보낸 저장소, 답과 답 없음 알림은 받은 저장소가 주어다. 길면 제목만 줄인다
export function noticeSubject(kind: string, record: Pick<RequestRecord, "number" | "title" | "repo" | "from">): string {
  const [head, verb] = NOTICE_WORDS[kind] ?? [kind, "보냄"]
  const who = repoName(kind === "REQUEST" || kind === "REQUEST-SCOPE-PROPOSED" ? record.from.repo : record.repo)
  const build = (title: string) => `${head} · ${who} 가 ${verb} · ${requestDisplayName(record.number, title)}`
  const full = build(record.title)
  if ([...full].length <= SUBJECT_MAX) return full
  const room = Math.max(1, SUBJECT_MAX - [...build("")].length - 1)
  return build(`${[...record.title].slice(0, room).join("").trimEnd()}…`)
}

export type RequestSendResult = { ok: true } | { ok: false; error: string; unconfirmed?: true }

export function requestNotice(target: string, kind: string, record: RequestRecord, text: string): RequestSendResult {
  const subject = noticeSubject(kind, record)
  const sent = notifyRun(target, kind, text, null, {
    subject,
    repo: record.repo,
    source: SOURCE,
    extra: {
      request: record.id,
      ...(record.panel_notice ? { delivery_id: record.delivery_id } : {}),
      from_repo: record.from.repo,
      ...(record.delivery_id === undefined ? {} : { response_version: record.response_version }),
    },
  })
  if (sent.ok) return { ok: true }
  // Orca 오류 문자열의 명령 인자에 요청 본문과 제목이 들어간다. 연동 진단에는 그 값을 가린다.
  const error = record.delivery_id === undefined ? sent.error : sent.error.replaceAll(text, "<요청 본문>").replaceAll(subject, "<요청 제목>")
  return sent.unconfirmed ? { ok: false, error, unconfirmed: true } : { ok: false, error }
}

// 알리기만 하는 요청(`request send --notice`)이다. 번호, 기록, 보드 항목을 만들지 않고 받는 메인에게 메시지만 보낸다.
// 기록이 없으므로 답 없음 알림(REQUEST-NO-ACK)과 루프의 재전송도 없다
export function sendNotice(target: string, input: { repo: string; fromRepo: string; title: string; body: string }): RequestSendResult {
  const head = `알림 · ${repoName(input.fromRepo)} 가 보냄 · `
  const room = Math.max(1, SUBJECT_MAX - [...head].length - 2)
  const title =
    [...input.title].length <= room
      ? input.title
      : `${[...input.title]
          .slice(0, room - 1)
          .join("")
          .trimEnd()}…`
  const text = [input.body.trim(), "", ...noteBlock(input.title, input.body), `답하지 않아도 되는 알림이다. 요청 번호와 보드 항목이 없다. 보낸 저장소: ${input.fromRepo}`].join("\n")
  const sent = notifyRun(target, "REQUEST-NOTICE", text, null, {
    subject: `${head}「${title}」`,
    repo: input.repo,
    source: SOURCE,
    extra: { from_repo: input.fromRepo },
  })
  if (sent.ok) return { ok: true }
  return sent.unconfirmed ? { ok: false, error: sent.error, unconfirmed: true } : { ok: false, error: sent.error }
}

export type AnswerResult =
  | { ok: true; record: RequestRecord; target: string | null; boards: BoardOutcome[]; skipped?: string; pending?: string; warning?: string }
  | { ok: false; code: 1 | 2 | 3 | 4; line: string }

// 받은 메인의 답(스펙 REQ6, REQ7). 기존 요청은 메시지를 먼저 보내고 연동 요청은 답과 미발송 알림을 먼저 쓴다.
// 예외: 받을 곳이 확실히 없으면(replyPlan 의 unreachable) 보내지 않고 기록과 보드를 쓴 뒤 skipped 에 이유를 남긴다
// 같은 요청에 두 답이 겹치지 않게 요청마다 잠근다(R<n>.json.lock). 보내기가 길 수 있어 기다림을 넉넉히 둔다
export function answerRequest(repo: string, number: number, action: RequestAction, reason: string | null, by: string | null, now: string, completion: Completion): AnswerResult {
  return lockRequest(repo, number, () => answerLocked(repo, number, action, reason, by, now, completion))
}

const REQUEST_LOCK = { waitMs: 60_000, staleMs: 180_000 }

function lockRequest<T>(repo: string, number: number, work: () => T): T {
  return withLongStateLock(recordFile(repo, number), work, REQUEST_LOCK)
}

function replyText(record: RequestRecord, state: RequestState, reason: string | null): string {
  const section = (state === "done" || state === "failed") && record.knowledge ? [SECTION_TITLE, ...record.knowledge.lines.map((line) => `- ${line}`)] : []
  return [`${repoName(record.repo)} 에 보낸 ${requestName(record)}이 ${stateWord(state)} 상태가 됐다.${reason ? ` 이유: ${reason}` : ""}`, ...section, `받은 저장소: ${record.repo}`].join("\n")
}

type Closing = { ok: true; lines: string[] | null; warning?: string } | { ok: false; code: 2 | 4; line: string }

// 닫을 때 고정할 지식 후보 절(설계 「요청 닫기」). done, failed 로 가는 답이 아니거나 지식 묶음 요청이면 절이 없다(lines null)
function closingKnowledge(record: RequestRecord, next: RequestState, knowledge: KnowledgeInput, now: string): Closing {
  if (isInquiry(record) || (next !== "done" && next !== "failed") || isKnowledgeDelivery(record.delivery_id)) return { ok: true, lines: null }
  const worker = requestWorkerLines(record.repo, record.board.to, new Date(now))
  let chosen: HarvestLine[] = []
  if (knowledge.mode === "person") {
    const picked = chosenLines(record.repo, knowledge.ids)
    if (!picked.ok) return { ok: false, code: 2, line: `REQUEST-KNOWLEDGE-UNKNOWN ${record.id} ${picked.id}` }
    chosen = picked.lines
  }
  const section = closingSection({ mode: knowledge.mode, worker, chosen, none: knowledge.mode === "person" ? knowledge.none : null })
  if (section.required) return { ok: false, code: 4, line: `REQUEST-KNOWLEDGE-REQUIRED ${record.id}` }
  return section.warning ? { ok: true, lines: section.lines, warning: section.warning } : { ok: true, lines: section.lines }
}

// 닫을 때의 결과. 받은 결과가 없고 PR 근거도 없으면 배포는 모름(unknown)이다(설계 DECISION12)
function closedResult(record: RequestRecord, given: RequestResult | undefined, lines: string[]): RequestResult {
  const evidence = completionEvidence(record)
  const base = given ?? { ...resultFromEvidence(evidence), ...(evidence.length === 0 ? { deployment: "unknown" as const } : {}) }
  return { ...base, summary: withSection(base.summary, lines) }
}

function flushReply(record: RequestRecord) {
  const { target, unreachable } = replyPlan(record)
  const [reply, ...left] = record.pending_replies ?? []
  if (!reply) return { target }
  if (unreachable !== null) return { target, skipped: unreachable }
  const sent = requestNotice(target, replyKind(reply.state), record, replyText(record, reply.state, reply.reason))
  if (!sent.ok) return { target, pending: sent.error }
  writeRequest({ ...record, pending_replies: left })
  return { target }
}

function answerDelivery(record: RequestRecord, next: RequestState, reason: string | null, by: string | null, now: string, given: RequestResult | undefined, knowledge: KnowledgeInput): AnswerResult {
  const closing = closingKnowledge(record, next, knowledge, now)
  if (!closing.ok) return closing
  const result = closing.lines ? closedResult(record, given, closing.lines) : given
  const event = { at: now, state: next, reason, run: by }
  const changed = record.state !== next || record.reason !== reason || (result !== undefined && JSON.stringify(record.result) !== JSON.stringify(result))
  const updated = changed
    ? updateResponse(record, {
        state: next,
        reason,
        updated_at: now,
        pending_done: null,
        delivery_state: "delivered",
        history: [...record.history, event],
        pending_replies: record.from.run === null ? [] : [...(record.pending_replies ?? []), event],
        // 공개 지식 요청은 보드 카드를 두지 않는다
        board: isInquiry(record) || isPublicDelivery(record.delivery_id) ? { ...record.board, pending: [] } : { ...record.board, pending: record.board.from ? ["to", "from"] : ["to"] },
        ...(result ? { result } : {}),
        ...(closing.lines ? { knowledge: { lines: closing.lines, at: now } } : {}),
        ...(isClosed(next) ? { scope_proposals: rejectPending(record.scope_proposals ?? [], "요청이 끝났다"), pending_scope_notices: [] } : {}),
      })
    : record
  const boards = isPublicDelivery(record.delivery_id) ? { record: updated, outcomes: [] } : syncBoards(updated)
  const reply = flushReply(boards.record)
  return { ok: true, record: boards.record, boards: boards.outcomes, ...reply, ...(closing.warning ? { warning: closing.warning } : {}) }
}

function answerLocked(repo: string, number: number, action: RequestAction, reason: string | null, by: string | null, now: string, given: Completion): AnswerResult {
  const loose = readRequest(repo, number)
  const stored = loose?.delivery_id !== undefined ? readRequestStrict(repo, number) : loose
  if (!stored) return { ok: false, code: 3, line: `REQUEST-UNKNOWN ${requestId(number)} ${repo}` }
  if (isInquiry(stored) && by !== stored.to_run) return { ok: false, code: 3, line: "문의받은 메인만 답할 수 있습니다." }
  // 조회하는 사이 마무리가 기록한 근거가 있으면 그것을 쓴다
  const known = stored.pr_evidence ?? []
  const direct = (given.direct ?? []).filter((pr) => !known.some((row) => row.url === pr.url))
  // 같은 머지 커밋의 근거만 바꾼다. 조회하는 사이 마무리가 success 를 기록했으면 그것을 둔다
  const later = new Map((given.redeployed ?? []).map((pr) => [pr.url, pr]))
  const rows = [...known, ...direct].map((pr) => {
    const verified = later.get(pr.url)
    return verified && verified.merge_commit === pr.merge_commit && pr.deployment !== "success" ? verified : pr
  })
  const record = rows.length ? { ...stored, pr_evidence: rows } : stored
  const completion = { ...given, result: countedResult(record, given.result) }
  const next = nextRequestState(record.state, action)
  if (next === null) return { ok: false, code: 3, line: isClosed(record.state) ? `REQUEST-CLOSED ${record.id} ${record.state}` : `REQUEST-REFUSED ${record.id} ${record.state} ${action}` }
  if (record.delivery_id !== undefined || completion.result !== undefined || completion.scopeVersion !== undefined) {
    const checked = completionProblem(record, action, completion)
    if (checked) return checked
    if (record.delivery_id !== undefined) {
      if (isClosed(next) && requestIsClosing(record)) return completionRefusal(record, "REQUEST-FINISHING")
      const remaining = action === "done" ? directWorkProblem(record) : null
      if (remaining) return { ok: false, code: 3, line: `REQUEST-WORK-REMAINING ${record.id} ${remaining}` }
      return answerDelivery(record, next, reason, by, now, completion.result, completion.knowledge)
    }
  }
  // 지식 점검은 기존 검사 뒤, 답 알림을 보내기 전에 한다. 막히면 기록과 보드를 바꾸지 않는다
  const closing = closingKnowledge(record, next, completion.knowledge, now)
  if (!closing.ok) return closing
  // 답 알림이 성공하면 최초 보내기의 전달 미확인은 끝이다. 새 요청 알림을 다시 보내지 않는다.
  const updated: RequestRecord = { ...withoutDeliveryState(record), state: next, reason, updated_at: now, pending_done: null, history: [...record.history, { at: now, state: next, reason, run: by }] }
  if (closing.lines) {
    updated.result = closedResult(record, completion.result, closing.lines)
    updated.knowledge = { lines: closing.lines, at: now }
  } else if (completion.result) updated.result = completion.result
  if (record.state !== next || record.reason !== reason) updated.response_version = (record.response_version ?? 1) + 1
  const { target, unreachable } = replyPlan(record)
  const kind = replyKind(next)
  if (unreachable === null) {
    const sent = requestNotice(target, kind, record, replyText(updated, next, reason))
    if (!sent.ok) return { ok: false, code: 1, line: `REQUEST-SEND-FAIL ${record.id} ${sent.error.replace(/\s+/g, " ").slice(0, 200)}` }
  }
  writeRequest(updated)
  const boards = syncBoards(updated)
  return { ok: true, record: boards.record, target, boards: boards.outcomes, ...(unreachable === null ? {} : { skipped: unreachable }), ...(closing.warning ? { warning: closing.warning } : {}) }
}

// 보드 항목 id 로 받은 요청을 찾는다. finish-pr 의 자동 완료가 쓴다
export function requestOfItem(repo: string, item: string): RequestRecord | null {
  return (
    listRequests(repo).find((record) => {
      if (isInquiry(record) || record.board.to !== item) return false
      if (!record.board.pending?.includes("to")) return true
      if (record.delivery_id === undefined) return false
      // 알림보다 먼저 만든 항목의 최신 이력 반영이 남아 있어도 이미 붙은 PR 의 마무리는 진행한다.
      const shown = boardItemObject(realPath(boardPath(repo)), item)
      return shown !== null && hasDetail(shown as RequestBoardItem, receiverBoardHead(record))
    }) ?? null
  )
}

export function deliveryRequestItems(repo: string): Set<string> {
  return new Set(
    listRequests(repo)
      .filter((record) => record.repo === repo && !isInquiry(record) && record.delivery_id !== undefined)
      .map((record) => record.board.to),
  )
}

export function requestOfPr(repo: string, url: string): RequestRecord | null {
  return openRequests(repo).find((record) => record.repo === repo && record.pr_evidence?.some((pr) => pr.url === url)) ?? null
}

export function boardLines(boards: BoardOutcome[]): string[] {
  return boards.filter((b) => b.result !== "written").map((b) => (b.result === "skipped" ? `BOARD-SKIP ${b.repo} ${b.item}` : `BOARD-FAIL ${b.repo} ${b.item} ${b.error ?? ""}`.trim()))
}

// 자동 완료를 보내지 못했을 때 기록에 남긴다(finish-pr). 기록이 없거나 끝났으면 아무것도 하지 않는다
export function markPendingDone(repo: string, number: number, reason: string, now: string): void {
  withStateLock(
    recordFile(repo, number),
    () => {
      const record = readRequest(repo, number)
      if (!record || isClosed(record.state)) return
      writeRequest({ ...record, pending_done: { reason, at: now } })
    },
    { waitMs: 60_000, staleMs: 180_000 },
  )
}

// 요청으로 올린 기능 항목의 이슈를 적는다(lib/board/issues.ts). 같은 주소면 바꾸지 않는다. 응답이 바뀌므로 response_version 을 올린다
export function linkRequestIssue(repo: string, number: number, url: string): void {
  withStateLock(
    recordFile(repo, number),
    () => {
      const record = readRequest(repo, number)
      if (!record || record.issue === url) return
      writeRequest({ ...record, issue: url, response_version: (record.response_version ?? 1) + 1 })
    },
    { waitMs: 60_000, staleMs: 180_000 },
  )
}

// 답 없음 알림을 보냈다고 남긴다. 그사이 답이 왔으면 그 기록을 덮지 않게 잠그고 다시 읽는다
export function markAckNoticed(repo: string, number: number, at: string): void {
  withStateLock(
    recordFile(repo, number),
    () => {
      const record = readRequest(repo, number)
      if (record) writeRequest({ ...record, ack_notice_at: at })
    },
    { waitMs: 60_000, staleMs: 180_000 },
  )
}

function withoutDeliveryState(record: RequestRecord): RequestRecord {
  if (record.delivery_state === undefined) return record
  const next = { ...record }
  delete next.delivery_state
  return next
}

// 새 요청을 연다(orch request send). 기록을 쓰고 notify 로 메인에게 보낸 뒤 첫 보드 항목을 만든다. 모두 R<n>.json.lock 안에서 한다.
// 답 명령도 같은 잠금 안에서 최신 기록을 읽으므로, 메인의 답이 첫 보드 쓰기보다 먼저 쓰여 덮이는 일이 없다.
// Orca 가 거절하면 기록을 지운다. 시간 초과나 영수증 id 가 없으면 delivery_state pending 으로 남기고, 루프가 확인하면 그 칸을 지우고 보드를 만든다.
export function openRequest(record: RequestRecord, notify: () => RequestSendResult): { ok: true; boards: BoardOutcome[] } | { ok: false; error: string; unconfirmed?: true } {
  return lockRequest(record.repo, record.number, () => {
    writeRequest({ ...record, delivery_state: "pending" })
    const sent = notify()
    if (!sent.ok) {
      if (sent.unconfirmed) return { ok: false, error: sent.error, unconfirmed: true }
      forgetRequest(record.repo, record.number)
      return { ok: false, error: sent.error }
    }
    const confirmed = withoutDeliveryState(record)
    writeRequest(confirmed)
    return { ok: true as const, boards: syncBoards(confirmed).outcomes }
  })
}

type DeliveryInput = Pick<RequestRecord, "repo" | "title" | "body" | "from"> & { deliveryId: string; panel?: true }

// seq.json 잠금에서 식별자 조회부터 원본 기록까지 끝낸다. 외부 반영은 번호 잠금을 놓은 뒤 요청 잠금에서 한다.
// lock 은 잠금 대기의 덮어쓰기다. 테스트가 기다리는 사이(pause)에 다른 전송을 넣는 자리다
export function registerDelivery(
  source: DeliveryInput | { inquiry: InquiryInput },
  mainRun: () => string,
  lock: LockOptions = {},
): { kind: "existing" | "conflict" | "created"; record: RequestRecord } {
  const repo = "inquiry" in source ? source.inquiry.root : source.repo
  if ("inquiry" in source) verifyInquiryAccess(source.inquiry)
  else if (isInquiry({ delivery_id: source.deliveryId })) throw new Error("상태 문의는 전용 경로만 사용할 수 있습니다.")
  return withLongStateLock(
    seqFile(repo),
    () => {
      if ("inquiry" in source) verifyInquiryAccess(source.inquiry)
      const records = deliveryRecords(repo)
      let input: DeliveryInput
      let toRun: string
      if ("inquiry" in source) {
        const plan = planInquiry(source.inquiry, records)
        if (plan.existing) return { kind: "existing", record: plan.existing }
        input = plan.input
        toRun = plan.toRun
      } else {
        input = source
        const existing = findDelivery(records, input.repo, { repo: input.from.repo, run: input.from.run, id: input.deliveryId })
        if (existing) return { kind: existing.title === input.title && existing.body === input.body ? "existing" : "conflict", record: existing }
        toRun = mainRun()
      }
      const last = records.reduce((max, r) => Math.max(max, r.number), 0)
      const number = allocateLocked(input.repo, last)
      const record: RequestRecord = {
        ...newRecord({ ...input, number, toRun, now: new Date().toISOString() }),
        delivery_id: input.deliveryId,
        ...(input.panel ? { panel_notice: "ready" as const } : {}),
        delivery_state: "pending",
        response_version: 1,
        pending_replies: [],
      }
      if ("inquiry" in source) record.board.pending = []
      writeRequest(record)
      return { kind: "created", record }
    },
    { ...REQUEST_LOCK, ...lock },
  )
}

// 새 요청 알림이 전달됐는지 모르는 일반 요청
const isUnconfirmed = (record: RequestRecord): boolean => record.delivery_state === "pending" && record.state === "sent"

export function hasPendingDelivery(record: RequestRecord): boolean {
  if (record.delivery_id === undefined) return isUnconfirmed(record) || !!record.board.retry?.length
  return record.delivery_state === "pending" || !!record.board.pending?.length || !!record.pending_replies?.length || !!record.pending_scope_notices?.length
}

// 정리해도 되는 요청인가. 닫혔고, 마지막으로 바뀐 지 cutoff 가 지났고, 루프가 다시 보낼 것이 없고, 받은 보드 항목이 끝났다
function archivable(repo: string, record: RequestRecord, cutoff: number, itemDone: (item: string) => boolean): boolean {
  return (
    realPath(record.repo) === realPath(repo) &&
    isClosed(record.state) &&
    Date.parse(record.updated_at) < cutoff &&
    !hasPendingDelivery(record) &&
    !record.pending_replies?.length &&
    (isInquiry(record) || itemDone(record.board.to))
  )
}

export function archivableRequests(repo: string, cutoff: number, itemDone: (item: string) => boolean): { number: number; file: string }[] {
  return namesIn(requestsDir(repo))
    .filter((name) => /^R\d+\.json$/.test(name))
    .map((name) => Number(name.slice(1, -5)))
    .sort((a, b) => a - b)
    .flatMap((number) => {
      try {
        const record = readRequestStrict(repo, number)
        return record && archivable(repo, record, cutoff, itemDone) ? [{ number, file: handOverStatePath(repo, "requests", `${requestId(number)}.json`) }] : []
      } catch {
        // 손상된 기록은 사람이 확인하도록 남긴다
        return []
      }
    })
}

// 보관본에 남긴 뒤 move 로 원본을 옮긴다. 잠금을 기다리는 사이 바뀌었으면 옮기지 않는다
export function archiveRequest(repo: string, number: number, cutoff: number, itemDone: (item: string) => boolean, move: () => void): void {
  withStateLock(
    recordFile(repo, number),
    (path) => {
      const record = existsSync(path) ? readRequestStrict(repo, number) : null
      if (!record || !archivable(repo, record, cutoff, itemDone)) return
      withStateLock(archiveFile(repo), () => write(archiveFile(repo), { ...readArchive(repo), [requestId(number)]: record }))
      move()
    },
    { staleMs: REQUEST_LOCK.staleMs },
  )
}

type DeliveryRetry = { record: RequestRecord | null; boards: BoardOutcome[]; error?: string; unconfirmed?: true }

// 전달 미확인인 일반 요청은 알림이 확인된 뒤에만 보드를 만든다.
// 확인되면 delivery_state 칸을 지우고 응답 버전을 올린다. 보드가 없어도 올린다. 보낸 쪽은 그 버전으로 전달 확인을 본다.
function confirmPlainDelivery(record: RequestRecord, main: string): DeliveryRetry {
  const sent = requestNotice(main, "REQUEST", record, requestText(record))
  if (!sent.ok) return { record, boards: [], error: sent.error, ...(sent.unconfirmed ? { unconfirmed: true as const } : {}) }
  const confirmed = updateResponse(withoutDeliveryState(record), { to_run: main })
  const synced = syncBoards(confirmed)
  return { record: synced.record, boards: synced.outcomes }
}

// 공개 지식 요청(knowledge-public-repo 설계 「수신과 최종 승인」)은 보드 항목과 원문을 넣은 REQUEST 알림을 만들지 않는다.
// 받는 메인에게 전달됐다고만 적고, 원고 처리는 받는 메인의 루프(loop/steps/requests.ts)가 공개 처리로 맡는다.
// 공개 유형이나 버전이 맞지 않는 요청도 전송 식별자로 먼저 갈라 일반 업무와 이슈에 원고가 흘러가지 않게 한다
function publicDelivery(record: RequestRecord, main: string | null): DeliveryRetry {
  let updated = record
  if (updated.board.pending?.length) updated = updateResponse(updated, { board: { ...updated.board, pending: [] } })
  if (updated.delivery_state === "pending" && main) updated = updateResponse(updated, { delivery_state: "delivered", to_run: main })
  let error: string | undefined
  if (updated.pending_replies?.length) {
    const reply = flushReply(updated)
    error = reply.pending
    if (!reply.pending && !reply.skipped) updated = readRequestStrict(record.repo, record.number)!
  }
  return { record: updated, boards: [], ...(error ? { error } : {}) }
}

export function isPublicRequest(record: Pick<RequestRecord, "delivery_id">): boolean {
  return isPublicDelivery(record.delivery_id)
}

// 응답이 끊겨도 원래 메인의 같은 전송만 인정한다. 내역이 없다는 사실은 실패의 증거가 아니다.
function receivedPanelRequest(record: RequestRecord): boolean {
  const history = orcaJson<{ messages?: unknown }>(["orchestration", "check", "--run", record.to_run, "--all", "--types", "status"], { timeoutMs: 10000 })
  if (!history.ok || !Array.isArray(history.data?.messages)) return false
  return history.data.messages.some((message) => {
    if (!message || typeof message !== "object" || recipientOf(message) !== `run:${record.to_run}`) return false
    const data = payloadOf(message)
    return data.source === SOURCE && data.kind === "REQUEST" && data.repo === record.repo && data.request === record.id && data.delivery_id === record.delivery_id
  })
}

function deliverPanel(record: RequestRecord, main: string | null): DeliveryRetry {
  if (record.panel_notice === "checking") {
    if (receivedPanelRequest(record)) return { record: updateResponse(record, { delivery_state: "delivered" }), boards: [] }
    return { record, boards: [], unconfirmed: true }
  }
  if (main !== record.to_run) return { record, boards: [] }
  const started = updateResponse(record, { panel_notice: "checking" })
  const sent = requestNotice(main, "REQUEST", started, requestText(started))
  if (sent.ok) return { record: updateResponse(started, { delivery_state: "delivered" }), boards: [] }
  if (sent.unconfirmed) return { record: started, boards: [], error: sent.error, unconfirmed: true }
  return { record: updateResponse(started, { panel_notice: "ready" }), boards: [], error: sent.error }
}

function verifyInquiryAccess(q: InquiryInput) {
  ensureRoots(q)
  if (q.access) {
    if (!q.access()) throw new Error("문의 권한을 확인할 수 없습니다.")
    ensureRoots(q)
    return
  }
  const now = q.resolve()
  ensureRoots(q)
  if (!now?.ownerAllowed || !now.sourceAllowed) throw new Error("문의 권한을 확인할 수 없습니다.")
}

// 첫 클릭은 새 번호만 발송한다. 기존 번호는 응답 유실 복원용이며 자동 재발송하지 않는다.
export function registerInquiry(q: InquiryInput, lock: LockOptions = {}) {
  return registerDelivery({ inquiry: q }, () => q.ticket.main, lock)
}

export function deliverInquiry(q: InquiryInput, number: number, expectedVersion?: number): DeliveryRetry {
  verifyInquiryAccess(q)
  return lockRequest(q.root, number, () => {
    verifyInquiryAccess(q)
    const record = readRequestStrict(q.root, number)
    if (!record || !isInquiry(record)) return { record: null, boards: [] }
    if (expectedVersion !== undefined && record.response_version !== expectedVersion) return { record, boards: [] }
    const verdict = checkInquiry(q, record)
    if (verdict === "denied") throw new Error("대상 저장소를 읽을 수 없습니다.")
    if (verdict === "skip") return { record, boards: [] }
    if (verdict === "check") {
      const received = receivedPanelRequest(record)
      if (checkInquiry(q, record) !== "check") throw new Error("조회 중 대상이 바뀌었습니다.")
      return received ? { record: updateResponse(record, { delivery_state: "delivered" }), boards: [] } : { record, boards: [], unconfirmed: true }
    }
    const fail = (source: RequestRecord) => {
      const reason = "문의 대상이나 메인이 바뀌어 보내지 않았습니다. 최신 카드에서 다시 확인하세요."
      const at = new Date().toISOString()
      const ended = updateResponse(source, {
        state: "failed",
        reason,
        updated_at: at,
        delivery_state: "delivered",
        history: [...record.history, { at, state: "failed", reason, run: null }],
      })
      return { record: ended, boards: [], error: reason }
    }
    if (verdict !== "send") return fail(record)
    // 발송 전 기록에 실패하면 호출하지 않는다. 여기서 중단되면 이후 수신 이력만 조회한다.
    const started = updateResponse(record, { panel_notice: "checking" })
    // 복구 범위는 마지막 원본 조회까지다. 발송 호출부터는 예외가 나도 수신 여부만 확인한다.
    let final: ReturnType<typeof checkInquiry>
    try {
      final = checkInquiry(q, record)
    } catch {
      final = "denied"
    }
    if (final === "denied") {
      // 창이 바뀌어도 발송 호출 전임이 확실하다. 양쪽 저장소 접근을 다시 확인한 뒤 같은 번호를 복구한다.
      verifyInquiryAccess(q)
      return { record: updateResponse(started, { panel_notice: "ready" }), boards: [], error: "발송 전에 대상을 확인하지 못했습니다. 다시 확인하세요." }
    }
    if (final !== "send") return fail(started)
    const sent = requestNotice(started.to_run, "REQUEST", started, requestText(started))
    ensureRoots(q)
    if (sent.ok) return { record: updateResponse(started, { delivery_state: "delivered" }), boards: [] }
    if (sent.unconfirmed) return { record: started, boards: [], error: sent.error, unconfirmed: true }
    return { record: updateResponse(started, { panel_notice: "ready" }), boards: [], error: sent.error }
  })
}

export function retryDelivery(repo: string, number: number, main: string | null): DeliveryRetry {
  return lockRequest(repo, number, () => {
    const record = readRequestStrict(repo, number)
    if (record?.repo !== repo) return { record: null, boards: [] }
    if (isInquiry(record) || !hasPendingDelivery(record)) return { record, boards: [] }
    if (isPublicDelivery(record.delivery_id)) return publicDelivery(record, main)
    if (record.delivery_id === undefined) {
      if (isUnconfirmed(record)) return main ? confirmPlainDelivery(record, main) : { record, boards: [] }
      // 답 알림은 이미 갔다. 설정이 깨져 쓰지 못한 보드만 다시 쓴다
      const synced = syncBoards(record, true)
      return { record: synced.record, boards: synced.outcomes }
    }
    let updated = record
    let error: string | undefined
    let unconfirmed: true | undefined
    const { record: withBoard, outcomes } = syncBoards(updated)
    updated = withBoard
    if (updated.delivery_state === "pending" && updated.panel_notice) return { ...deliverPanel(updated, main), boards: outcomes }
    if (updated.delivery_state === "pending" && main) {
      const sent = requestNotice(main, "REQUEST", updated, requestText(updated))
      if (sent.ok) updated = updateResponse(updated, { delivery_state: "delivered", to_run: main })
      else {
        error = sent.error
        if (sent.unconfirmed) unconfirmed = true
      }
    }
    if (updated.pending_replies?.length) {
      const reply = flushReply(updated)
      error ??= reply.pending
      if (!reply.pending && !reply.skipped) updated = readRequestStrict(repo, number)!
    }
    if (updated.pending_scope_notices?.length) error = flushScopeNotices(updated, main) ?? error
    return { record: updated, boards: outcomes, error, ...(unconfirmed ? { unconfirmed } : {}) }
  })
}

type ScopeAction =
  | { kind: "propose"; id: string; scopeVersion: number; body: string; senderRepo: string; senderRun: string | null }
  | { kind: "answer"; id: string; decision: "accepted" | "rejected"; reason: string }
  | { kind: "apply"; scopeVersion: number }

function rejectPending(proposals: ScopeProposal[], reason: string): ScopeProposal[] {
  return proposals.map((proposal) => (proposal.decision === "pending" ? { ...proposal, decision: "rejected", reason } : proposal))
}

function flushScopeNotices(record: RequestRecord, main: string | null): string | undefined {
  const left: ScopeNotice[] = []
  let error: string | undefined
  for (const side of record.pending_scope_notices ?? []) {
    const target = side === "to" ? main : replyPlan(record).target
    const kind = side === "to" ? "REQUEST-SCOPE-PROPOSED" : "REQUEST-SCOPE-ANSWERED"
    const sent = target && requestNotice(target, kind, record, `${requestName(record)}의 범위 변경 상태를 orch request get 으로 확인한다`)
    if (!sent || !sent.ok) {
      left.push(side)
      if (sent) error ??= sent.error
    }
  }
  if (left.length !== record.pending_scope_notices?.length) writeRequest({ ...record, pending_scope_notices: left })
  return error
}

export function changeRequestScope(repo: string, number: number, action: ScopeAction) {
  return lockRequest(repo, number, () => {
    const record = readRequestStrict(repo, number)
    const refused = (code: string, reason: string) => ({ ok: false as const, code, reason })
    if (
      record?.repo !== repo ||
      isInquiry(record) ||
      record.delivery_id === undefined ||
      (action.kind === "propose" && (record.from.repo !== action.senderRepo || record.from.run !== action.senderRun))
    ) {
      return refused("REQUEST-UNKNOWN", "요청을 찾을 수 없다")
    }
    const proposals = record.scope_proposals ?? []
    const existing = action.kind === "apply" ? undefined : proposals.find((proposal) => proposal.proposal_id === action.id)
    if (action.kind === "propose" && existing) {
      return existing.scope_version === action.scopeVersion && existing.body === action.body
        ? { ok: true as const, record }
        : refused("REQUEST-SCOPE-CONFLICT", "같은 제안 식별자의 내용이나 버전이 다르다")
    }
    if (action.kind === "answer" && existing && existing.decision !== "pending") {
      return existing.decision === action.decision && existing.reason === action.reason ? { ok: true as const, record } : refused("REQUEST-SCOPE-CONFLICT", "이미 결정한 제안의 답을 바꿀 수 없다")
    }
    if (isClosed(record.state)) return refused("REQUEST-CLOSED", "이미 끝난 요청이다")
    const current = record.scope_version ?? 1
    const expected = action.kind === "answer" ? existing?.scope_version : action.scopeVersion
    if (expected === undefined) return refused("REQUEST-SCOPE-UNKNOWN", "범위 변경 제안을 찾을 수 없다")
    if (current !== expected) return refused("REQUEST-SCOPE-VERSION-MISMATCH", "현재 범위 버전을 다시 확인한다")
    if (action.kind === "apply") {
      if ((record.applied_scope_version ?? 1) === current) return { ok: true as const, record }
      return { ok: true as const, record: updateResponse(record, { applied_scope_version: current }) }
    }
    if (action.kind === "answer" && action.decision === "accepted" && requestIsClosing(record)) {
      return refused("REQUEST-FINISHING", "요청 완료가 진행 중이다. 끝난 뒤 상태를 다시 조회한다")
    }
    const side: ScopeNotice = action.kind === "propose" ? "to" : "from"
    const changes: Partial<RequestRecord> = side === "from" && record.from.run === null ? {} : { pending_scope_notices: [...new Set([...(record.pending_scope_notices ?? []), side])] }
    if (action.kind === "propose") {
      changes.scope_proposals = [...proposals, { proposal_id: action.id, scope_version: current, body: action.body, decision: "pending", reason: null }]
    } else {
      const answered = proposals.map((proposal) => (proposal === existing ? { ...proposal, decision: action.decision, reason: action.reason } : proposal))
      changes.scope_proposals = action.decision === "accepted" ? rejectPending(answered, "다른 제안을 받아 범위가 바뀌었다") : answered
      if (action.decision === "accepted") {
        changes.scope_version = current + 1
        changes.scope_body = existing!.body
        changes.pending_done = null
      }
    }
    const updated = updateResponse(record, changes)
    return { ok: true as const, record: updated }
  })
}

// 완료를 판단할 때 볼 자리. board 는 요청 항목이 든 보드 파일이고, 주지 않으면 저장소 설정의 보드다.
// finishing 은 지금 마무리하는 PR 이다. --board-id 로 항목을 직접 준 마무리는 그 항목이 제외한 PR 이어도 자기 머지를 근거로 쓴다
type EvidenceScope = { board?: string; finishing?: string }

const prOfUrl = (url: string): string => url.split("/").at(-1) ?? ""

// 요청의 PR 근거에서 요청 항목이 제외한 PR(orch board ignore)의 것을 뺀다. 기록은 그대로 두므로 제외를 풀면 다시 센다.
// 보드를 읽지 못하거나 항목이 없으면 아무것도 빼지 않는다. 제외한 PR 인지 모르는 채로 완료 조건을 넓히지 않는다
export function completionEvidence(record: RequestRecord, scope: EvidenceScope = {}): PrEvidence[] {
  const evidence = record.pr_evidence ?? []
  const ignored = ignoredOfRequest(record, scope)
  return ignored.size ? evidence.filter((pr) => !ignored.has(prOfUrl(pr.url))) : evidence
}

function ignoredOfRequest(record: RequestRecord, scope: EvidenceScope): Set<string> {
  try {
    const item = readBoard(scope.board ?? realPath(boardPath(record.repo))).items.find((row) => row.id === record.board.to)
    const ignored = item ? ignoredPrs(record.repo, item) : new Set<string>()
    if (scope.finishing) ignored.delete(scope.finishing)
    return ignored
  } catch {
    return new Set()
  }
}

// 부른 쪽이 준 결과에서 제외한 PR 의 근거 주소를 뺀다. 근거가 없는 주소는 남겨 completionProblem 이 거절하게 한다
function countedResult(record: RequestRecord, result: RequestResult | undefined): RequestResult | undefined {
  const counted = new Set(completionEvidence(record).map((pr) => pr.url))
  const dropped = new Set((record.pr_evidence ?? []).map((pr) => pr.url).filter((url) => !counted.has(url)))
  return result && dropped.size ? { ...result, merged_prs: result.merged_prs.filter((url) => !dropped.has(url)) } : result
}

function resultFromEvidence(evidence: PrEvidence[]): RequestResult {
  const deployment = evidence.some((pr) => pr.deployment === "unknown") ? "unknown" : evidence.some((pr) => pr.deployment === "success") ? "success" : "not_required"
  return { merged_prs: evidence.map((pr) => pr.url), deployment, summary: null }
}

export function recordRequestPr(record: RequestRecord, evidence: PrEvidence): void {
  lockRequest(record.repo, record.number, () => {
    const latest = readRequestStrict(record.repo, record.number)
    if (!latest || isClosed(latest.state)) return
    const previous = latest.pr_evidence ?? []
    const same = previous.find((pr) => pr.url === evidence.url)
    if (same?.merge_commit === evidence.merge_commit && same.deployment === "success" && evidence.deployment !== "success") return
    if (same?.merge_commit === evidence.merge_commit && same.deploy_verdict && evidence.deployment === "unknown" && !evidence.deploy_verdict) return
    if (JSON.stringify(same) === JSON.stringify(evidence)) return
    const next = same ? previous.map((pr) => (pr === same ? evidence : pr)) : [...previous, evidence]
    const result = resultFromEvidence(next)
    if (JSON.stringify(latest.result) === JSON.stringify(result)) writeRequest({ ...latest, pr_evidence: next })
    else updateResponse(latest, { pr_evidence: next, result })
  })
}

function completionProblem(record: RequestRecord, action: RequestAction, completion: Omit<Completion, "knowledge">, scope: EvidenceScope = {}): Extract<AnswerResult, { ok: false }> | null {
  if (action !== "done" && action !== "fail") return null
  const { scopeVersion, result, deploymentRequired } = completion
  const scopeIssue = scopeCompletionProblem(record, scopeVersion, action === "done")
  if (scopeIssue) return scopeIssue
  const problem = (code: string) => completionRefusal(record, code)
  const counted = completionEvidence(record, scope)
  const evidence = resultFromEvidence(counted)
  const unconfirmed = (given: RequestResult) => unconfirmedRefusal(record, action, given, counted, deploymentRequired, completion.deployNotes ?? [])
  if (action === "fail")
    return result && (result.merged_prs.some((url) => !evidence.merged_prs.includes(url)) || (result.deployment !== "unknown" && result.deployment !== evidence.deployment))
      ? unconfirmed(result)
      : null
  if (record.pr_evidence?.length && !evidence.merged_prs.length) return allIgnoredRefusal(record)
  if (!result || (!result.merged_prs.length && !result.summary)) return problem("REQUEST-RESULT-REQUIRED")
  if (
    result.merged_prs.length !== evidence.merged_prs.length ||
    result.merged_prs.some((url) => !evidence.merged_prs.includes(url)) ||
    result.deployment === "unknown" ||
    result.deployment !== evidence.deployment ||
    (deploymentRequired && result.merged_prs.length > 0 && result.deployment !== "success")
  ) {
    return unconfirmed(result)
  }
  return null
}

// 결과가 기록한 근거와 다르다. 어긋난 칸과 다음에 할 일을 한 줄에 담는다. required 를 모르는 마무리 경로는 배포가 필요한지를 적지 않는다
function unconfirmedRefusal(
  record: RequestRecord,
  action: "done" | "fail",
  result: RequestResult,
  rows: PrEvidence[],
  required: boolean | undefined,
  notes: string[],
): Extract<AnswerResult, { ok: false }> {
  const recorded = resultFromEvidence(rows)
  // 마무리 경로의 결과는 기록에서 만든 것이라 `받은 값` 을 적지 않는다. fail 은 배포 설정을 읽지 않는다
  const answered = required !== undefined
  // fail 은 기록한 PR 을 다 적지 않아도 된다
  const missing = action === "done" ? recorded.merged_prs.filter((url) => !result.merged_prs.includes(url)) : []
  const extra = result.merged_prs.filter((url) => !recorded.merged_prs.includes(url))
  const repeated = action === "done" && !missing.length && !extra.length && result.merged_prs.length !== recorded.merged_prs.length
  const deploy =
    action === "fail"
      ? result.deployment !== "unknown" && result.deployment !== recorded.deployment
      : result.deployment === "unknown" || result.deployment !== recorded.deployment || (required === true && result.merged_prs.length > 0 && result.deployment !== "success")
  const pending = rows.filter((pr) => pr.deployment !== "success").map((pr) => `${pr.url} ${pr.deploy_verdict ?? pr.deployment}`)
  const cells = [
    missing.length ? `빠진 PR ${missing.join(", ")}` : "",
    extra.length ? `남는 PR ${extra.join(", ")}` : "",
    repeated ? "merged_prs 에 같은 PR 이 겹친다" : "",
    deploy ? `배포 기록 ${recorded.deployment}${pending.length ? `(${pending.join(", ")})` : ""}${answered ? `, 받은 값 ${result.deployment}` : ""}` : "",
    deploy && answered && action === "done" && rows.length ? (required ? "배포가 필요한 저장소다" : "배포가 필요 없는 저장소다") : "",
    ...(deploy ? notes : []),
  ].filter(Boolean)
  const steps: string[] = []
  if (missing.length || extra.length || repeated) steps.push("merged_prs 에는 머지를 확인한 이 저장소의 PR 을 한 번씩 모두 적고, 다른 저장소의 PR 은 summary 에 적는다")
  if (deploy && (rows.length || !extra.length)) {
    const knowledge = '--knowledge <후보 id> 나 --no-knowledge "<이유>"'
    const command = (verb: string, rest: string) => `\`${orchWord()} request ${verb} ${record.id} --repo ${shQuote(record.repo)} ${rest} ${knowledge}\``
    const config = required === false ? "설정에 finish.deploy_workflow 와 deploy_branch 를 적는다. " : ""
    if (action === "fail") steps.push(`fail 의 deployment 에는 unknown 이나 기록한 값 ${recorded.deployment} 을 적는다`)
    else if (recorded.deployment === "success") steps.push("deployment 를 success 로 적는다")
    // PR 이 없으면 머지 커밋이 없어 배포 실행으로 확인할 것이 없다
    else if (!rows.length || (recorded.deployment === "not_required" && !required)) steps.push("deployment 를 not_required 로 적는다")
    else {
      const done = command("done", "--scope-version <버전> --result-file <JSON>")
      steps.push(`${config}머지 커밋이 든 성공한 배포 실행의 주소를 summary 에, success 를 deployment 에 적고 ${done} 을 다시 부른다`)
      steps.push(`배포를 확인하지 못했으면 ${command("fail", '--reason "<이유>"')} 로 남긴다`)
    }
  }
  const line = `REQUEST-RESULT-UNCONFIRMED ${record.id} ${cells.join(" · ")}`
  return { ok: false, code: 3, line: withNext(line, steps.join(". ") || null) }
}

const NO_EVIDENCE = "연결된 PR의 머지 근거가 없다"

// PR 근거가 모두 항목에서 제외한 PR 의 것이다. PR 없이 끝난 요청으로 보고 닫지 않는다. 연동 요청은 결과 없이 닫지 못한다
function allIgnoredRefusal(record: RequestRecord): Extract<AnswerResult, { ok: false }> {
  const release = `이 요청의 PR 이 맞으면 ${orchWord()} board pr-row ${record.board.to} <번호> --move <PR> 이나 ${orchWord()} board step ${record.board.to} <번호> text "<글>" --on "<PR> <사건>" 으로 제외를 풀고 다시 닫는다`
  const plain =
    record.delivery_id === undefined
      ? `. 아니면 결과 없이 ${orchWord()} request done ${record.id} --repo ${shQuote(record.repo)} --reason "<이유>" --knowledge <후보 id> 나 --no-knowledge "<이유>" 로 닫는다`
      : ""
  return { ok: false, code: 3, line: withNext(`REQUEST-WORK-REMAINING ${record.id} ${NO_EVIDENCE}(모두 항목에서 제외했다)`, release + plain) }
}

function completionRefusal(record: RequestRecord, reason: string): Extract<AnswerResult, { ok: false }> {
  return { ok: false, code: 3, line: `${reason} ${record.id}` }
}

function scopeCompletionProblem(record: RequestRecord, expected: number | undefined, done: boolean) {
  const current = record.scope_version ?? 1
  // 빠진 인자는 버전 불일치가 아니라 사용 오류다. 명령은 종료 코드 2 와 REQUEST-USAGE 로 알린다
  if (done && expected === undefined) return { ok: false as const, code: 2 as const, line: `REQUEST-USAGE ${record.id} done 에는 확인한 범위 버전(--scope-version)이 필요하다` }
  if ((done || expected !== undefined) && current !== expected) return completionRefusal(record, "REQUEST-SCOPE-VERSION-MISMATCH")
  if (done && !canFinishScope(current, record.applied_scope_version ?? 1, expected)) return completionRefusal(record, "REQUEST-SCOPE-NOT-APPLIED")
  return null
}

const closingClaim = (record: RequestRecord): StateFile => stateFile(record.repo, "requests", "closing", record.id)

// 요청 잠금에서만 부른다. 남은 실행권은 프로세스가 끝났으면 회수할 수 있다.
function requestIsClosing(record: RequestRecord): boolean {
  const file = closingClaim(record)
  if (!file.read(existsSync)) return false
  const taken = takeClaim(file)
  if (taken.kind !== "taken") return true
  releaseClaim(taken.claim)
  return false
}

// 범위와 배포를 확인한 마무리만 외부 완료 훅을 실행한다. 훅에서 기다리는 동안 새 범위 수락이나 다른 완료가 끼어들지 못하도록 실행권을 쥔다.
export function startRequestFinish(snapshot: RequestRecord, final: boolean, scope: EvidenceScope = {}) {
  return lockRequest(snapshot.repo, snapshot.number, () => {
    const record = readRequestStrict(snapshot.repo, snapshot.number)
    if (!record) return { line: `REQUEST-UNKNOWN ${snapshot.id}` }
    // 끝난 요청에는 새 근거를 적지 않아(recordRequestPr) 완료 조건을 보면 다시 돌려도 계속 막힌다. 남은 보드는 finishDeliveryRequest 가 닫는다
    if (isClosed(record.state)) return {}
    const scopeVersion = snapshot.scope_version ?? 1
    const problem = final
      ? completionProblem(record, "done", { scopeVersion, result: resultFromEvidence(completionEvidence(record, scope)) }, scope)
      : scopeCompletionProblem(record, scopeVersion, true)
    if (problem) return { line: problem.line }
    if (!final) return {}
    const taken = takeClaim(closingClaim(record))
    if (taken.kind !== "taken") return { line: `REQUEST-FINISHING ${record.id}` }
    return { release: () => releaseClaim(taken.claim) }
  })
}

function directWorkProblem(record: RequestRecord): string | null {
  const evidence = completionEvidence(record)
  const prs = new Set(evidence.map((pr) => Number(prOfUrl(pr.url))))
  // 기록을 읽지 못하면 할 일이 없다고 보지 않는다. PR 근거가 없는 요청에는 걸릴 할 일이 없어 읽지 않는다
  try {
    if (prs.size && peekFollowups(record.repo).some((item) => prs.has(item.pr) && item.done_at === null)) return "후속 작업이 남아 있다"
  } catch (e) {
    return `배포 뒤 할 일 기록을 읽지 못했다: ${(e as Error).message.replace(/\s+/g, " ")}`
  }
  // 공개 지식 요청은 보드 항목이 없다. 후보별 종결은 lib/records/knowledge-public-store.ts 가 본다
  if (isInquiry(record) || isPublicDelivery(record.delivery_id)) return null
  const file = realPath(boardPath(record.repo))
  let item
  try {
    item = readBoard(file).items.find((row) => row.id === record.board.to)
  } catch {
    return "보드를 읽지 못했다"
  }
  // 첫 보드 반영을 기다리는 요청에는 아직 알려진 계획이 없다.
  if (!item) return prs.size || record.board.pending?.includes("to") ? null : "머지된 PR 근거가 없다"
  if (boardWorkerRows(itemObject(item)).some((row) => row.status === "working")) return "작업 중인 worker가 있다"
  // PR 없이 끝나는 요청은 시작하지 않은 기본 단계 때문에 막지 않는다
  if (!unstartedSeed(record.repo, item) && stepsOf(item).steps.some((step) => !step.done)) return "끝나지 않은 보드 단계가 있다"
  // 항목에서 제외한 PR 은 근거를 묻지 않는다. 다만 걸린 PR 이 있는데 근거가 하나도 없으면 막는다. 근거가 모두 제외된 때는 completionProblem 이 먼저 막는다
  const linked = [...prNumbers(item.pr)]
  const ignored = ignoredPrs(record.repo, item)
  if (linked.some((pr) => evidence.length === 0 || (!ignored.has(pr) && !prs.has(Number(pr))))) return NO_EVIDENCE
  return null
}

// 보드 최종 갱신과 완료를 같은 요청 잠금 안에서 수행한다. 둘 사이에 새 범위를 수락할 수 없다.
export function finishDeliveryRequest(snapshot: RequestRecord, reason: string, by: string | null, closeBoard: () => boolean, scope: EvidenceScope = {}): AnswerResult | null {
  return lockRequest(snapshot.repo, snapshot.number, () => {
    const record = readRequestStrict(snapshot.repo, snapshot.number)
    if (!record || isClosed(record.state)) {
      closeBoard()
      return null
    }
    const completion = { scopeVersion: snapshot.scope_version ?? 1, result: resultFromEvidence(completionEvidence(record, scope)) }
    const checked = completionProblem(record, "done", completion, scope)
    if (checked) return checked
    if (!closeBoard()) return null
    // auto 는 막히지 않으므로 보드를 닫은 뒤 불러도 보드와 기록이 어긋나지 않는다
    return answerDelivery(record, "done", reason, by, new Date().toISOString(), completion.result, { mode: "auto" })
  })
}
