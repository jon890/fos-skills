// 이 맥에서 오래 기다린 기능을 다른 인스턴스의 코디네이터에게 넘긴다. 상주 루프의 분배 단계(loop/steps/distribute.ts)가 틱마다 부른다.
// 설계: docs/features/orch/instance-distribution/design.md 「대기 목록과 분배 판단」, 「넘김 장부」, 「다시 보내기와 기록 잠금」. 판단은 core/distribute.ts 가 한다.
//
// distributeTick 의 순서
//   1. 넘김 장부 끝내기(closeLedgerRows). 분배를 끈 저장소의 루프도 한다. 인계 기록으로 보는 판단은 그 저장소의 루프만 하고, 이슈 조회는 머신에서 CHECK_MS 에 한 번만 돈다.
//   2. 분배 설정을 읽는다. 저장소 설정 distribute.enabled 가 참이 아니면 여기서 끝낸다. 설정이 틀리면 그 절만 쓰지 않고 이유를 한 번 알린다. 알림이 주 Run 에 가지 못하면 다음 틱에 다시 낸다.
//   3. 루프가 넘긴 인계(auto)에 회신이 없으면 30분 뒤 한 번 다시 보내고, 다시 30분 뒤 한 번 알린다.
//   4. 대기 목록 재시도 잠금(launch-wait-replay.lock)을 잡고, 대기 시간을 넘긴 기능을 등록 순서로 본다. 한 틱에 한 기능만 넘긴다.
//      넘기지 못한 이유는 대기 항목의 distributeNote 에 적고, 이유(첫 낱말)가 바뀌었을 때만 알린다.
// 받은편지함 처리(--sync), 주소 변경 알림, 장부 다시 만들기는 분배 설정과 관계없이 relaySyncTick 이 먼저 한다(PR4, design.md 「루프에서 도는 자리」).
// relaySyncTick 의 순서
//   1. 이 저장소에 질문 전달이나 인계로 할 일이 있는지 본다. 끝나지 않은 질문 기록, 이 저장소의 끝나지 않은 장부 줄, 가져오기를 마치지 않은 받은 기록,
//      분배를 켠 설정 가운데 하나라도 있어야 돈다. 저장소 경계 설정이 없으면 돌지 않는다.
//   2. 받은편지함의 인계와 질문 전달을 처리한다(board-handoff 의 --sync). GitHub 에 닿지 않는 틱은 질문 전달 제목만 본다(--relay-only).
//      잠금을 푼 뒤 전하지 않은 맥의 답을 worker 에게 전하고, 받은 가져오기 요청의 되돌림을 한다(runRelayFollowups).
//   3. 질문, 답, 닫힘 알림, 가져오기 요청의 다시 보내기(lib/distribution/relay.ts 의 relayTick).
//   4. 지난번에 알린 주 Run(store/board/relay/notice.json)과 지금 주 Run 이 다르면 답하지 않은 질문의 카드를 지금 주 Run 으로 옮기고 다시 알린다(renotice).
//   5. GitHub 에 닿는 틱이면 독립 검증 기록을 넣어 보낸 인계(직접 넘긴 것도)에 회신이 없는지 보고 한 번 알린다(noteNoReplies). 다시 보내지는 않는다.
//   6. GitHub 에 닿는 틱이면 코디네이터 터미널이 바뀐 것을 아직 받지 못한 상대에게 알리고(lib/distribution/address-notice.ts), 장부를 새로 만든 뒤 처음이면 다시 만든다.
//   알림: HANDOFF-NO-REPLY <항목> <인계 번호> <글>, HANDOFF-RECEIVED/HANDOFF-DONE/HANDOFF-ADDRESS/HANDOFF-RETURN-FAILED/HANDOFF-SKIP(고치면 풀리는 보류만)/HANDOFF-PULL-*, RELAY-QUESTION/RELAY-ANSWER/RELAY-FOLLOWUP/RELAY-CLOSED/RELAY-LATE/
//   RELAY-UNREACHABLE/RELAY-UNACKED/RELAY-DELIVERED/RELAY-WAIT, ADDRESS-NOTICE.
// 넘기는 순서: 지시서를 읽어 비공개 낱말이면 알리고 멈춤 → 장부에 예약 → 이슈가 없으면 만들고 맡는다 → 읽을 수 있는 지시서 본문을 specs 칸으로 인계 송신 → 인계 기록이 남았으면 그 기능의 대기 항목을 지운다.
//   기록이 남기 전에 실패하면 예약을 지우고 대기 항목을 둔다. 기록이 남은 뒤의 실패는 4 의 다시 보내기가 이어 간다.
// 잠금 순서: 대기 목록 재시도 잠금 → 저장소 인계 잠금 → 머신 장부 잠금. 장부 잠금을 쥔 채로 GitHub 나 다른 잠금을 부르지 않는다.
// 돌려주는 값은 주 Run 에 보낼 알림(kind 와 글)이다. 보내기는 단계가 한다.
//   DISTRIBUTED <항목> <인스턴스 id> <인계 번호>, DISTRIBUTE-HELD <항목|대기 id> <이유 낱말> <글>, DISTRIBUTE-CONFIG <글>,
//   DISTRIBUTE-RESENT <항목> <인계 번호>, DISTRIBUTE-NO-REPLY <항목> <인계 번호> <글>,
//   HANDOFF-RECEIVED/HANDOFF-DONE/HANDOFF-ADDRESS/HANDOFF-RETURN-FAILED(인계 명령의 줄 그대로), ADDRESS-NOTICE <글>(lib/distribution/address-notice.ts)

