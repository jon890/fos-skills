// 사람 없는 원격 인스턴스의 사용자 결정 질문과 확인 요청을 그 기능을 넘긴 맥으로 보내고 답을 돌려받는다.
// 설계: docs/features/orch/instance-distribution/design.md 의 "질문 전달(PR4)". 꼴과 판정은 core/relay.ts, 기록은 lib/distribution/relay-records.ts 가 소유한다.
//
// 양쪽이 같은 코드를 쓰고, 역할은 기록의 role 이 정한다. 원격 쪽은 ask, 맥 쪽은 relay 다.
// 메시지는 인계와 같은 `orchestration send --on`(경계 래퍼를 지난다)로만 보낸다. 주소는 늘 그때의 저장소 경계 설정에서 상대 id 로 읽는다.
// 잠금: 기록을 바꾸는 함수는 모두 저장소 인계 잠금(lib/distribution/handoff-records.ts 의 lockFile) 안에서 부른다. --sync 가 이미 그 잠금을 잡고 돈다.
//   worker 에게 답을 전하는 일과 가져오기의 되돌림은 잠금 밖에서 한다(board-handoff.ts 의 runRelayFollowups).
//   전하는 일은 전달 잠금(deliverLockFile)을 따로 잡아 겹친 --sync 와 루프가 같은 답을 두 번 보내지 않게 한다.
//
// 원격 쪽
//   askRelay     받은 인계 기록을 찾고, 질문 검사(core/relay.ts 의 askProblems)와 비공개 낱말 검사 뒤 기록을 만들고 [orch 질문] 을 보낸다.
//                같은 항목에 같은 해시의 열린 질문이 있으면 번호를 새로 만들지 않고 worker 만 바꾼다(RELAY-SAME). --revise 는 다음 버전이다.
//                전한 worker 질문은 닫은 질문 기록(lib/coordinator/questions.ts 의 dismissQuestion, 이유 relayed <번호>)에 적는다.
//                그 항목의 첫 열린 질문이면 사건 단계(머지, 배포 등)를 뺀 보드 첫 미완료 단계를 wait "맥에 질문을 전하고 답을 기다린다" 로 바꾸고 원래 표시를 stepMark 에 남긴다.
//   closeRelay   원격 세션이나 worker 세션의 직접 답. open 일 때만 closed 로 바꾸고 [orch 질문 닫힘] 을 보낸다
//   받은 답      open 일 때만 적용한다. 되물음은 기록을 닫지 않는다
//   deliverAnswers  맥의 답이 있고 deliveredAt 이 없는 기록을 틱마다 찾아 질문한 worker 에게 전한다. 답을 적은 직후 끊겨도 다음 틱이 이어 간다.
//                보내기 전에 worker 의 메일함을 보아 이미 있는 답은 다시 보내지 않는다. 전하지 못하면 RELAY-ANSWER 로 한 번 알리고, 살아 있는 동안 알림 없이 다시 보낸다.
//                보낸 답이 갔는지 모르면(lib/pr/conflicts.ts 의 lostReason) 다시 보내지 않는다. 틱마다 메일함만 보아, 늦게 보이면 전한 것으로 적는다.
//                확인할 일은 알림이 Run 에 갈 때까지 틱마다 다시 낸다. 부르는 쪽이 보낸 뒤 answerTold 를 불러야 멈춘다.
//                그 worker 가 끝나면 한 번 더 알리고 멈춘다. 그 답은 코디네이터가 맡는다
//   받은 가져오기 열린 질문을 pull 로 닫아 알린 뒤 잠금 밖에서 PR3 의 되돌림을 부른다
// 맥 쪽
//   받은 질문    기록과 승인 카드 relay-<번호> 를 만들고 받음(open)을 보낸다. 카드를 올리지 못하면 받음을 보내지 않고 메시지를 처리하지 않은 채 둔다
//   answerRelay  답 줄 대조와 비공개 낱말 검사 뒤 [orch 답] 을 보내고 카드를 닫는다. 되물음(--followup)은 카드를 열어 둔다
//   받은 닫힘    기록을 closed 로 바꾸고 카드를 닫는다
// relayTick: 받음 회신 없이 30분이면 한 번 다시 보내고, 그 뒤 30분이면 한 번 알린다(원격 질문은 보드 단계에 무응답 표시). resendDue 는 바로 보낸다.
//   질문을 닫은 뒤 보드 단계를 되돌리기 전에 끊긴 기록(닫혔는데 stepMark 가 남음)도 이어서 되돌린다.
// relaySyncTick: 상주 루프의 분배 단계 맨 앞에서 분배 설정과 관계없이 --sync, relayTick, 주소 변경 알림, 장부 다시 만들기를 한다.
//
// 짧은 출력: RELAY-SENT <번호> <환경>, RELAY-SAME <번호>, RELAY-REFUSED <항목|번호> <이유>, RELAY-PRIVATE <항목|번호> <자리>,
//   RELAY-WAIT <번호> <이유>, RELAY-CLOSED-HERE <번호>, RELAY-ALREADY-CLOSED <번호> <이유>, RELAY-ANSWERED <번호>, RELAY-ANSWER-BLOCKED <번호> <안내>,
//   MISSING D2,D3, RELAY-QUESTION <번호> <환경> <이슈>, RELAY-FOLLOWUP <번호> <항목>, RELAY-ANSWER <번호> <항목>, RELAY-DELIVERED <번호> <dispatch>,
//   RELAY-CLOSED <번호> <설명>, RELAY-LATE <번호>, RELAY-RESENT <번호> <무엇>, RELAY-UNREACHABLE <번호> <항목>, RELAY-UNACKED <번호> <무엇>,
//   HANDOFF-PULL <항목> <인계> <환경>, HANDOFF-PULL-RECEIVED <항목> <인계>, HANDOFF-PULL-RESENT <항목> <인계>, HANDOFF-PULL-UNANSWERED <항목> <인계>

import { writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { parseStepMark } from "../../../../../extensions/work-board/hooks/step-marks.js"
import { applyAdd, applyCancel } from "../../core/approvals.ts"
import { missingAnswers } from "../../core/decision-blocks.ts"
import {
  answerVerdict,
  askProblems,
  bodyHash,
  FALLBACK_TEXT,
  formatRelay,
  nextSeq,
  questionVerdict,
  relayId,
  resendAction,
  splitRelayId,
  WAIT_ASKED,
  WAIT_UNREACHABLE,
  type AckMessage,
  type AckResult,
  type AnswerMessage,
  type ClosedBy,
  type ClosedMessage,
  type PullMessage,
  type QuestionMessage,
  type RelayKind,
  type RelayMessage,
} from "../../core/relay.ts"
import { previewSha, updateApprovals } from "../board/approvals.ts"
import { boardSteps, readBoard } from "../board/board.ts"
import { stagesOf } from "../../core/board-pr-stages.ts"
import { withoutFollowUpTurn } from "../../core/follow-up-turn.ts"
import { LIVE_DISPATCH } from "../../core/workers.ts"
import { parseEventTag } from "../../../../../extensions/work-board/hooks/event-tags.js"
import { writeBoard } from "../board/board-file.ts"
import type { BoardOp } from "../../../../../modules/work-board/ops.ts"
import { issueTitle, parseIssueUrl } from "./claims.ts"
import { deliverLockFile, lockFile, readRecord, readRecords, recordedAtOf, writeRecord, type Env, type HandoffRecord, type Peer } from "./handoff-records.ts"
import { unattended } from "../machine/machine-config.ts"
import { orcaJson } from "../orca.ts"
import { pathOf } from "../paths.ts"
import { lostReason } from "../pr/conflicts.ts"
import { findingsText, readListedWords, readPrivateWords, textFindings } from "../private-words.ts"
import { locked } from "../flock.ts"
import { dismissQuestion } from "../coordinator/questions.ts"
import { readRelay, readRelays, writeRelay, type RelayRecord } from "./relay-records.ts"
import { sendToWorker } from "../../worker/send-to-worker.ts"
import { makeFolder } from "../folder-place.ts"

export type Lines = string[]
export type Result = { code: number; lines: Lines }

const iso = (ms = Date.now()) => new Date(ms).toISOString()
const time = (value: string | undefined) => (value ? Date.parse(value) : null)
const oneLine = (text: string) => text.replace(/\s*\n\s*/g, " ").trim()

// ---- 보내기 ----

export function peerById(env: Env, id: string): Peer | undefined {
  return env.peers.find((p) => p.id === id)
}

export function sendRelay(env: Env, peerId: string, m: RelayMessage): { ok: true } | { ok: false; error: string } {
  const peer = peerById(env, peerId)
  if (!peer) return { ok: false, error: `상대 ${peerId} 가 저장소 경계 설정에 없다` }
  const { subject, body } = formatRelay(m)
  const done = orcaJson(["orchestration", "send", "--on", peer.environment, "--to", peer.coordinator, "--subject", subject, "--body", body])
  return done.ok ? { ok: true } : { ok: false, error: oneLine(done.error.split(body).join("<본문>")) }
}

function ack(env: Env, rec: { id: string; rev: number; peer: string }, of: AckMessage["of"], result: AckResult): void {
  // 받음을 보내지 못해도 보낸 쪽이 다시 보내므로 같은 받음을 그때 다시 보낸다
  sendRelay(env, rec.peer, { type: "ack", id: rec.id, rev: rec.rev, from: env.selfId, to: rec.peer, of, result })
}

function questionMessage(env: Env, rec: RelayRecord): QuestionMessage {
  return { type: "question", id: rec.id, rev: rec.rev, handoff: rec.handoff, issue: rec.issue, from: env.selfId, to: rec.peer, kind: rec.kind, hash: rec.hash, body: rec.body }
}

function answerMessage(env: Env, rec: RelayRecord): AnswerMessage {
  return {
    type: "answer",
    id: rec.id,
    rev: rec.rev,
    from: env.selfId,
    to: rec.peer,
    answerType: rec.answerType ?? "answer",
    hash: rec.answerHash ?? bodyHash(rec.answer ?? ""),
    body: rec.answer ?? "",
  }
}

function closedMessage(env: Env, rec: RelayRecord): ClosedMessage {
  return { type: "closed", id: rec.id, from: env.selfId, to: rec.peer, by: rec.closedBy ?? "session" }
}

function privateFindings(text: string, label: string): string | null {
  const found = textFindings(text, readPrivateWords(), label)
  return found.length > 0 ? findingsText(found) : null
}

// ---- 보드 단계 표시(원격 쪽) ----

function boardCall(env: Env, op: BoardOp): { ok: boolean; error: string } {
  const done = writeBoard(env.board, [op])
  return { ok: done.code === 0, error: (done.stderr || done.stdout).trim() }
}

// 열린 단계 가운데 표시를 바꿀 수 있는 첫 단계. 사건 단계(머지, 배포 등)는 표시를 거절당해 건너뛴다
function firstOpenStep(env: Env, item: string): { number: number; text: string } | null {
  const row = readBoard(env.board).find((found) => found.id === item)
  const events = new Set<number>(Object.values(row ? (stagesOf(row) ?? {}) : {}))
  return boardSteps(item, env.board)?.find((step) => !step.done && !events.has(step.number) && !parseEventTag(step.text)) ?? null
}

function markStep(env: Env, rec: RelayRecord, condition: string): Lines {
  if (!rec.item) return []
  const holder = readRelays(env.repo).find((r) => r.role === "ask" && r.item === rec.item && r.stepMark)
  const mark = holder?.stepMark
  const step = mark ? { number: mark.number } : firstOpenStep(env, rec.item)
  if (!step) return []
  if (!mark && "text" in step) {
    const parsed = parseStepMark(step.text) as { mark: "auto" | "ask" | "wait" | null; condition: string | null } | null
    rec.stepMark = { number: step.number, mark: parsed?.mark ?? null, condition: parsed?.condition ?? null }
    // 보드를 바꾸기 전에 원래 표시를 적는다. 그 사이에 끊기면 답을 받은 뒤 표시를 되돌리지 못한다
    writeRelay(env.repo, rec)
  }
  const done = boardCall(env, { kind: "step-mark", id: rec.item, number: String(step.number), mark: "wait", condition })
  return done.ok ? [] : [`RELAY-WAIT ${rec.id} 보드 단계 표시를 바꾸지 못했다: ${oneLine(done.error)}`]
}

// 항목의 열린 질문이 없으면 단계 표시를 원래대로 돌린다. 표시를 가진 기록이 닫혔는데 다른 질문이 열려 있으면 표시를 그 기록으로 옮긴다
function settleStep(env: Env, item: string | undefined): Lines {
  if (!item) return []
  const all = readRelays(env.repo).filter((r) => r.role === "ask" && r.item === item)
  const holder = all.find((r) => r.stepMark)
  if (!holder?.stepMark) return []
  const open = all.filter((r) => r.state === "open")
  if (open.length > 0) {
    if (holder.state !== "open") {
      open[0].stepMark = holder.stepMark
      delete holder.stepMark
      writeRelay(env.repo, open[0])
      writeRelay(env.repo, holder)
    }
    return []
  }
  const { number, mark, condition } = holder.stepMark
  const done = boardCall(env, { kind: "step-mark", id: item, number: String(number), mark: mark ?? "plain", ...(mark === "wait" && condition ? { condition } : {}) })
  delete holder.stepMark
  writeRelay(env.repo, holder)
  return done.ok ? [] : [`RELAY-WAIT ${holder.id} 보드 단계 표시를 되돌리지 못했다: ${oneLine(done.error)}`]
}

// ---- 승인 카드(맥 쪽) ----

const cardId = (id: string) => `relay-${id}`

function cardPreview(repo: string, rec: RelayRecord, environment: string): string {
  const file = join(pathOf("previews", repo), cardId(rec.id), `r${rec.rev}.md`)
  makeFolder(dirname(file))
  const how = rec.kind === "notice" ? "원격 인스턴스 세션에서 답한다. 맥에서 답을 보내지 않는다." : `답은 \`orch relay answer ${rec.id} --answer <답>\` 으로 보낸다.`
  writeFileSync(
    file,
    [`# [원격 ${environment}] ${rec.title ?? rec.issue} 질문`, "", `- 질문 번호: ${rec.id} (버전 ${rec.rev})`, `- 이슈: ${rec.issue}`, `- 종류: ${rec.kind}`, "", rec.body, "", how, ""].join("\n"),
  )
  return file
}

function cardAdd(repo: string, rec: RelayRecord, environment: string, runId: string, replace: boolean): void {
  const preview = cardPreview(repo, rec, environment)
  const sha256 = previewSha(preview)
  if (!sha256) throw new Error(`미리보기를 읽지 못했다: ${preview}`)
  const then = rec.kind === "notice" ? "원격 인스턴스 세션에서 답한다" : `orch relay answer ${rec.id}`
  const added = updateApprovals(
    repo,
    (file, now) => {
      const result = applyAdd(
        file,
        {
          id: cardId(rec.id),
          title: `[원격 ${environment}] ${rec.title ?? rec.issue} 질문`,
          kind: "spec",
          run: runId,
          terminal: null,
          preview: { path: preview, sha256 },
          item: null,
          step: null,
          then,
          real: null,
          command: null,
          links: [],
          keepOpen: !replace,
          replaceKind: true,
          replace,
        },
        now,
      )
      return { file: result.file, result }
    },
    { recoverBroken: true },
  )
  if ("error" in added) throw new Error(`카드 ${cardId(rec.id)} 를 올리지 못했다(열린 ${added.openKind} 대기)`)
  rec.card = cardId(rec.id)
  rec.run = runId
}

function cardClose(repo: string, rec: RelayRecord, reason: string): void {
  if (!rec.card) return
  try {
    updateApprovals(repo, (file, now) => {
      const next = applyCancel(file, rec.card!, reason, now)
      return { file: "file" in next ? next.file : file, result: null }
    })
  } catch {
    // 카드 파일을 고치지 못해도 기록은 닫는다. 카드는 정기 정리와 사람이 거둔다
  }
}

// ---- 원격 쪽: 질문 보내기 ----

export type AskOptions = { item?: string; body?: string; kind: RelayKind; dispatch?: string; message?: string; revise?: string; fallback?: boolean }

function receivedOf(env: Env, item: string): HandoffRecord | null {
  const row = readBoard(env.board).find((r) => r.id === item) as Record<string, unknown> | undefined
  const issue = typeof row?.issue === "string" ? row.issue : ""
  return (
    readRecords(env.repo)
      .filter((r) => r.role === "receive" && (r.item === item || (issue !== "" && r.issue === issue)))
      .sort((a, b) => recordedAtOf(b) - recordedAtOf(a))[0] ?? null
  )
}

// 맥에 전한 worker 질문을 닫은 질문으로 적는다. 질문은 이미 보냈으므로, 적지 못해도 보낸 결과와 worker 안내를 잃지 않게 이유만 알린다
function dismissRelayed(message: string, id: string): void {
  try {
    dismissQuestion(message, `relayed ${id}`)
  } catch (e) {
    process.stderr.write(`orch relay: ${message} 를 닫은 질문으로 적지 못했다: ${(e as Error).message}\n`)
  }
}

// 부르는 쪽은 저장소 인계 잠금 안에서 부른다. notify 는 잠금 밖에서 질문한 worker 에게 알릴 안내다
export function askRelay(env: Env, opts: AskOptions): Result & { notify?: { dispatch: string; id: string } } {
  const lines: Lines = []
  const refuse = (who: string, why: string): Result => ({ code: 1, lines: [...lines, `RELAY-REFUSED ${who} ${why}`] })
  let previous: RelayRecord | null = null
  if (opts.revise) {
    previous = readRelay(env.repo, opts.revise)
    if (!previous || previous.role !== "ask") return refuse(opts.revise, "이 인스턴스가 보낸 질문 기록이 없다")
    if (previous.state !== "open") return refuse(opts.revise, "이미 닫힌 질문이다. 새 질문으로 보낸다")
  }
  const item = previous?.item ?? opts.item
  if (!item) return refuse("-", "항목이 없다")
  if (!readBoard(env.board).some((r) => r.id === item)) return refuse(item, `보드에 항목이 없다`)
  const received = receivedOf(env, item)
  if (!received) return refuse(item, "넘겨받은 기능이 아니다(받은 인계 기록이 없다). 이 머신에서 사용자에게 직접 묻는다")
  const peer = peerById(env, received.peer.id)
  if (!peer) return refuse(item, `받은 인계 ${received.id} 의 상대(${received.peer.id})가 저장소 경계 설정에 없다`)
  if (unattended() && readListedWords().length === 0) return refuse(item, "사람 없는 인스턴스인데 비공개 낱말 목록이 없어 질문을 보내지 않는다")
  const kind: RelayKind = opts.fallback ? "notice" : opts.kind
  const body = opts.fallback ? FALLBACK_TEXT : (opts.body ?? "").trim()
  const problems = opts.fallback ? [] : askProblems(kind, body)
  if (problems.length > 0) return { code: 1, lines: problems.map((p) => `RELAY-REFUSED ${previous?.id ?? item} ${p}`) }
  const hit = privateFindings(body, "질문")
  if (hit) return { code: 1, lines: [`RELAY-PRIVATE ${previous?.id ?? item} ${hit}. 뜻을 바꾸지 않고 풀어 써 다시 부른다. 다시 걸리면 --fallback 으로 고정 문장만 보낸다`] }
  const hash = bodyHash(body)
  const all = readRelays(env.repo)
  const worker = opts.dispatch && opts.message ? { dispatch: opts.dispatch, message: opts.message } : undefined
  let rec: RelayRecord
  if (previous) {
    rec = { ...previous, kind, rev: previous.rev + 1, body, hash, ...(worker ? { worker } : {}) }
    for (const key of ["sentAt", "retriedAt", "ackedAt", "unreachableAt", "followup", "followupHash", "resendDue"] as const) delete rec[key]
  } else {
    const same = all.find((r) => r.role === "ask" && r.item === item && r.state === "open" && r.hash === hash)
    if (same) {
      // 다시 띄운 worker 가 같은 결정을 다시 물었다. 번호를 새로 만들지 않고 질문한 worker 만 바꾼다
      if (worker) same.worker = worker
      writeRelay(env.repo, same)
      // 앞 호출이 표시하기 전에 끊겼으면 보드 표시가 빠져 있다. 같은 항목의 다른 질문이 표시를 가졌으면 그 표시를 둔다
      const holder = all.find((r) => r.role === "ask" && r.item === item && r.stepMark)
      if (!same.unreachableAt && (!holder || holder === same)) lines.push(...markStep(env, same, WAIT_ASKED))
      if (opts.message) dismissRelayed(opts.message, same.id)
      return { code: 0, lines: [...lines, `RELAY-SAME ${same.id}`], ...(worker ? { notify: { dispatch: worker.dispatch, id: same.id } } : {}) }
    }
    const id = relayId(
      received.id,
      nextSeq(
        all.map((r) => r.id),
        received.id,
      ),
    )
    rec = { version: 1, id, role: "ask", handoff: received.id, issue: received.issue, item, peer: peer.id, kind, rev: 1, body, hash, state: "open", ...(worker ? { worker } : {}), updatedAt: "" }
  }
  rec.sentAt = iso()
  // 보내기 전에 적는다. 보낸 뒤 끊겨 기록이 없으면 다음 질문이 같은 번호와 버전을 다시 써서 맥이 낮은 버전으로 보고 버린다.
  // 끊긴 질문은 resendDue 가 남아 다음 틱이 다시 보내고, 이미 닿았으면 맥이 같은 질문으로 알아본다
  rec.resendDue = true
  writeRelay(env.repo, rec)
  // 보드 표시도 보내기 전에 바꾼다. 보내다 끊기면 다시 물은 질문은 첫 질문이 아니어서 표시할 기회가 없다.
  // 고쳐 보낼 때 앞 버전에 무응답 표시가 있으면 새 버전은 무응답 시각을 지우고 다시 세므로 표시도 함께 되돌린다
  const openOfItem = readRelays(env.repo).filter((r) => r.role === "ask" && r.item === item && r.state === "open")
  if (previous ? previous.unreachableAt : openOfItem.length === 1) {
    lines.push(...markStep(env, rec, WAIT_ASKED))
    writeRelay(env.repo, rec)
  }
  const sent = sendRelay(env, peer.id, questionMessage(env, rec))
  if (sent.ok) delete rec.resendDue
  else {
    lines.push(`RELAY-WAIT ${rec.id} 질문을 보내지 못했다: ${sent.error}. 다음 틱에 다시 보낸다`)
  }
  writeRelay(env.repo, rec)
  if (opts.message) dismissRelayed(opts.message, rec.id)
  lines.push(`RELAY-SENT ${rec.id} ${peer.environment}`)
  return { code: 0, lines, ...(worker ? { notify: { dispatch: worker.dispatch, id: rec.id } } : {}) }
}

// 원격 세션이나 worker 세션이 직접 받은 답을 적용하기 전에 부른다. 기록을 먼저 바꾼 쪽만 적용한다
export function closeRelay(env: Env, id: string, by: "session" | "worker", answer: string): Result {
  const rec = readRelay(env.repo, id)
  if (!rec || rec.role !== "ask") return { code: 1, lines: [`RELAY-REFUSED ${id} 이 인스턴스가 보낸 질문 기록이 없다`] }
  if (rec.state === "answered") return { code: 1, lines: [`RELAY-ALREADY-CLOSED ${id} 맥의 답을 이미 적용했다. 그 답을 따르고 사용자에게 세션의 답은 적용하지 않았다고 알린다`] }
  if (rec.state === "closed") return { code: 1, lines: [`RELAY-ALREADY-CLOSED ${id} 이미 닫힌 질문이다`] }
  rec.state = "closed"
  rec.answeredBy = by
  rec.closedBy = by
  rec.answer = answer
  rec.closedSentAt = iso()
  const lines = [`RELAY-CLOSED-HERE ${id}`]
  const sent = sendRelay(env, rec.peer, closedMessage(env, rec))
  if (!sent.ok) {
    rec.resendDue = true
    lines.push(`RELAY-WAIT ${id} 닫힘 알림을 보내지 못했다: ${sent.error}. 다음 틱에 다시 보낸다`)
  }
  writeRelay(env.repo, rec)
  lines.push(...settleStep(env, rec.item))
  return { code: 0, lines }
}

// ---- 맥 쪽: 답 보내기 ----

export function answerRelay(env: Env, id: string, answer: string, opts: { followup?: boolean; via?: "chat" | "card" } = {}): Result {
  const rec = readRelay(env.repo, id)
  if (!rec || rec.role !== "relay") return { code: 1, lines: [`RELAY-REFUSED ${id} 이 맥이 받은 질문 기록이 없다`] }
  if (rec.kind === "notice") return { code: 1, lines: [`RELAY-REFUSED ${id} 알림 종류는 원격 인스턴스 세션에서 답한다`] }
  if (rec.state !== "open") return { code: 1, lines: [`RELAY-REFUSED ${id} 이미 닫힌 질문이다`] }
  const text = answer.trim()
  if (!text) return { code: 2, lines: [`RELAY-REFUSED ${id} 답이 비었다`] }
  if (rec.kind === "decision" && !opts.followup) {
    const missing = missingAnswers(rec.body, text)
    if (missing.length > 0) return { code: 1, lines: [`MISSING ${missing.join(",")}`] }
  }
  const hit = privateFindings(text, "답")
  if (hit) {
    rec.blocked = (rec.blocked ?? 0) + 1
    writeRelay(env.repo, rec)
    return { code: 1, lines: [rec.blocked >= 2 ? `RELAY-ANSWER-BLOCKED ${id} 원격 인스턴스 세션에서 답한다` : `RELAY-PRIVATE ${id} ${hit}. 뜻을 바꾸지 않고 풀어 써 다시 부른다`] }
  }
  rec.answer = text
  rec.answerHash = bodyHash(text)
  rec.answerType = opts.followup ? "followup" : "answer"
  rec.answerSentAt = iso()
  for (const key of ["answerRetriedAt", "answerAckedAt", "answerNoticedAt", "resendDue"] as const) delete rec[key]
  const lines: Lines = []
  const sent = sendRelay(env, rec.peer, answerMessage(env, rec))
  if (!sent.ok) {
    rec.resendDue = true
    lines.push(`RELAY-WAIT ${id} 답을 보내지 못했다: ${sent.error}. 다음 틱에 다시 보낸다`)
  }
  if (!opts.followup) {
    rec.state = "answered"
    rec.answeredBy = "mac"
    cardClose(env.repo, rec, opts.via === "card" ? "done" : "chat")
  }
  writeRelay(env.repo, rec)
  lines.push(`RELAY-ANSWERED ${id}`)
  return { code: 0, lines }
}

// ---- 받은 메시지 ----

export type Incoming = { messageId: string; message: RelayMessage; peer: Peer; runId: string; offline: boolean }
// held 는 상대 등록을 고치거나 미룬 인계 요청을 받으면 결과가 바뀌는 거절이다. 부르는 쪽이 읽은 것으로 적지 않고 알림은 한 번만 낸다
export type Outcome = { outcome: "done" | "retry" | "held"; lines: Lines }

const skip = (messageId: string, why: string, held = false): Outcome => ({ outcome: held ? "held" : "done", lines: [`HANDOFF-SKIP ${messageId} ${why}`] })

// --sync 가 질문 전달 제목의 메시지를 넘긴다. 보낸 쪽 장치나 터미널은 --sync 가 이미 등록한 상대(peer)로 확인했다
export function handleRelayMessage(env: Env, input: Incoming): Outcome {
  const { message: m, peer, messageId } = input
  if (m.from !== peer.id || m.to !== env.selfId) return skip(messageId, "질문 전달의 보낸 맥이나 받는 맥이 등록한 값과 다르다", true)
  switch (m.type) {
    case "question":
      return receiveQuestion(env, m, input)
    case "answer":
      return receiveAnswer(env, m, peer, messageId)
    case "ack":
      return receiveAck(env, m, peer, messageId)
    case "closed":
      return receiveClosed(env, m, peer, messageId)
    case "pull":
      return receivePull(env, m, peer, messageId)
  }
}

function receiveQuestion(env: Env, m: QuestionMessage, input: Incoming): Outcome {
  const sent = readRecord(env.repo, m.handoff)
  if (!sent || sent.role !== "send" || sent.peer.id !== input.peer.id) return skip(input.messageId, `이 맥이 그 상대로 보낸 인계 ${m.handoff} 의 기록이 없다`, sent?.role === "send")
  const rec = readRelay(env.repo, m.id)
  if (rec && (rec.role !== "relay" || rec.peer !== input.peer.id)) return skip(input.messageId, `질문 ${m.id} 의 기록이 그 상대의 것이 아니다`, rec.peer !== input.peer.id)
  const verdict = questionVerdict(rec, m)
  const environment = input.peer.environment
  if (verdict === "duplicate") {
    ack(env, rec!, "question", rec!.state === "closed" ? "already-closed" : "open")
    return { outcome: "done", lines: [] }
  }
  if (verdict === "stale" || verdict === "closed") {
    ack(env, { ...rec!, rev: m.rev }, "question", verdict === "stale" ? "stale" : "already-closed")
    return { outcome: "done", lines: [] }
  }
  let title = rec?.title
  if (!title) {
    const issue = parseIssueUrl(m.issue)
    title = issue ? `이슈 #${issue.number}` : m.issue
    if (issue && !input.offline) {
      try {
        title = issueTitle(env.repo, issue) || title
      } catch {
        // 제목을 읽지 못하면 이슈 번호로 둔다
      }
    }
  }
  const next: RelayRecord = rec
    ? { ...rec, kind: m.kind, rev: m.rev, body: m.body, hash: m.hash, state: "open" }
    : { version: 1, id: m.id, role: "relay", handoff: m.handoff, issue: m.issue, peer: input.peer.id, kind: m.kind, rev: m.rev, body: m.body, hash: m.hash, title, state: "open", updatedAt: "" }
  for (const key of ["answer", "answerHash", "answerType", "answeredBy", "answerSentAt", "answerRetriedAt", "answerAckedAt", "answerNoticedAt", "blocked", "resendDue"] as const) delete next[key]
  try {
    cardAdd(env.repo, next, environment, input.runId, verdict === "newer")
  } catch (e) {
    return { outcome: "retry", lines: [`RELAY-WAIT ${m.id} 승인 카드를 올리지 못해 받음을 보내지 않았다: ${oneLine((e as Error).message)}. 다음 --sync 에서 다시 본다`] }
  }
  writeRelay(env.repo, next)
  ack(env, next, "question", "open")
  return { outcome: "done", lines: [`RELAY-QUESTION ${m.id} ${environment} ${m.issue}`] }
}

function receiveAnswer(env: Env, m: AnswerMessage, peer: Peer, messageId: string): Outcome {
  const rec = readRelay(env.repo, m.id)
  if (!rec || rec.role !== "ask" || rec.peer !== peer.id) return skip(messageId, `이 인스턴스가 그 상대로 보낸 질문 ${m.id} 의 기록이 없다`, rec?.role === "ask")
  const verdict = answerVerdict(rec, m)
  const reply = (result: AckResult) => ack(env, { ...rec, rev: m.rev }, "answer", result)
  if (verdict === "again") {
    reply("applied")
    return { outcome: "done", lines: [] }
  }
  if (verdict === "already-closed") {
    reply("already-closed")
    return { outcome: "done", lines: [] }
  }
  if (verdict === "stale") {
    reply("stale")
    return { outcome: "done", lines: [] }
  }
  if (verdict === "followup-again") {
    reply("open")
    return { outcome: "done", lines: [] }
  }
  if (verdict === "followup") {
    rec.followup = m.body
    rec.followupHash = m.hash
    writeRelay(env.repo, rec)
    reply("open")
    return { outcome: "done", lines: [`RELAY-FOLLOWUP ${m.id} ${rec.item ?? "-"}`] }
  }
  rec.state = "answered"
  rec.answeredBy = "mac"
  rec.answer = m.body
  rec.answerHash = m.hash
  writeRelay(env.repo, rec)
  const lines = settleStep(env, rec.item)
  reply("applied")
  // 질문한 worker 에게 전하거나 RELAY-ANSWER 로 알리는 일은 잠금을 푼 뒤 deliverAnswers 가 이 기록을 보고 한다
  return { outcome: "done", lines }
}

function receiveAck(env: Env, m: AckMessage, peer: Peer, messageId: string): Outcome {
  const rec = readRelay(env.repo, m.id)
  if (!rec || rec.peer !== peer.id) return skip(messageId, `질문 ${m.id} 의 기록이 그 상대의 것이 아니다`, Boolean(rec))
  const at = iso()
  const lines: Lines = []
  if (m.of === "question" && rec.role === "ask") {
    if (m.rev < rec.rev) return { outcome: "done", lines: [] }
    rec.ackedAt ??= at
    if (rec.unreachableAt) {
      delete rec.unreachableAt
      if (rec.state === "open") lines.push(...markStep(env, rec, WAIT_ASKED))
    }
  } else if (m.of === "answer" && rec.role === "relay") {
    if (m.rev < rec.rev) return { outcome: "done", lines: [] }
    // 받음 open 은 되물음에만, applied 는 최종 답에만 온다. 되물음 뒤 보낸 최종 답을 늦게 읽은 되물음의 받음으로 확인 처리하면 최종 답을 다시 보내지 않는다.
    // already-closed 와 stale 은 둘 다에 온다. 원격의 질문이 이미 닫혔거나 새 버전이라 어느 쪽도 적용되지 않는다
    if (m.result === (rec.answerType === "followup" ? "applied" : "open")) return { outcome: "done", lines: [] }
    // 원격이 먼저 닫혀 맥의 답을 적용하지 않았다. 닫힘 알림이 먼저 왔어도 늦은 답이라는 사실은 한 번 알린다
    if (m.result === "already-closed" && !rec.answerAckedAt) {
      rec.state = "closed"
      cardClose(env.repo, rec, "late")
      lines.push(`RELAY-LATE ${m.id}`)
    }
    rec.answerAckedAt ??= at
  } else if (m.of === "closed" && rec.role === "ask") {
    rec.closedAckedAt ??= at
  } else return skip(messageId, `받음 ${m.of} 이 질문 ${m.id} 의 역할과 맞지 않는다`)
  writeRelay(env.repo, rec)
  return { outcome: "done", lines }
}

const CLOSED_TEXT: Record<ClosedBy, string> = { session: "원격 세션에서 답했다", worker: "원격 세션에서 답했다", pull: "맥으로 가져왔다" }

function receiveClosed(env: Env, m: ClosedMessage, peer: Peer, messageId: string): Outcome {
  const found = readRelay(env.repo, m.id)
  if (found && (found.role !== "relay" || found.peer !== peer.id)) return skip(messageId, `질문 ${m.id} 의 기록이 그 상대의 것이 아니다`, found.peer !== peer.id)
  const rec = found ?? closedBeforeQuestion(env, m, peer)
  if (!rec) return skip(messageId, `이 맥이 그 상대로 보낸 인계의 질문 ${m.id} 이 아니다`)
  const lines: Lines = []
  if (rec.state !== "closed") {
    rec.state = "closed"
    rec.closedBy = m.by
    cardClose(env.repo, rec, "closed")
    writeRelay(env.repo, rec)
    lines.push(`RELAY-CLOSED ${m.id} ${CLOSED_TEXT[m.by]}`)
  }
  // 질문보다 먼저 남긴 닫힌 기록은 버전이 0 이다. 받음의 버전은 1 부터라 0 으로 보내면 원격이 꼴이 틀렸다고 버린다
  ack(env, { ...rec, rev: Math.max(rec.rev, 1) }, "closed", "applied")
  return { outcome: "done", lines }
}

// 질문보다 닫힘 알림을 먼저 처리했다(승인 카드를 올리지 못해 질문이 다음 --sync 로 미뤄진 경우). 그 상대로 보낸 인계의 질문이면
// 닫힌 기록을 먼저 남긴다. 늦게 처리되는 질문은 버전 0 의 닫힌 기록을 보고 already-closed 로 회신하고 카드를 열지 않는다
function closedBeforeQuestion(env: Env, m: ClosedMessage, peer: Peer): RelayRecord | null {
  const handoff = splitRelayId(m.id)?.handoff
  const sent = handoff ? readRecord(env.repo, handoff) : null
  if (!handoff || !sent || sent.role !== "send" || sent.peer.id !== peer.id) return null
  return { version: 1, id: m.id, role: "relay", handoff, issue: sent.issue, peer: peer.id, kind: "decision", rev: 0, body: "", hash: "", state: "open", updatedAt: "" }
}

// 원격 쪽이 가져오기 요청을 받았다. 열린 질문을 닫아 알리고 되돌림은 잠금 밖에서 한다. 되돌림을 마친 뒤 온 요청은 무시한다
function receivePull(env: Env, m: PullMessage, peer: Peer, messageId: string): Outcome {
  const received = readRecord(env.repo, m.id)
  // 기록이 없으면 인계 요청이 아직 처리되지 않았을 수 있다(GitHub 에 닿지 않는 틱, 다음 --sync 로 미룬 요청). 끝내면 인계를 받은 뒤 되돌리지 않는다.
  // 인계를 받으면 저절로 풀리므로, 상대 등록을 고치라고 알리는 HANDOFF-SKIP 대신 기록에만 남는 HANDOFF-WAIT 를 한 번 낸다
  if (!received) return { outcome: "held", lines: [`HANDOFF-WAIT ${m.id} 가져오기 요청이 왔지만 그 인계를 아직 받지 않았다. 인계를 받은 뒤 이어 간다`] }
  if (received.role !== "receive" || received.peer.id !== peer.id) return skip(messageId, `이 인스턴스가 그 상대에게서 받은 인계 ${m.id} 의 기록이 없다`, received.role !== "send")
  if (received.pullDoneAt) return { outcome: "done", lines: [] }
  received.pullRequestedAt ??= iso()
  // 맥이 다시 요청했으면 앞 실패를 잊고 한 번 더 해 본다. 남겨 두면 비공개 낱말로 멈춘 되돌림을 건너뛰고, 같은 이유의 실패도 알리지 않아 맥은 답을 받지 못한다
  delete received.pullFailedReason
  writeRecord(env.repo, received)
  // 되돌림은 잠금 밖에서 board-handoff.ts 의 runRelayFollowups 가 받은 기록의 pullRequestedAt 을 보고 한다
  return { outcome: "done", lines: [`HANDOFF-PULL-RECEIVED ${received.item} ${received.id}`, ...closeOpenForPull(env, received.id)] }
}

// 가져오기로 넘어가는 기능의 열린 질문을 닫고 맥에 알린다
export function closeOpenForPull(env: Env, handoff: string): Lines {
  const lines: Lines = []
  let item: string | undefined
  for (const rec of readRelays(env.repo)) {
    if (rec.role !== "ask" || rec.handoff !== handoff || rec.state !== "open") continue
    rec.state = "closed"
    rec.answeredBy = "pull"
    rec.closedBy = "pull"
    rec.closedSentAt = iso()
    const sent = sendRelay(env, rec.peer, closedMessage(env, rec))
    if (!sent.ok) rec.resendDue = true
    writeRelay(env.repo, rec)
    item = rec.item
  }
  lines.push(...settleStep(env, item))
  return lines
}

// 맥 쪽: 되돌아온 인계를 받았다. 그 기능의 질문 기록과 카드를 닫는다
export function closeRelaysOfHandoff(env: Env, handoff: string): Lines {
  const lines: Lines = []
  for (const rec of readRelays(env.repo)) {
    if (rec.role !== "relay" || rec.handoff !== handoff || rec.state === "closed") continue
    const wasOpen = rec.state === "open"
    rec.state = "closed"
    rec.closedBy ??= "pull"
    cardClose(env.repo, rec, "returned")
    writeRelay(env.repo, rec)
    if (wasOpen) lines.push(`RELAY-CLOSED ${rec.id} ${CLOSED_TEXT.pull}`)
  }
  return lines
}

// 주소가 바뀐 상대의 끝나지 않은 송신에 다시 보낼 차례를 적는다. 다음 relayTick 이 새 주소로 보낸다
export function markResend(env: Env, peerId: string): void {
  for (const rec of readRelays(env.repo)) {
    if (rec.peer !== peerId) continue
    const due =
      (rec.role === "ask" && rec.state === "open" && !rec.ackedAt) ||
      (rec.role === "ask" && rec.state === "closed" && rec.closedSentAt !== undefined && !rec.closedAckedAt) ||
      (rec.role === "relay" && rec.answerSentAt !== undefined && !rec.answerAckedAt)
    if (due && !rec.resendDue) {
      rec.resendDue = true
      writeRelay(env.repo, rec)
    }
  }
}

// ---- 맥 쪽: 가져오기 ----

export function pullHandoff(env: Env, id: string, openHandoffs: Set<string>): Result {
  const record = readRecord(env.repo, id)
  if (!record || record.role !== "send") return { code: 1, lines: [`HANDOFF-REFUSED ${id} 는 이 맥이 보낸 인계가 아니다`] }
  if (!openHandoffs.has(id)) return { code: 1, lines: [`HANDOFF-REFUSED 넘김 장부에서 인계 ${id} 의 줄이 이미 끝났다(이슈가 닫혔거나 되돌아왔다)`] }
  const peer = peerById(env, record.peer.id)
  if (!peer) return { code: 1, lines: [`HANDOFF-REFUSED 인계 ${id} 의 상대(${record.peer.id})가 저장소 경계 설정에 없다`] }
  if (!env.devices.has(peer.id))
    return { code: 1, lines: [`HANDOFF-REFUSED ${peer.environment} 는 환경으로 알아보는 상대(머신 정책 match: "environment")가 아니다. 가져오기는 원격 인스턴스에만 보낸다`] }
  record.pullRequestedAt = iso()
  delete record.pullRetriedAt
  delete record.pullNoticedAt
  delete record.pullSettledAt
  writeRecord(env.repo, record)
  const sent = sendRelay(env, peer.id, { type: "pull", id, from: env.selfId, to: peer.id })
  if (!sent.ok) return { code: 1, lines: [`HANDOFF-REFUSED 가져오기 요청을 보내지 못했다: ${sent.error}. 30분 뒤 루프가 다시 보낸다`] }
  return { code: 0, lines: [`HANDOFF-PULL ${record.item} ${id} ${peer.environment}`] }
}

// ---- 틱마다의 다시 보내기 ----

type Clock = { sent: string | undefined; retried: string | undefined; acked: string | undefined; noticed: string | undefined }

function next(c: Clock, due: boolean | undefined, now: number): "now" | "resend" | "notice" | null {
  if (due) return "now"
  return resendAction({ sentAt: time(c.sent), retriedAt: time(c.retried), ackedAt: time(c.acked), noticedAt: time(c.noticed) }, now)
}

// 부르는 쪽은 저장소 인계 잠금 안에서 부른다
export function relayTick(env: Env, now: number): Lines {
  const lines: Lines = []
  const stamp = iso(now)
  // 답을 적거나 질문을 닫은 뒤 보드 단계를 되돌리기 전에 끊기면, 닫힌 질문에 stepMark 가 남고 단계는 답을 기다리는 표시로 남는다. 여기서 이어 되돌린다
  const left = readRelays(env.repo).filter((r) => r.role === "ask" && r.state !== "open" && r.stepMark)
  for (const item of new Set(left.map((r) => r.item))) lines.push(...settleStep(env, item))
  for (const rec of readRelays(env.repo)) {
    if (rec.role === "ask" && rec.state === "open") {
      const action = next({ sent: rec.sentAt, retried: rec.retriedAt, acked: rec.ackedAt, noticed: rec.unreachableAt }, rec.resendDue, now)
      if (!action) continue
      if (action === "notice") {
        rec.unreachableAt = stamp
        lines.push(...markStep(env, rec, WAIT_UNREACHABLE), `RELAY-UNREACHABLE ${rec.id} ${rec.item ?? "-"} 맥이 다시 보낸 질문에도 받음을 보내지 않았다. 기다림은 계속한다`)
      } else {
        const sent = sendRelay(env, rec.peer, questionMessage(env, rec))
        if (action === "now") {
          // 주소가 바뀌어 새 주소로 보낸다. 무응답 시각은 지금부터 다시 센다
          rec.sentAt = stamp
          delete rec.retriedAt
          // 보내지 못해도 바로 다시 보내기는 한 번뿐이다. 그 뒤는 30분 다시 보내기와 무응답 알림 규칙을 따른다
          delete rec.resendDue
        } else rec.retriedAt = stamp
        lines.push(sent.ok ? `RELAY-RESENT ${rec.id} 질문` : `RELAY-WAIT ${rec.id} 질문을 다시 보내지 못했다: ${sent.error}`)
      }
      writeRelay(env.repo, rec)
    } else if (rec.role === "ask" && rec.state === "closed" && rec.closedSentAt) {
      const action = next({ sent: rec.closedSentAt, retried: rec.closedRetriedAt, acked: rec.closedAckedAt, noticed: rec.closedNoticedAt }, rec.resendDue, now)
      if (!action) continue
      if (action === "notice") {
        rec.closedNoticedAt = stamp
        lines.push(`RELAY-UNACKED ${rec.id} 닫힘 알림`)
      } else {
        const sent = sendRelay(env, rec.peer, closedMessage(env, rec))
        if (action === "now") {
          rec.closedSentAt = stamp
          delete rec.closedRetriedAt
          // 보내지 못해도 바로 다시 보내기는 한 번뿐이다. 그 뒤는 30분 다시 보내기와 무응답 알림 규칙을 따른다
          delete rec.resendDue
        } else rec.closedRetriedAt = stamp
        lines.push(sent.ok ? `RELAY-RESENT ${rec.id} 닫힘 알림` : `RELAY-WAIT ${rec.id} 닫힘 알림을 다시 보내지 못했다: ${sent.error}`)
      }
      writeRelay(env.repo, rec)
    } else if (rec.role === "relay" && rec.answerSentAt) {
      const action = next({ sent: rec.answerSentAt, retried: rec.answerRetriedAt, acked: rec.answerAckedAt, noticed: rec.answerNoticedAt }, rec.resendDue, now)
      if (!action) continue
      if (action === "notice") {
        rec.answerNoticedAt = stamp
        lines.push(`RELAY-UNACKED ${rec.id} 답`)
      } else {
        const sent = sendRelay(env, rec.peer, answerMessage(env, rec))
        if (action === "now") {
          rec.answerSentAt = stamp
          delete rec.answerRetriedAt
          // 보내지 못해도 바로 다시 보내기는 한 번뿐이다. 그 뒤는 30분 다시 보내기와 무응답 알림 규칙을 따른다
          delete rec.resendDue
        } else rec.answerRetriedAt = stamp
        lines.push(sent.ok ? `RELAY-RESENT ${rec.id} 답` : `RELAY-WAIT ${rec.id} 답을 다시 보내지 못했다: ${sent.error}`)
      }
      writeRelay(env.repo, rec)
    }
  }
  // 맥의 가져오기 요청. 되돌아온 인계를 받거나 되돌림 실패를 받으면 끝난 것이다(pullSettledAt)
  for (const record of readRecords(env.repo)) {
    if (record.role !== "send" || !record.pullRequestedAt || record.pullSettledAt) continue
    const action = resendAction({ sentAt: time(record.pullRequestedAt), retriedAt: time(record.pullRetriedAt), ackedAt: null, noticedAt: time(record.pullNoticedAt) }, now)
    if (!action) continue
    if (action === "notice") {
      record.pullNoticedAt = stamp
      lines.push(`HANDOFF-PULL-UNANSWERED ${record.item} ${record.id} 가져오기 요청에 답이 없다. 원격 인스턴스 세션을 확인한다`)
    } else {
      const sent = sendRelay(env, record.peer.id, { type: "pull", id: record.id, from: env.selfId, to: record.peer.id })
      record.pullRetriedAt = stamp
      lines.push(sent.ok ? `HANDOFF-PULL-RESENT ${record.item} ${record.id}` : `RELAY-WAIT ${record.id} 가져오기 요청을 다시 보내지 못했다: ${sent.error}`)
    }
    writeRecord(env.repo, record)
  }
  return lines
}

// 지난번에 알린 주 Run 과 지금 주 Run 이 다르면 답하지 않은 질문의 카드를 지금 주 Run 으로 옮겨 다시 알리고, 전하지 않은 답도 다시 알린다. told 는 이번 틱에 이미 알린 질문 번호다
export function renotice(env: Env, runId: string, told: Set<string> = new Set()): Lines {
  const lines: Lines = []
  for (const rec of readRelays(env.repo)) {
    // 이번 틱의 --sync 가 방금 받아 알린 질문은 다시 알리지 않는다
    if (told.has(rec.id)) continue
    if (rec.role === "relay" && rec.state === "open" && !rec.answerSentAt) {
      const peer = peerById(env, rec.peer)
      if (rec.run !== runId && rec.card) {
        try {
          cardAdd(env.repo, rec, peer?.environment ?? rec.peer, runId, true)
          writeRelay(env.repo, rec)
        } catch (e) {
          lines.push(`RELAY-WAIT ${rec.id} 카드를 지금 주 Run 으로 옮기지 못했다: ${oneLine((e as Error).message)}`)
        }
      }
      lines.push(`RELAY-QUESTION ${rec.id} ${peer?.environment ?? rec.peer} ${rec.issue}`)
    } else if (undelivered(rec) && !isUnsure(rec)) lines.push(`RELAY-ANSWER ${rec.id} ${rec.item ?? "-"}`) // 갔는지 모르는 답은 deliverAnswer 가 Run 마다 알린다
  }
  return lines
}

// ---- worker 에게 전하기(잠금 밖) ----

// `orch worker send`(worker/send-to-worker.ts)를 짧은 출력으로 부른다. 시간 초과는 예전 자식 실행처럼 1 이다. lost 는 갔는지 모르는 까닭이다
export async function workerSend(args: string[]): Promise<{ code: number; out: string; lost: string | null }> {
  const done = await sendToWorker(args, { short: true, timeoutMs: 10 * 60_000 })
  return { code: done.timedOut ? 1 : done.code, out: done.stdout.trim(), lost: lostReason(done) }
}

// 짧은 출력에 REPLIED(깨운 것)나 SENT 줄이 있을 때만 전한 것으로 본다. no-wake 나 ENDED 는 끝난 dispatch 라 코디네이터가 다시 띄운 worker 에게 전한다.
// 다른 Run 의 dispatch 이거나 보내는 방법을 바꿔 다시 보냈으면 앞에 NOTE 줄이 붙으므로 모든 줄을 본다
export function delivered(out: string): boolean {
  return out.split("\n").some((line) => /^SENT\b/.test(line) || (/^REPLIED\b/.test(line) && !/\bno-wake\b/.test(line)))
}

const undelivered = (rec: RelayRecord): boolean => rec.role === "ask" && rec.state === "answered" && rec.answeredBy === "mac" && !rec.deliveredAt

// 질문한 worker 의 상태. 끝난 것과 읽지 못한 것을 나눈다. 읽지 못했으면 다음 틱에 다시 본다
type Asker = { state: "live" | "ended"; handle: string } | { state: "unknown"; error: string }

function askerOf(dispatch: string): Asker {
  const shown = orcaJson<{ dispatch?: { status?: unknown; assigneeHandle?: unknown }; worker?: { agentTerminalHandle?: unknown } }>(["orchestration", "worker-show", "--dispatch", dispatch])
  // 없어진 dispatch 는 다시 살아나지 않는다
  if (!shown.ok) return /\bdispatch_not_found\b/.test(shown.error) ? { state: "ended", handle: "" } : { state: "unknown", error: shown.error }
  const handle = String(shown.data?.worker?.agentTerminalHandle || shown.data?.dispatch?.assigneeHandle || "")
  return { state: LIVE_DISPATCH.has(String(shown.data?.dispatch?.status)) ? "live" : "ended", handle }
}

// 이 본문이 worker 의 메일함에 이미 있는가. 보낸 직후 끊기면 deliveredAt 없이 메시지만 남는다. 메일함을 읽지 못하면 이유를 돌려준다
function inMailbox(dispatch: string, handle: string, body: string): boolean | { error: string } {
  for (const terminal of new Set([`dispatch:${dispatch}`, handle].filter(Boolean))) {
    const inbox = orcaJson<{ messages?: Array<{ body?: unknown }> }>(["orchestration", "inbox", "--terminal", terminal, "--limit", "200"])
    if (!inbox.ok) return { error: inbox.error }
    if ((inbox.data?.messages ?? []).some((m) => typeof m.body === "string" && withoutFollowUpTurn(m.body) === body)) return true
  }
  return false
}

// 맥의 답 가운데 worker 에게 전하지 않은 것을 전한다. 저장소 인계 잠금 밖에서 부른다
export async function deliverAnswers(env: Env, runId: string): Promise<Lines> {
  if (!readRelays(env.repo).some(undelivered)) return []
  return locked(deliverLockFile(env.repo), async () => {
    const lines: Lines = []
    for (const { id } of readRelays(env.repo).filter(undelivered)) {
      // 앞 기록을 전하는 사이 코디네이터가 직접 전했다고 적었을 수 있어 다시 읽는다
      const rec = readRelay(env.repo, id)
      if (rec && undelivered(rec)) lines.push(...(await deliverAnswer(env, rec, runId)))
    }
    return lines
  })
}

// noticedRun 의 뒤에 붙으면 worker 가 끝나기 전에(또는 상태를 모른 채) 알린 것이다. 그 worker 가 끝나면 코디네이터가 맡아야 해 한 번 더 알린다
const RETRYING = " retrying"
// noticedRun 의 뒤에 붙으면 worker 에게 보낸 답이 갔는지 모르는 것이다. 이미 갔을 수 있어 다시 보내지 않는다. 이것만으로는 아직 알린 것이 아니다.
// 알림이 앞의 Run 에 간 뒤에 answerTold 가 뒤에 TOLD 를, worker 가 끝났다는 알림이면 ENDED 를 더 붙인다. 주 Run 이 바뀌면 새 Run 에 다시 알린다
const UNSURE = " unsure"
const TOLD = " told"
const ENDED = " ended"
const isUnsure = (rec: RelayRecord): boolean => rec.noticedRun !== undefined && [UNSURE, UNSURE + TOLD, UNSURE + ENDED].some((mark) => rec.noticedRun!.endsWith(mark))
const TAKE_OVER = "코디네이터가 다시 띄운 worker 에게 전하고"
const deliveredMark = (id: string) => `\`orch relay show ${id} --delivered\` 를 부른다`

const unsureLine = (told: string, id: string, why: string) =>
  `${told} worker 에게 갔는지 모른다(${oneLine(why)}). 다시 보내지 않는다. worker 화면을 확인하고 받지 않았을 때만 \`orch relay show ${id}\` 의 답을 직접 전한다. 받았거나 전했으면 ${deliveredMark(id)}`

async function deliverAnswer(env: Env, rec: RelayRecord, runId: string): Promise<Lines> {
  const told = `RELAY-ANSWER ${rec.id} ${rec.item ?? "-"}`
  if (!rec.worker) return rec.noticedRun ? [] : failed(env, rec.id, runId, told)
  const { dispatch, message } = rec.worker
  const asker = askerOf(dispatch)
  // 끝난 worker 의 답은 이미 알려 코디네이터가 맡았다
  const known = isUnsure(rec)
  if (asker.state === "ended" && rec.noticedRun && !known && !rec.noticedRun.endsWith(RETRYING)) return []
  const body = `질문 ${rec.id} 에 맥에서 사용자가 답했다.\n\n${rec.answer ?? ""}`.trim()
  const there = asker.state === "unknown" ? { error: asker.error } : inMailbox(dispatch, asker.handle, body)
  let why: string | null = null
  let lost: string | null = null
  if (typeof there === "object") why = there.error
  else if (!there && known) why = "앞서 보낸 결과를 확인하지 못했다"
  else if (!there) {
    const sent = await workerSend(["--dispatch", dispatch, "--body", body, "--reply-to", message, "--run", runId])
    if (!delivered(sent.out)) {
      lost = sent.lost
      why = lost ?? (sent.out || `종료 ${sent.code}`)
    }
  } else if (asker.state === "ended") why = "답은 메일함에 이미 있지만 worker 가 끝나 읽었는지 알 수 없다"
  if (why === null) {
    await edit(env, rec.id, (now) => {
      now.deliveredAt = iso()
    })
    return [`RELAY-DELIVERED ${rec.id} ${dispatch}`]
  }
  const unsure = known || lost !== null
  // 갔는지 모르는 것은 보낸 직후 적고, 알렸다는 것은 알림이 간 뒤에 answerTold 가 적는다
  if (lost !== null)
    await edit(env, rec.id, (now) => {
      now.noticedRun = `${runId}${UNSURE}`
    })
  const mark = deliveredMark(rec.id)
  const line = `${told} worker 에게 ${unsure ? "갔는지 모른다" : "전하지 못했다"}(${oneLine(why)}). `
  const ended = `${line}${there === true || unsure ? "답이 반영됐는지 먼저 보고, 아니면 " : ""}${TAKE_OVER} ${mark}`
  if (unsure) {
    // 끝났다고 알린 뒤 상태를 읽지 못해도 다시 알리지 않는다
    if (rec.noticedRun === `${runId}${UNSURE}${ENDED}` || (asker.state !== "ended" && rec.noticedRun === `${runId}${UNSURE}${TOLD}`)) return []
    return [asker.state === "ended" ? ended : unsureLine(told, rec.id, why)]
  }
  if (asker.state === "ended") return failed(env, rec.id, runId, ended)
  if (rec.noticedRun) return []
  return failed(env, rec.id, `${runId}${RETRYING}`, `${line}다음 틱부터 알림 없이 다시 전한다. 코디네이터가 직접 전했으면 ${mark}`)
}

// 갔는지 모르는 답의 알림을 runId 가 받았다. text 는 보낸 알림에서 RELAY-ANSWER 를 뗀 글이다. 그 밖의 알림이면 아무것도 하지 않는다
export async function answerTold(repo: string, runId: string, text: string): Promise<void> {
  await locked(lockFile(repo), () => {
    const rec = readRelay(repo, text.split(" ")[0])
    if (!rec || !undelivered(rec) || !isUnsure(rec)) return
    rec.noticedRun = `${runId}${UNSURE}${text.includes(TAKE_OVER) ? ENDED : TOLD}`
    writeRelay(repo, rec)
  })
}

// 전하지 못한 답을 알린다. 주 Run 이 바뀌면 renotice 가 다시 알린다
async function failed(env: Env, id: string, noticed: string, line: string): Promise<Lines> {
  await edit(env, id, (now) => {
    now.noticedRun = noticed
  })
  return [line]
}

// 아직 전하지 않은 기록을 저장소 인계 잠금 안에서 다시 읽고 고친다
async function edit(env: Env, id: string, change: (rec: RelayRecord) => void): Promise<void> {
  await locked(lockFile(env.repo), () => {
    const rec = readRelay(env.repo, id)
    if (!rec || !undelivered(rec)) return
    change(rec)
    writeRelay(env.repo, rec)
  })
}

// 질문한 worker 에게 맥에 전했다는 안내를 보낸다. 실패해도 질문은 이미 보냈으니 줄만 낸다
export async function noticeWorker(dispatch: string, id: string, runId: string): Promise<Lines> {
  const sent = await workerSend(["--dispatch", dispatch, "--body", askNotice(id), "--no-reply", "--run", runId])
  return sent.code === 0 ? [] : [`RELAY-WAIT ${id} worker 에게 안내를 보내지 못했다: ${oneLine(sent.out) || `종료 ${sent.code}`}`]
}

// 질문을 맥에 전했다는 안내. worker 가 세션에서 직접 답을 받으면 적용하기 전에 close 를 부르게 한다
export function askNotice(id: string): string {
  return `질문 ${id} 을 맥에 전했다. 답이 오면 이 스레드로 전한다. 이 세션에서 직접 답을 받으면 적용하기 전에 \`orch relay close ${id} --by worker --answer <답>\` 을 부르고, RELAY-CLOSED-HERE 가 나온 뒤에만 그 답으로 이어 간다. RELAY-ALREADY-CLOSED 면 맥의 답을 기다려 따르고 사용자에게 세션의 답은 적용하지 않았다고 알린다.`
}

export { lockFile }
