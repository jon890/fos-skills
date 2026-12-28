// 코디네이터 세션이 턴을 끝내거나 사용자에게 물으려 할 때 완성한 스펙의 승인 카드를 올린다. 사용처: hooks/spec-approval-card.ts.
//
// 올리는 스펙은 둘이다. 완성의 조건과 카드 규칙은 lib/spec/spec-card.ts 가 갖는다.
//   이 세션이 다룬 스펙(lib/spec/spec-transcript.ts): 독립 검토를 마쳤거나, 검토를 생략하는 작은 스펙이다. 검토가 도는 중이면 올리지 않는다
//   답하지 않은 worker 의 스펙 확인 요청: 결정 질문이 아니고 spec.md 경로와 「스펙 확인」 문구나 스펙 본문이 든 질문이다. worker 가 요청을 보낸 것이 검토를 마쳤다는 신호다
// 그 밖에, 같은 스펙의 열린 카드가 둘 이상이면 새 판 하나만 남긴다.
// 여기서 올린 카드가 열려 있는데 스펙에 확인 줄이 생겼으면(채팅으로 승인) 카드를 거둔다. 스펙 파일은 고치지 않고 승인도 대신하지 않는다.
//
// 아무것도 하지 않는 경우: 보드가 없는 저장소, 사람 없는 원격 인스턴스, Run 에 묶이지 않은 터미널, worker 터미널, 메인이 아닌 Run.
// 훅의 제한 시간 안에 끝나도록 START_LIMIT_MS 가 지나면 새 카드 명령을 시작하지 않고 다음 턴에 맡긴다.
// 올린 기록: 상태 파일 `spec-cards.json`. 형식은 lib/spec/spec-cards.schema.ts 가 정의한다.
// 돌려주는 값: 사용자에게 보일 줄. `SPEC-CARD ...` 는 올렸거나 거둔 카드, `SPEC-CARD-FAIL ...` 은 실패다.

import { existsSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { emptyFile, type ApprovalFile } from "../../core/approvals.schema.ts"
import { latest } from "../../core/approvals.ts"
import { isUserDecision } from "../../core/decisions.ts"
import { isObject } from "../../core/json.ts"
import { payloadOf, recipientOf } from "../../core/message-fields.ts"
import { dispatchOf } from "../../core/questions.ts"
import type { Message } from "../../core/questions.ts"
import { boardApproval } from "../../board/board-approval.ts"
import { BODY_SKIPPED, PREVIEW_RAW } from "../board/approval-preview.ts"
import { readApprovals } from "../board/approvals.ts"
import { boardPath } from "../board/board-file.ts"
import { findMain } from "../coordinator/main-coordinator.ts"
import { snapshot } from "../coordinator/questions.ts"
import { jsonOf, saveText } from "../fs.ts"
import { git, mainCheckout } from "../git.ts"
import { readLaunch } from "../launch/launched.ts"
import { unattended } from "../machine/machine-config.ts"
import { orcaJson } from "../orca.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { stateFile, StateUnavailable, type StateFile } from "../state-layout.ts"
import { cardToRaise, isConfirmed, isSpecPath, readDraftSpec, reviewSkippable, specCardId, specThen, workerSpecThen } from "./spec-card.ts"
import type { Spec } from "./spec-card.ts"
import { parseSpecCards, type CardRecord } from "./spec-cards.schema.ts"
import { specActivity, specMentions, transcriptLines } from "./spec-transcript.ts"
import { rethrowUnavailable } from "../folder-place.ts"
import { existsMoved } from "../folder-paths.ts"

const ORCA_TIMEOUT_MS = 10_000
const ADD_TIMEOUT_MS = 60_000
// 훅 제한 시간(hooks.json 90초)에서 카드 명령 하나의 한도를 뺀 값보다 작다
const START_LIMIT_MS = 25_000

type Item = { spec: Spec; then: string }

function hasBoard(repo: string): boolean {
  try {
    return existsMoved(boardPath(repo))
  } catch (error) {
    rethrowUnavailable(error)
    return false
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return null
  }
}

function currentRun(terminal: string): string | null {
  const got = orcaJson<{ run?: { id?: unknown } | null }>(["orchestration", "run-current", "--from", terminal], { timeoutMs: ORCA_TIMEOUT_MS })
  return got.ok && typeof got.data?.run?.id === "string" ? got.data.run.id : null
}

// worker 터미널은 카드를 올리지 못한다. 실패 줄을 내지 않게 먼저 본다. --peek 는 메시지를 읽음으로 바꾸지 않는다
function isWorker(terminal: string): boolean {
  const got = orcaJson<{ dispatchId?: unknown }>(["orchestration", "check", "--terminal", terminal, "--peek", "--types", "question"], { timeoutMs: ORCA_TIMEOUT_MS })
  return got.ok && typeof got.data?.dispatchId === "string" && got.data.dispatchId !== ""
}

function ownSpecs(transcript: string | null, cwd: string): Item[] {
  // 새 세션은 첫 기록 전이라 파일이 없을 수 있다
  if (!transcript || !existsSync(transcript)) return []
  const items: Item[] = []
  for (const [file, review] of specActivity(transcriptLines(transcript), cwd)) {
    if (review === "running") continue
    const spec = readDraftSpec(file)
    if (spec && (review === "done" || reviewSkippable(spec.text))) items.push({ spec, then: specThen(spec.file) })
  }
  return items
}

const questionBody = (message: Message) => String(payloadOf(message).question || message.body || "")

function isSpecRequest(message: Message, run: string): boolean {
  if (message.run_id !== run || recipientOf(message) !== `run:${run}` || isUserDecision(message)) return false
  const body = questionBody(message)
  return specMentions(body).length > 0 && (/스펙[^\n]{0,20}확인/.test(body) || body.includes("## 요구사항과 인수 조건"))
}

// 답하지 않은 질문만 센다. 확인 요청이 하나도 없으면 질문 상태 전체를 읽지 않는다
function workerRequests(repo: string, run: string): Item[] {
  const history = orcaJson<{ messages?: unknown }>(["orchestration", "check", "--run", run, "--all", "--types", "question"], { timeoutMs: ORCA_TIMEOUT_MS })
  if (!history.ok) throw new Error(`worker 질문을 읽지 못했다: ${history.error}`)
  const messages = Array.isArray(history.data?.messages) ? (history.data.messages.filter(isObject) as Message[]) : []
  if (!messages.some((message) => isSpecRequest(message, run))) return []
  const items: Item[] = []
  for (const message of snapshot(run, { refreshClosed: false }).pending.filter((entry) => isSpecRequest(entry, run))) {
    const dispatch = dispatchOf(message)
    const base = (dispatch && readLaunch(repo, dispatch)?.worktree) || repo
    for (const path of specMentions(questionBody(message))) {
      const file = isAbsolute(path) ? path : resolve(base, path)
      const spec = isSpecPath(file) ? readDraftSpec(file) : null
      if (spec) items.push({ spec, then: workerSpecThen(String(message.id), spec.file) })
    }
  }
  return items
}

// 스펙이 든 저장소 이름, 저장소 기준 경로, main checkout 의 같은 파일. git 저장소 밖의 파일은 null 이다
function placeOf(file: string): { name: string; path: string; main: string } | null {
  const top = git(dirname(file), ["rev-parse", "--show-toplevel"])
  if (top.code !== 0 || !top.stdout.trim()) return null
  const root = realpathSync(top.stdout.trim())
  const main = mainCheckout(root)
  const path = relative(root, realpathSync(file))
  return { name: basename(main), path, main: join(main, path) }
}

const readRecord = (file: StateFile): CardRecord => parseSpecCards(jsonOf(file))

function approvals(repo: string): ApprovalFile {
  try {
    return readApprovals(repo)
  } catch (error) {
    // 상태를 옮기는 중이면 빈 승인으로 보지 않는다. 그대로 두면 열린 카드가 없다고 보고 새로 올린다
    if (error instanceof StateUnavailable) throw error
    // 깨진 승인 파일은 add 가 옮기고 새로 만든다
    return emptyFile()
  }
}

const firstLine = (text: string) => text.trim().split("\n")[0] ?? ""

export async function raiseSpecCards(input: { cwd: string; terminal: string; transcript: string | null }): Promise<string[]> {
  const started = performance.now()
  const late = () => performance.now() - started > START_LIMIT_MS
  const repo = mainCheckout(input.cwd)
  if (unattended() || !hasBoard(repo)) return []
  const run = currentRun(input.terminal)
  if (!run) return []
  const recordFile = stateFile(repo, "spec-cards.json")
  const record = readRecord(recordFile)
  const open = approvals(repo)
  const stale = Object.entries(record).filter(([id, row]) => {
    if (latest(open, id)?.state !== "open") return false
    // 워크트리가 지워졌으면 main checkout 의 같은 경로를 본다
    const text = readText(row.file) ?? readText(row.main)
    return text !== null && isConfirmed(text)
  })
  // 같은 스펙은 워크트리가 달라도 하나다. 두 길로 잡히면 뒤의 worker 요청이 이긴다
  const items = new Map<string, Item & { path: string; main: string }>()
  const put = (item: Item) => {
    const place = placeOf(item.spec.file)
    if (place) items.set(specCardId(place.name, place.path), { ...item, path: place.path, main: place.main })
  }
  const failed: string[] = []
  ownSpecs(input.transcript, input.cwd).forEach(put)
  try {
    workerRequests(repo, run).forEach(put)
  } catch (error) {
    // 질문 조회가 실패해도 이 세션이 쓴 스펙의 카드는 올린다
    failed.push(`SPEC-CARD-FAIL ${firstLine(String((error as Error)?.message ?? error))}`)
  }
  if ((items.size === 0 && stale.length === 0 && failed.length === 0) || isWorker(input.terminal)) return []
  // 메인이 아닌 Run 은 카드 명령이 NOT-MAIN 으로 거절된다. 턴마다 실패 줄을 내지 않게 먼저 본다
  const main = findMain(repo)
  if (main.kind === "main" && main.run !== run) return []

  const lines = failed
  // 같은 저장소의 다른 세션도 쓰는 파일이라 잠그고 다시 읽어 합친다
  const remember = (id: string, row: CardRecord[string]) => {
    withOwnerLock(recordFile.beside(".lock"), () => saveText(recordFile, JSON.stringify({ ...readRecord(recordFile), [id]: row }, null, 2) + "\n"))
    record[id] = row
  }
  for (const [id] of stale) {
    if (late()) break
    const done = await boardApproval(["cancel", id, "--reason", "chat", "--repo", repo], { timeoutMs: ADD_TIMEOUT_MS })
    lines.push(done.code === 0 ? `SPEC-CARD ${id} 확인 줄이 생겨 승인 카드를 거뒀다` : `SPEC-CARD-FAIL ${id} 승인 카드를 거두지 못했다: ${firstLine(done.stderr)}`)
  }
  for (const [canonical, { spec, then, path, main: mainFile }] of items) {
    const plan = cardToRaise(approvals(repo).entries, record, { id: canonical, main: mainFile, run, spec }, readText)
    if (!plan) continue
    for (const extra of plan.drop) {
      if (late()) break
      const done = await boardApproval(["cancel", extra, "--reason", "duplicate", "--repo", repo], { timeoutMs: ADD_TIMEOUT_MS })
      lines.push(done.code === 0 ? `SPEC-CARD ${extra} 같은 스펙의 카드가 있어 거뒀다` : `SPEC-CARD-FAIL ${extra} 승인 카드를 거두지 못했다: ${firstLine(done.stderr)}`)
    }
    const row = { sha: spec.sha, file: spec.file, main: mainFile }
    if (!plan.raise) {
      // 카드를 올리고 기록하기 전에 훅이 끊겼으면 여기서 채운다. 기록이 있어야 확인 줄이 생길 때 거둔다
      if (record[plan.id]?.sha !== spec.sha) remember(plan.id, row)
      continue
    }
    if (late()) break
    const done = await boardApproval(["add", plan.id, "--title", `스펙 확인: ${spec.title}`, "--kind", "spec", "--preview", spec.file, "--then", then, "--run", run, "--repo", repo, "--replace"], {
      timeoutMs: ADD_TIMEOUT_MS,
    })
    if (done.code !== 0) {
      lines.push(`SPEC-CARD-FAIL ${path} 승인 카드를 올리지 못했다: ${firstLine(done.stderr)}`)
      continue
    }
    remember(plan.id, row)
    lines.push(`SPEC-CARD ${plan.id} ${path} 승인 카드를 올렸다`)
    // 카드에서 빠진 본문 문서를 알린다. 훅이 add 의 stderr 를 버리므로 여기서 내지 않으면 승인하는 사람이 모른다
    for (const line of done.stderr.split("\n")) if (line.startsWith(BODY_SKIPPED)) lines.push(`SPEC-CARD-FAIL ${path} ${line}`)
    // HTML 로 만들지 못한 카드는 원문 해시만 있다. 이유는 add 의 stderr 줄에 있다
    const card = latest(approvals(repo), plan.id)
    if (card?.preview && !card.preview.source) lines.push(`SPEC-CARD-FAIL ${path} ${done.stderr.split("\n").find((line) => line.startsWith(PREVIEW_RAW)) ?? PREVIEW_RAW}`)
  }
  return lines
}