import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, isAbsolute, join, relative, sep } from "node:path"
import { captured, capturedAsync, handingOver, handoffCommit, handoffEnv, Refused, runRelayFollowups, sendHandoff, syncHandoffs, type Env } from "../../board/board-handoff.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import {
  candidates,
  dueFeatures,
  eligibility,
  pickInstance,
  repoDistribute,
  retryAction,
  RETRY_MS,
  specLocalRefs,
  summaryHead,
  summaryText,
  type Facts,
  type Instance,
  type MachineDistribute,
  type Refusal,
  type Waiting,
} from "../../core/distribute.ts"
import { specGoal } from "../../core/issue-text.ts"
import { notifyAddress } from "./address-notice.ts"
import { boardPath } from "../board/board-file.ts"
import { readBoard } from "../board/board.ts"
import { claimContext, ClaimError, formalClaims, parseIssueUrl, readClaims, sameSide, withClaimLock } from "./claims.ts"
import { readConfigFile } from "../config.ts"
import { locked } from "../flock.ts"
import { ghRepoVisibility } from "../github/gh.ts"
import { github } from "../github/port.ts"
import { git, mainCheckout } from "../git.ts"
import { dropReservation, editLedger, endByHandoff, openCounts, openRow, openRows, readLedger, recordSend, RESERVE_STALE_MS } from "./handoff-ledger.ts"
import type { EndReason, Ledger, LedgerRow } from "./handoff-ledger.schema.ts"
import { activeHandoff, lockFile, noReplyDue, readNoticed, readRecord, readRecords, readSeen, recordedAtOf, SUMMARY_MAX, summaryProblem, writeRecord, type HandoffRecord } from "./handoff-records.ts"
import { parseDistributeMemo, type DistributeMemo } from "./distribute.schema.ts"
import { replayLock } from "../cloud/dispatch.ts"
import { directivePublicText, ensureIssueForDistribution, featureRepoOf, repoKey } from "../board/issues.ts"
import { dropLaunchWaitsOfItem, editLaunchWaits, launchWaits } from "../launch/launch-queue.ts"
import { distributeSettings } from "../machine/machine-config.ts"
import { agentOf } from "../multi-mac/orca-wrapper.ts"
import { allowedPeers, judgeOrca, loadMachinePolicy, loadRepoConfig, orcaCall, repoConfigPath, repoIdentity } from "./multi-mac-policy.ts"
import type { RepoPeer } from "./repo-peers.schema.ts"
import { jsonOf, saveText } from "../fs.ts"
import { readSpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { orchDir } from "../paths.ts"
import { stateFile } from "../state-layout.ts"
import { matchedEntry, readPrivateWords, repoVisibility } from "../private-words.ts"
import { acquireQueueLock, releaseQueueLock } from "../queue/queue-lock.ts"
import { defaultBranch } from "../records/test-times.ts"
import { relayTick, renotice } from "./relay.ts"
import { readNoticeRun, readRelays, writeNoticeRun } from "./relay-records.ts"

// memo 가 있으면 주 Run 에 간 뒤에만 기억할 설정 문제다. 부르는 쪽이 보낸 뒤 rememberNote 로 적는다
export type NoticeMemo = "configNote" | "envNote"
export type Notice = { kind: string; text: string; memo?: NoticeMemo }
// told 는 앞 틱이 기록 파일에 적지 못한 칸이고 파일보다 먼저 본다. 빈 글은 풀렸다는 뜻이다
// remember 는 풀린 칸을 빈 글로 적는다. 기본은 rememberNote 이고, 분배 단계는 쓰기가 실패해도 던지지 않는 것을 준다
export type Deps = { now?: () => number; told?: DistributeMemo; remember?: (slot: NoticeMemo, text: string) => void }

// 머신에서 장부 끝내기 조회를 하는 가장 짧은 간격. 저장소 여럿의 루프가 같은 틱에 겹쳐 조회하지 않게 한다
export const CHECK_MS = 60_000

const words = (...xs: string[]) => xs.map((text) => ({ text, dynamic: false }))

const oneLine = (e: unknown) =>
  String(e instanceof Error ? e.message : e)
    .replace(/\s*\n\s*/g, " ")
    .trim()

// ---- 저장소마다 기억하는 값 ----------------------------------------------------------------------------

const memoFile = (repo: string) => stateFile(repo, "distribute.json")

const readMemo = (repo: string): DistributeMemo => parseDistributeMemo(jsonOf(memoFile(repo)))

function writeMemo(repo: string, patch: DistributeMemo): void {
  saveText(memoFile(repo), JSON.stringify({ ...readMemo(repo), ...patch }) + "\n")
}

// 주 Run 에 간 설정 문제를 적는다. 풀렸으면 빈 글이다. 적기 전에는 틱마다 다시 낸다. 보내지 못한 것을 적으면 같은 이유를 다시 알리지 않는다
export function rememberNote(repo: string, slot: NoticeMemo, text: string): void {
  writeMemo(repo, { [slot]: text })
}

// ---- 설정 -----------------------------------------------------------------------------------------------

export type Plan = { state: "off" } | { state: "problem"; text: string } | { state: "on"; machine: MachineDistribute; list: Instance[]; dropped: Array<{ id: string; why: string }>; peers: RepoPeer[] }

// 분배 설정과 경계 설정을 읽어 후보 인스턴스를 정한다. 틀린 설정은 problem 으로 돌려준다(그 절만 쓰지 않는다)
export function distributePlan(repo: string): Plan {
  const file = readConfigFile(repo)
  if (file.error) return { state: "off" }
  const body = file.value && typeof file.value === "object" ? (file.value as Record<string, unknown>).distribute : undefined
  const mine = repoDistribute(body)
  if (mine.problems.length > 0) return { state: "problem", text: `저장소 설정이 틀려 분배하지 않는다: ${mine.problems.join("; ")}` }
  if (!mine.value.enabled) return { state: "off" }
  let machine: MachineDistribute
  try {
    machine = distributeSettings()
  } catch (e) {
    return { state: "problem", text: `머신 설정의 distribute 절이 틀려 분배하지 않는다: ${oneLine(e)}` }
  }
  const policy = loadMachinePolicy()
  if (!policy.ok) return { state: "problem", text: `머신 정책을 읽지 못해 분배하지 않는다: ${policy.error}` }
  const config = loadRepoConfig(repoConfigPath(repo))
  if (!config.ok) return { state: "problem", text: `저장소 경계 설정을 읽지 못해 분배하지 않는다: ${config.error}` }
  const identity = repoIdentity(repo)
  if (!identity) return { state: "problem", text: "origin 이 GitHub 저장소가 아니라 분배하지 않는다" }
  const picked = candidates({ machine: machine.instances, picked: mine.value.instances, allowed: allowedPeers(policy.value, identity), registered: config.value.peers.map((p) => p.id) })
  // 경계 판정을 먼저 불러 본다. 거절하는 상대는 후보에서 빼고 그 이유를 그대로 알린다
  // 공개 여부는 포트로 읽는다. 기억(repoVisibility)은 훅의 조회와 함께 쓴다(github-port 설계의 "공개 여부")
  const ctx = { cwd: repo, agent: agentOf(process.env), policy, repoConfig: config, visibility: (cwd: string) => repoVisibility(cwd, ghRepoVisibility) }
  const list: Instance[] = []
  for (const row of picked.list) {
    const peer = config.value.peers.find((p) => p.id === row.id)!
    const verdict = judgeOrca(orcaCall(words("orchestration", "send", "--on", peer.environment, "--to", peer.coordinator, "--subject", "분배", "--body", "분배")), ctx)
    if (verdict.allow) list.push(row)
    else picked.dropped.push({ id: row.id, why: verdict.reason })
  }
  return { state: "on", machine, list, dropped: picked.dropped, peers: config.value.peers }
}

// ---- 넘김 장부 끝내기 ------------------------------------------------------------------------------------

export function issueClosed(repo: string, url: string): boolean | null {
  const issue = parseIssueUrl(url)
  if (!issue) return null
  const done = github().issues.view(issue.repo, issue.number, { cwd: repo })
  if (!done.ok) return null
  // 옛 호출부는 null 응답에서 칸을 읽다 던져 모름(null)으로 다뤘다
  const data = done.value as { state?: unknown } | null
  return data === null ? null : data.state === "closed"
}

function records(repo: string): HandoffRecord[] | null {
  if (!existsSync(repo)) return null
  try {
    return readRecords(repo)
  } catch {
    return null
  }
}

// 이 인계의 이슈가 since 뒤에 이 맥으로 되돌아왔는가
const returnedAfter = (list: HandoffRecord[], record: HandoffRecord, since: number): boolean =>
  list.some((r) => r.role === "receive" && r.returned && r.issue === record.issue && recordedAtOf(r) > since)

// 끝나지 않은 줄을 본다. 끝낸 줄 수를 돌려준다.
//   이 저장소의 줄: 인계 기록으로 본다. 기능이 되돌아왔거나 인계 기록이 사라졌으면 끝내고, 오래된 예약은 지운다. 파일만 읽으므로 틱마다 한다.
//     다른 저장소의 줄은 기록으로 판단하지 않는다. 저장소마다 orch 폴더(ORCH_DIR)가 다를 수 있어 이 프로세스로는 그 저장소의 기록을 찾지 못할 수 있다
//   모든 저장소의 줄: 이슈가 닫혔으면 끝낸다. GitHub 조회라 맥 전체에서 CHECK_MS 에 한 번만 한다.
//     저장소 폴더가 없어졌으면 부른 저장소에서 조회한다. 닫힌 것을 확인하지 못하면 남긴다
export function closeLedgerRows(now: number, repo?: string): number {
  const before = readLedger()
  if (openRows(before).length === 0) return 0
  const ends: Array<{ handoff: string; reason: EndReason }> = []
  const stale: LedgerRow[] = []
  const key = repo ? repoKey(repo) : null
  const list = repo && key ? records(repo) : null
  if (key && list) {
    for (const row of openRows(before)) {
      if (row.repo !== key) continue
      if (!row.handoff) {
        const hasRecord = list.some((r) => r.role === "send" && r.item === row.item && r.state !== "done")
        if (!hasRecord && now - Date.parse(row.recordedAt) >= RESERVE_STALE_MS) stale.push({ ...row })
        continue
      }
      const record = list.find((r) => r.id === row.handoff)
      if (!record) ends.push({ handoff: row.handoff, reason: "record-gone" })
      else if (returnedAfter(list, record, Date.parse(row.recordedAt))) ends.push({ handoff: row.handoff, reason: "returned" })
    }
  }
  // 다른 저장소의 루프가 먼저 잡았으면 이슈 조회는 건너뛴다. 조회는 잠금 밖에서 한다
  const due = !before.checkedAt || now - Date.parse(before.checkedAt) >= CHECK_MS
  const mine =
    due &&
    editLedger((ledger) => {
      if (ledger.checkedAt && now - Date.parse(ledger.checkedAt) < CHECK_MS) return false
      ledger.checkedAt = new Date(now).toISOString()
      return true
    })
  if (mine) {
    const ended = new Set(ends.map((end) => end.handoff))
    for (const row of openRows(readLedger())) {
      if (!row.handoff || !row.issue || ended.has(row.handoff)) continue
      if (issueClosed(existsSync(row.repo) ? row.repo : (repo ?? process.cwd()), row.issue) === true) ends.push({ handoff: row.handoff, reason: "issue-closed" })
    }
  }
  for (const end of ends) endByHandoff(end.handoff, end.reason, new Date(now))
  if (stale.length > 0) {
    editLedger((ledger) => {
      for (const gone of stale) {
        // 조회하는 사이 이 예약을 이어 쓰면 시각이 새로 적힌다. 모을 때 본 그 예약일 때만 지운다
        const at = ledger.rows.findIndex((r) => !r.endedAt && !r.handoff && r.repo === gone.repo && r.item === gone.item && r.recordedAt === gone.recordedAt)
        if (at >= 0) ledger.rows.splice(at, 1)
      }
    })
  }
  return ends.length + stale.length
}

// 이 저장소의 보낸 기록을 지금 장부에 맞춘 적이 있는가. 아니면 장부에 줄이 없는 것이 끝났다는 뜻이 아니다
export function ledgerSynced(repo: string, ledger: Ledger): boolean {
  return ledger.id !== "" && readMemo(repo).ledger === ledger.id
}

// 장부를 잃고 새로 만든 뒤 처음이면 이 저장소의 보낸 기록으로 줄을 다시 만든다. 이미 끝난 기능은 다음 끝내기 조회가 이슈 상태로 다시 끝낸다
export function rebuildLedger(repo: string): void {
  const list = readRecords(repo)
  const sends = list.filter((r) => r.role === "send" && r.state !== "preparing" && r.issue)
  // 되돌아온 인계만 있으면 넣을 줄이 없다. 맞춘 것을 메모에 남기려고 장부 번호는 만든다
  if (sends.length > 0 && !readLedger().id) editLedger((ledger) => void (ledger.id ||= randomUUID()))
  const ledger = readLedger()
  const memo = readMemo(repo)
  const fresh = !ledger.id || memo.ledger !== ledger.id
  for (const record of sends) {
    // 끝나지 않은 인계는 늘 맞춘다. 회신까지 끝난 인계는 장부가 바뀌었을 때만 다시 넣는다
    if (record.state === "done" && !fresh) continue
    if (ledger.rows.some((row) => row.handoff === record.id)) continue
    // 되돌아온 인계는 넣지 않는다. recordSend 가 같은 항목의 열린 줄을 이어 써서, 지금 넘겨 둔 인계의 줄에 앞 인계의 번호나 시각이 남는다
    if (returnedAfter(list, record, recordedAtOf(record))) continue
    recordSend({ instance: record.peer.id, repo: repoKey(repo), item: record.item, issue: record.issue, handoff: record.id, recordedAt: new Date(recordedAtOf(record)).toISOString() })
  }
  const id = readLedger().id
  if (id && memo.ledger !== id) writeMemo(repo, { ledger: id })
}

// ---- 인계 이어 가기 --------------------------------------------------------------------------------------

// 주 Run 에 알리는 줄의 첫 낱말
const NOTICE_KINDS = new Set([
  "HANDOFF-RECEIVED",
  "HANDOFF-DONE",
  "HANDOFF-ADDRESS",
  "HANDOFF-RETURN-FAILED",
  "HANDOFF-SKIP",
  "HANDOFF-PULL-RECEIVED",
  "HANDOFF-VERIFICATION-WAIT",
  "HANDOFF-UNOWNED",
  "HANDOFF-PULL-RESENT",
  "HANDOFF-PULL-UNANSWERED",
  "RELAY-QUESTION",
  "RELAY-ANSWER",
  "RELAY-FOLLOWUP",
  "RELAY-CLOSED",
  "RELAY-LATE",
  "RELAY-UNREACHABLE",
  "RELAY-UNACKED",
  "RELAY-DELIVERED",
  "RELAY-WAIT",
])

// 자동으로 넘긴 뒤 어느 맥도 맡지 않는 PR 의 안내. 코디네이터가 명령의 출력을 보지 못하므로 알림에 붙인다
function unownedText(lines: string[]): string {
  const line = lines.find((entry) => entry.startsWith("HANDOFF-UNOWNED "))
  return line ? `. ${line.slice("HANDOFF-UNOWNED ".length)}` : ""
}

function collectLines(lines: string[], notices: Notice[], log: (line: string) => void, told: (kind: string, text: string) => boolean = () => true): void {
  for (const line of lines) {
    log(line)
    const at = line.indexOf(" ")
    const kind = at > 0 ? line.slice(0, at) : line
    const text = line.slice(at + 1)
    if (NOTICE_KINDS.has(kind) && told(kind, text)) notices.push({ kind, text })
  }
}

async function syncInbox(env: Env, run: string, relayOnly: boolean, notices: Notice[], log: (line: string) => void): Promise<void> {
  const done = await locked(lockFile(env.repo), () => capturedAsync(() => syncHandoffs(env, run, { relayOnly })))
  // HANDOFF-SKIP 은 상대 등록이나 머신 정책을 고치면 풀리는 보류만 알린다. 보류한 메시지는 읽은 것으로 적지 않고 noticed.json 에 남아 줄도 한 번만 나온다.
  // 다시 봐도 같아 끝낸 메시지는 여기서 고칠 것이 없어 기록에만 남긴다
  const noticed = readNoticed(env.repo)
  const seen = readSeen(env.repo)
  collectLines(done.lines, notices, log, (kind, text) => {
    const message = text.split(" ")[0]
    return kind !== "HANDOFF-SKIP" || (noticed.has(message) && !seen.has(message))
  })
  const followed: string[] = []
  await runRelayFollowups(env, run, {
    relayOnly,
    out: (line) => {
      followed.push(line)
    },
  })
  collectLines(followed, notices, log)
}

// 이 저장소에 질문 전달이나 인계로 할 일이 있는가. 머리 주석의 relaySyncTick 1
function relayActive(repo: string): boolean {
  if (readRelays(repo).some((r) => r.state === "open" || r.resendDue || (r.answerSentAt && !r.answerAckedAt) || (r.closedSentAt && !r.closedAckedAt))) return true
  const list = records(repo) ?? []
  if (list.some((r) => (r.role === "receive" && !r.pullDoneAt) || (r.role === "send" && (r.state !== "done" || (r.pullRequestedAt !== undefined && !r.pullSettledAt))))) return true
  const key = repoKey(repo)
  const ledger = readLedger()
  if (openRows(ledger).some((row) => row.repo === key)) return true
  // 장부를 잃었으면 회신까지 끝난 보낸 기록만 있어도 이 틱의 rebuildLedger 가 줄을 다시 만든다
  if (list.some((r) => r.role === "send" && r.state !== "preparing" && r.issue) && !ledgerSynced(repo, ledger)) return true
  return distributePlan(repo).state === "on"
}

export async function relaySyncTick(repo: string, run: string, deps: Deps & { offline?: boolean } = {}, log: (line: string) => void = () => {}): Promise<Notice[]> {
  const now = (deps.now ?? Date.now)()
  const notices: Notice[] = []
  if (!relayActive(repo)) return notices
  let env: Env
  try {
    env = handoffEnv(repo, boardPath(repo))
  } catch (e) {
    // 저장소 경계 설정이 없거나 틀렸다. 분배를 켠 저장소면 distributeTick 이 그 이유를 알린다
    if (!(e instanceof Refused) && !(e instanceof ClaimError)) throw e
    return notices
  }
  const offline = deps.offline === true
  await syncInbox(env, run, offline, notices, log)
  const ticked = await locked(lockFile(repo), () => {
    const lines = relayTick(env, now)
    if (readNoticeRun(repo) !== run) {
      const told = new Set(notices.filter((n) => n.kind === "RELAY-QUESTION" || n.kind === "RELAY-ANSWER" || n.kind === "RELAY-DELIVERED").map((n) => n.text.split(" ")[0]))
      lines.push(...renotice(env, run, told))
      writeNoticeRun(repo, run)
    }
    return lines
  })
  collectLines(ticked, notices, log)
  if (offline) return notices
  await noteNoReplies(repo, now, notices)
  // 지금 코디네이터 터미널을 아직 알리지 않은 상대(시작 때 보내지 못했거나 그 뒤에 기능이 걸린 상대)에게 알린다. 실패 줄은 같은 이유를 틱마다 알리지 않게 기록에만 남긴다
  for (const line of notifyAddress(repo, process.env.ORCA_TERMINAL_HANDLE, (url) => issueClosed(repo, url))) {
    log(line)
    if (line.startsWith("ADDRESS-NOTICE ")) notices.push({ kind: "ADDRESS-NOTICE", text: `${line.slice("ADDRESS-NOTICE ".length)} 이 저장소의 새 코디네이터 터미널을 상대 인스턴스에 알렸다` })
  }
  rebuildLedger(repo)
  return notices
}

// 독립 검증 기록을 넣어 보낸 인계(v2)의 회신 없음 알림. 옛 버전의 상대는 이 메시지를 버리고도 알리지 않는다. 분배 설정과 관계없이 돌고, 방금 받은 회신을 처리한 뒤에 본다
async function noteNoReplies(repo: string, now: number, notices: Notice[]): Promise<void> {
  if (!readRecords(repo).some((record) => noReplyDue(record, now, RETRY_MS))) return
  await locked(lockFile(repo), () => {
    for (const record of readRecords(repo)) {
      if (!noReplyDue(record, now, RETRY_MS)) continue
      record.noticedAt = new Date(now).toISOString()
      writeRecord(repo, record)
      notices.push({
        kind: "HANDOFF-NO-REPLY",
        text: `${record.item} ${record.id} ${record.peer.environment} 가 독립 검증 기록이 든 인계에 회신하지 않았다. 옛 버전의 orch 는 이 메시지를 받지 않고, 새 버전도 기록을 저장하지 못하면 맡지 않는다. 다음: 그 인스턴스의 플러그인을 업데이트하고 HANDOFF-VERIFICATION-WAIT 알림이 있는지 확인한 뒤 \`orch board handoff ${record.item} --on ${record.peer.environment}\` 로 다시 보낸다`,
      })
    }
  })
}

// 루프가 넘긴 인계에 회신이 없으면 한 번 다시 보내고, 그래도 없으면 한 번 알린다. 시각 칸은 저장소 인계 잠금 안에서 다시 읽고 고친다
async function retrySends(env: Env, now: number, notices: Notice[], log: (line: string) => void): Promise<void> {
  const time = (value: string | undefined) => (value ? Date.parse(value) : null)
  const due = (record: HandoffRecord) => {
    if (record.role !== "send" || record.state === "preparing") return null
    const action = retryAction(
      { auto: record.auto === true, done: record.state === "done", recordedAt: recordedAtOf(record), retriedAt: time(record.retriedAt), noticedAt: time(record.noticedAt) },
      now,
    )
    // 검증 기록을 넣은 인계의 알림은 noteNoReplies 가 낸다
    return action === "notice" && record.messageVersion === 2 ? null : action
  }
  for (const seen of readRecords(env.repo)) {
    if (!due(seen)) continue
    await locked(lockFile(env.repo), async () => {
      const record = readRecord(env.repo, seen.id)
      const action = record ? due(record) : null
      if (!record || !action) return
      const stamp = new Date(now).toISOString()
      if (action === "notice") {
        record.noticedAt = stamp
        writeRecord(env.repo, record)
        notices.push({
          kind: "DISTRIBUTE-NO-REPLY",
          text: `${record.item} ${record.id} ${record.peer.environment} 가 다시 보낸 인계에도 회신하지 않았다. 자동으로 풀지 않는다. 상대 코디네이터를 확인한다`,
        })
        return
      }
      record.retriedAt = stamp
      writeRecord(env.repo, record)
      try {
        const sent = await withClaimLock(record.issue, () => handingOver(env, record.item, () => captured(() => sendHandoff(env, record.item, record.peer.id, undefined, { auto: true }))))
        for (const line of sent.lines) log(line)
        const failed = sent.lines.find((line) => line.startsWith("HANDOFF-REFUSED "))
        notices.push({
          kind: "DISTRIBUTE-RESENT",
          text: `${record.item} ${record.id}${failed ? ` 다시 보내지 못했다: ${failed.slice("HANDOFF-REFUSED ".length)}` : " 회신이 없어 같은 인계를 다시 보냈다"}${unownedText(sent.lines)}`,
        })
      } catch (e) {
        if (!(e instanceof Refused) && !(e instanceof ClaimError)) throw e
        notices.push({ kind: "DISTRIBUTE-RESENT", text: `${record.item} ${record.id} 다시 보내지 못했다: ${oneLine(e)}` })
      }
    })
  }
}

// ---- 기다리는 기능 넘기기 --------------------------------------------------------------------------------

type Item = Record<string, unknown>

// 그 기능이 쓴 워크트리에 커밋하지 않은 변경이 있는지. 보드 worker 줄은 워크트리를 폴더 이름으로만 적으므로(lib/board/board.ts)
// 저장소의 git 워크트리 목록에서 이름이나 브랜치가 같은 실제 경로를 찾아 본다. 끝난 worker 가 쓴 다른 브랜치의 워크트리도 본다
function dirty(repo: string, item: Item, waiting: Waiting): boolean {
  const names = new Set<string>()
  const branches = new Set<string>()
  if (typeof item.branch === "string" && item.branch) branches.add(item.branch)
  for (const row of boardWorkerRows(item)) {
    names.add(basename(row.worktree))
    if (row.branch) branches.add(row.branch)
  }
  for (const row of waiting.rows) if (row.worktree) names.add(basename(row.worktree))
  const paths = new Set<string>()
  for (const row of waiting.rows) if (row.worktree && isAbsolute(row.worktree)) paths.add(row.worktree)
  const listed = git(repo, ["worktree", "list", "--porcelain"])
  // 목록을 읽지 못하면 변경이 없다고 볼 근거가 없다
  if (listed.code !== 0) return names.size > 0 || branches.size > 0
  for (const block of listed.stdout.split("\n\n")) {
    const dir = /^worktree (.+)$/m.exec(block)?.[1]
    if (!dir) continue
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1]
    if (names.has(basename(dir)) || (branch && branches.has(branch))) paths.add(dir)
  }
  for (const dir of paths) {
    if (!existsSync(dir)) continue
    const status = git(dir, ["status", "--porcelain"])
    if (status.code !== 0 || status.stdout.trim()) return true
  }
  return false
}

function factsOf(repo: string, id: string, item: Item, waiting: Waiting): Facts {
  const issue = typeof item.issue === "string" && item.issue ? item.issue : null
  let holder: Facts["holder"] = "none"
  if (issue) {
    const ctx = claimContext(repo, issue)
    const state = formalClaims(readClaims(ctx).state, { login: ctx.login, mac: ctx.self.id })
    holder = state.pending ? "other" : !state.holder ? "none" : sameSide(state.holder, { login: ctx.login, mac: ctx.self.id }) ? "self" : "other"
  }
  return {
    working: boardWorkerRows(item).some((row) => row.status === "working"),
    dirty: dirty(repo, item, waiting),
    received: issue
      ? readRecords(repo)
          .filter((r) => r.role === "receive" && r.issue === issue)
          .map((r) => ({ returned: r.returned === true, at: recordedAtOf(r) }))
      : [],
    holder,
    handoff: activeHandoff(repo, id, issue ?? undefined),
  }
}

// 기준 브랜치의 기능 스펙. 로컬 워크트리의 문서는 보지 않는다. 받는 쪽도 같은 기준 브랜치에서 읽기 때문이다. 인계 요약의 목표 문장에만 쓴다
function baseSpec(repo: string, item: Item): string | null {
  const folder = typeof item.feature === "string" ? item.feature.replace(/\/+$/, "") : ""
  if (!folder) return null
  const featureRepo = featureRepoOf(repo, item)
  const spec = git(featureRepo, ["show", `origin/${defaultBranch(featureRepo)}:${folder}/spec.md`])
  return spec.code === 0 ? spec.stdout : null
}

// 세기, 고르기, 예약을 머신 공용 잠금 안에서 한다. 두 저장소의 루프가 같은 인스턴스를 함께 골라도 상한을 넘지 않는다.
// 같은 기능의 예약이 남아 있으면 그 인스턴스를 그대로 쓴다(이슈를 만든 뒤 송신 전에 멈춘 틱을 이어 간다)
export function reserveInstance(list: Instance[], key: string, item: string, now: number): { instance: Instance } | Refusal {
  return editLedger((ledger) => {
    const mine = openRow(ledger, key, item)
    if (mine?.handoff) return { reason: "handoff", text: `넘김 장부에 인계 ${mine.handoff} 가 끝나지 않았다` }
    if (mine) {
      const same = list.find((row) => row.id === mine.instance)
      // 이어 쓰는 예약은 시각을 새로 적는다. 다른 저장소 루프의 끝내기가 오래된 예약으로 보고 지우지 않게 한다
      if (same) {
        mine.recordedAt = new Date(now).toISOString()
        return { instance: same }
      }
      ledger.rows.splice(ledger.rows.indexOf(mine), 1)
    }
    const choice = pickInstance(list, openCounts(ledger))
    if ("instance" in choice) ledger.rows.push({ instance: choice.instance.id, repo: key, item, recordedAt: new Date(now).toISOString() })
    return choice
  })
}

type LaunchRead = { texts: string[] } | { failure: "unreadable" | "private-words" | "only-spec" }

// 대기 항목의 지시서 본문. 경로가 없으면 빈 목록이다. 하나라도 비공개 낱말이면 private-words 가 읽기 실패보다 먼저다.
// 일부만 읽히면 읽은 본문은 넘기지 않는다. 클라우드에서만 시작하는 띄우기가 있으면 그때 only-spec 이다. 받는 쪽은 본문의 `cloud: only` 로만 그 사실을 안다
function launchSpecs(rows: Array<{ spec?: string | null; cloudOnly?: true }>): LaunchRead {
  const only = rows.filter((row) => row.cloudOnly).map((row) => row.spec)
  const paths = [...new Set(rows.map((row) => row.spec).filter((spec): spec is string => typeof spec === "string" && spec !== ""))]
  if (paths.length === 0) return { texts: [] }
  const texts: string[] = []
  let unreadable = false
  let marksLost = false
  const words = readPrivateWords()
  for (const file of paths) {
    let text: string
    try {
      text = readFileSync(file, "utf8")
    } catch {
      unreadable = true
      continue
    }
    if (matchedEntry(text, words) !== null) return { failure: "private-words" }
    if (only.includes(file) && readSpecFrontmatter(text).format !== "frontmatter") marksLost = true
    texts.push(text)
  }
  if (only.length > 0 && (unreadable || marksLost)) return { failure: "only-spec" }
  return unreadable ? { failure: "unreadable" } : { texts }
}

// 지시서가 가리키는 경로가 이 맥에만 있는 파일인지. 있는 파일만 본다. 상대 경로는 주 checkout 기준이다.
// 저장소 안이면 orch 폴더 안이거나 git 이 무시하는 파일이고, 저장소 밖이면 홈 폴더나 임시 폴더 아래 파일이다(시스템 경로와 두 폴더 자신은 받는 쪽에도 있다)
function localPathCheck(repo: string): (path: string) => boolean {
  const real = (path: string) => {
    try {
      return realpathSync(path)
    } catch {
      return null
    }
  }
  const top = real(mainCheckout(repo)) ?? repo
  const orch = real(orchDir(repo))
  const roots = [homedir(), tmpdir(), "/tmp"].map(real).filter((dir): dir is string => dir !== null)
  const under = (dir: string, path: string) => {
    const rel = relative(dir, path)
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
  }
  return (token) => {
    const path = real(token.startsWith("~/") ? join(homedir(), token.slice(2)) : isAbsolute(token) ? token : join(top, token))
    if (!path) return false
    if (under(top, path)) return (orch !== null && under(orch, path)) || git(top, ["check-ignore", "-q", "--no-index", relative(top, path).split(sep).join("/")]).code === 0
    return !roots.includes(path) && roots.some((dir) => under(dir, path))
  }
}

type Attempt = { sent: true; notice: Notice } | { sent: false; refusal: Refusal }

async function handOver(env: Env, plan: Extract<Plan, { state: "on" }>, waiting: Waiting, now: number, log: (line: string) => void): Promise<Attempt> {
  const repo = env.repo
  const held = (reason: string, text: string): Attempt => ({ sent: false, refusal: { reason, text } })
  const id = waiting.item
  const item = id ? (readBoard(env.board).find((row) => row.id === id) as Item | undefined) : undefined
  if (!id || !item) return { sent: false, refusal: eligibility({ ...waiting, item: null }, { working: false, dirty: false, received: [], holder: "none", handoff: null })! }
  // 인계는 이 저장소의 origin 에 있는 이슈만 넘긴다. 기능 폴더가 다른 저장소면 이슈를 만들기 전에 멈춘다
  if (repoKey(featureRepoOf(repo, item)) !== repoKey(repo)) return held("other-repo", "기능 폴더가 다른 저장소에 있어 넘기지 않는다. 그 저장소의 코디네이터가 넘긴다")
  let facts: Facts
  try {
    facts = factsOf(repo, id, item, waiting)
  } catch (e) {
    return held("issue", `이슈의 맡은 쪽을 확인하지 못했다: ${oneLine(e)}`)
  }
  const refusal = eligibility(waiting, facts)
  if (refusal) return { sent: false, refusal }
  try {
    handoffCommit(repo, typeof item.branch === "string" ? item.branch : "")
  } catch (e) {
    if (!(e instanceof Refused) && !(e instanceof ClaimError)) throw e
    return held(e instanceof Refused ? "unpushed" : "remote", oneLine(e))
  }
  // 지시서를 읽지 못하면 본문 없이 넘긴다. 클라우드에서만 시작하는 작업은 넘기지 않는다. 받는 쪽이 이슈와 기준 브랜치의 스펙으로 지시서를 쓴다. 비공개 낱말은 예약과 이슈보다 먼저 멈춘다
  const launch = launchSpecs(waiting.rows)
  if ("failure" in launch && launch.failure === "private-words") return held("private-words", "지시서에 비공개 낱말이 있어 넘기지 않는다")
  if ("failure" in launch && launch.failure === "only-spec") return held("only-spec", "클라우드에서만 시작하는 작업의 지시서를 모두 읽지 못해 넘기지 않는다. 지시서를 되살리면 다음 틱에 다시 본다")
  const texts = "texts" in launch ? [...new Set(launch.texts)] : []
  // 받는 쪽은 지시서 본문만 받는다. 이 맥에만 있는 파일을 가리키면 받는 worker 가 읽지 못하므로 예약과 이슈보다 먼저 멈춘다
  const isLocal = localPathCheck(repo)
  const local = [...new Set(texts.flatMap((text) => specLocalRefs(text, isLocal)))]
  if (local.length > 0)
    return held(
      "local-file",
      `지시서가 이 맥에만 있는 파일(${local[0]}${local.length > 1 ? ` 외 ${local.length - 1}개` : ""})을 가리켜 넘기지 않는다. 내용을 지시서에 옮기거나 저장소에 커밋하면 다음 틱에 다시 본다`,
    )
  // 기준 브랜치의 스펙은 요약의 목표 문장에만 쓴다. 사람 없는 인스턴스도 단계와 관계없이 넘긴다(스펙 REQ18)
  const spec = baseSpec(repo, item)
  const stage = waiting.rows.find((row) => row.stage)?.stage ?? null
  const key = repoKey(repo)
  const picked = reserveInstance(plan.list, key, id, now)
  if (!("instance" in picked)) return { sent: false, refusal: picked }
  const instance = picked.instance
  let recorded = false
  try {
    // 지시서가 여럿이면 칸이 있는 것을 본다. 채운 것이 비운 것보다 앞선다
    const shown = texts.map(directivePublicText)
    const written = shown.find(Boolean) ?? shown.find((one) => one === null)
    const issue = await ensureIssueForDistribution(repo, id, written)
    for (const line of issue.lines) log(line)
    if (!issue.ok || !issue.issue) return held("issue", issue.lines.join(" | ") || "이슈를 만들거나 맡지 못했다")
    editLedger((ledger) => {
      const row = openRow(ledger, key, id)
      if (row) row.issue = issue.issue!
    })
    const head = summaryHead(Math.floor((now - waiting.registeredAt) / 60_000), stage)
    const full = summaryText(head, spec ? specGoal(spec) : null, SUMMARY_MAX)
    const summary = summaryProblem(full) ? head : full
    const sent = await locked(lockFile(repo), () =>
      withClaimLock(issue.issue, () => handingOver(env, id, () => captured(() => sendHandoff(env, id, instance.id, summary, { auto: true, ...(texts.length > 0 ? { specs: texts } : {}) })))),
    )
    for (const line of sent.lines) log(line)
    recorded = sent.value.id !== null
    const failed = sent.lines.find((line) => line.startsWith("HANDOFF-REFUSED "))
    await dropLaunchWaitsOfItem(repo, id)
    return {
      sent: true,
      notice: {
        kind: "DISTRIBUTED",
        text: `${id} ${instance.id} ${sent.value.id}${failed ? ` 보내지 못해 30분 뒤 다시 보낸다: ${failed.slice("HANDOFF-REFUSED ".length)}` : ""}${unownedText(sent.lines)}`,
      },
    }
  } catch (e) {
    if (!(e instanceof Refused) && !(e instanceof ClaimError)) throw e
    return held("handoff", `인계를 보내지 못했다: ${oneLine(e)}`)
  } finally {
    // 인계 기록이 남기 전에 끝났으면 예약을 지운다. 인계 번호가 채워진 줄은 지워지지 않는다
    if (!recorded) dropReservation(key, id)
  }
}

async function distributeWaiting(env: Env, plan: Extract<Plan, { state: "on" }>, now: number, notices: Notice[], log: (line: string) => void): Promise<void> {
  const repo = env.repo
  if (launchWaits(repo).length === 0) return
  // 대기 목록 재시도와 같은 잠금이다. 판단부터 대기 항목 삭제까지 쥐어, launch-queue 단계가 같은 항목을 동시에 띄우지 않는다
  const lock = replayLock(repo)
  const token = acquireQueueLock(lock)
  if (!token) return
  try {
    for (const waiting of dueFeatures(launchWaits(repo), now, plan.machine.waitMin)) {
      const attempt = await handOver(env, plan, waiting, now, log)
      if (attempt.sent) {
        notices.push(attempt.notice)
        return
      }
      const { reason, text } = attempt.refusal
      const note = `${reason} ${text}`
      const ids = new Set(waiting.rows.map((row) => row.id))
      const changed = waiting.rows.some((row) => (row.distributeNote ?? "").split(" ")[0] !== reason)
      await editLaunchWaits(repo, (rows) => {
        for (const row of rows) if (ids.has(row.id)) row.distributeNote = note
      })
      // 지시서를 잃은 것은 대기열 단계가 이미 알렸다(loop/steps/launch-queue.ts 의 LAUNCH-WAIT-SPEC)
      const told = reason === "only-spec" && waiting.rows.some((row) => row.cloudSpecLost)
      if (changed && !told) notices.push({ kind: "DISTRIBUTE-HELD", text: `${waiting.item ?? waiting.rows[0].id} ${note}` })
    }
  } finally {
    releaseQueueLock(lock, token)
  }
}

// ---- 틱 --------------------------------------------------------------------------------------------------

export async function distributeTick(repo: string, run: string, deps: Deps = {}, log: (line: string) => void = () => {}): Promise<Notice[]> {
  const now = (deps.now ?? Date.now)()
  const notices: Notice[] = []
  closeLedgerRows(now, repo)
  const plan = distributePlan(repo)
  // 같은 설정 문제는 한 번만 알린다. 문제가 풀리면 기억을 지워 다음 문제를 다시 알린다. 새 문제는 알림이 간 뒤 부르는 쪽이 적는다
  const memo = { ...readMemo(repo), ...deps.told }
  const remember = deps.remember ?? ((slot: NoticeMemo, text: string) => rememberNote(repo, slot, text))
  const tellOnce = (slot: NoticeMemo, text: string) => {
    if ((memo[slot] ?? "") === text) return
    if (text) notices.push({ kind: "DISTRIBUTE-CONFIG", text, memo: slot })
    else remember(slot, "")
  }
  const dropped = plan.state === "on" ? plan.dropped.map((row) => `${row.id}: ${row.why}`).join(" | ") : ""
  const configNote = plan.state === "problem" ? plan.text : dropped ? `후보에서 뺀 인스턴스가 있다. ${dropped}` : ""
  tellOnce("configNote", configNote)
  let env: Env | null = null
  let envNote = ""
  if (plan.state === "on") {
    try {
      env = handoffEnv(repo, boardPath(repo))
    } catch (e) {
      if (!(e instanceof Refused) && !(e instanceof ClaimError)) throw e
      envNote = oneLine(e)
    }
  }
  // configNote 와 따로 기억한다. 후보에서 뺀 인스턴스가 바뀌어도 그대로인 이 이유를 다시 알리지 않는다
  tellOnce("envNote", envNote)
  if (plan.state !== "on" || !env) return notices
  await retrySends(env, now, notices, log)
  // 넘길 인스턴스를 적지 않은 머신은 받기만 한다. 받은 인계 처리와 장부 맞추기까지만 한다
  if (plan.machine.instances.length > 0) await distributeWaiting(env, plan, now, notices, log)
  return notices
}

// ---- 상태 -------------------------------------------------------------------------------------------------

export type InstanceStatus = { id: string; open: number; max: number | null; rows: Array<LedgerRow & { replied: boolean | null }> }

// 인스턴스마다 넘겨 두고 끝나지 않은 기능. 머신 설정에 없는 인스턴스로 넘긴 기능도 보인다(max 는 null)
export function distributeStatus(): { instances: InstanceStatus[]; problem: string | null } {
  let machine: Instance[] = []
  let problem: string | null = null
  try {
    machine = distributeSettings().instances
  } catch (e) {
    problem = oneLine(e)
  }
  const rows = openRows(readLedger())
  const ids = [...new Set([...machine.map((row) => row.id), ...rows.map((row) => row.instance)])]
  const replied = (row: LedgerRow): boolean | null => {
    if (!row.handoff) return false
    const list = records(row.repo)
    const record = list?.find((r) => r.id === row.handoff)
    return record ? record.state === "done" : null
  }
  return {
    problem,
    instances: ids.map((id) => {
      const own = rows.filter((row) => row.instance === id)
      return { id, open: own.length, max: machine.find((row) => row.id === id)?.max ?? null, rows: own.map((row) => ({ ...row, replied: replied(row) })) }
    }),
  }
}

// orch status 의 DISTRIBUTE 줄에 쓰는 글. 넘겨 둔 기능이 없으면 빈 문자열이다
export function distributeSummary(): string {
  const { instances } = distributeStatus()
  const busy = instances.filter((row) => row.open > 0)
  return busy.map((row) => `${row.id} ${row.open}/${row.max ?? "?"}`).join(", ")
}
