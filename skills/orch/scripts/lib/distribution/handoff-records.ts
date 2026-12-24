// 맥 사이 인계의 로컬 기록과 메시지 꼴. 설계: docs/features/orch/multi-mac/design.md 「인터페이스와 데이터」, 「실패와 일관성」.
// 흐름은 board/board-handoff.ts 가 맡고, 이 파일은 기록의 읽기와 쓰기, 메시지 본문, 요약 검사를 갖는다.
//
// 기록: <orch 루트>/state/handoffs/<인계 번호>.json. 한 맥에서 보낸 인계와 받은 인계를 role 로 나눈다.
//   보내는 쪽 state: preparing(인계 준비 표시. 이슈 댓글과 메시지를 보내지 않았다) → recorded(기록만 남김, 넘김 댓글이나 전송이 끝나지 않았다)
//                    → sent(전송함) → done(원본을 내렸거나 내리지 않기로 했다). preparing 은 `--prepare` 로만 만들고 `--prepare --cancel` 로만 지운다
//   받는 쪽 state:   registered(보드에 올림) → claimed(맡음 댓글을 달았다) → replied(회신을 보냈다. 작업을 시작할 수 있다)
//   messages 는 이 인계로 처리한 Orca 메시지 id 다. 같은 메시지를 두 번 처리하지 않는다.
//   recordedAt 은 기록을 처음 만든 시각이다(없는 옛 기록은 updatedAt 으로 읽는다). 준비 표시에서 이어 간 기록은 송신을 시작한 시각이다.
//   auto 는 상주 루프가 넘긴 인계다. 루프는 auto 인 기록만 다시 보내고(retriedAt), 그래도 회신이 없으면 한 번 알린다(noticedAt).
//   branch 와 commit 이 빈 문자열이면 브랜치 없는 인계다. 메시지에는 `-` 로 적는다.
//   returned 는 받은 기록에만 있다. 이 맥이 넘겼던 이슈가 되돌아왔다는 뜻이다(docs/features/orch/instance-distribution/design.md).
//   specs 는 자동 인계가 보내는 지시서 본문이다. 메시지 헤더 specs 칸에 base64url(JSON 문자열 배열)로 넣고, 요약의 --- 뒤에는 넣지 않는다.
//   pull* 칸은 가져오기(board handoff --pull, docs/features/orch/instance-distribution/design.md 의 "가져오기")의 시각과 실패 이유다. 아래 HandoffRecord 주석을 본다.
//   pr_rows 는 보내는 쪽 PR 줄의 번호, PR 번호, 머지 여부다. 메시지 헤더 pr_rows 칸에 base64url(JSON)로 넣고, 저장소 경로는 넣지 않는다.
//   칸이 없는 옛 메시지는 그대로 읽는다. 칸이 있는데 형식이 아니면 메시지를 버린다. 빈 배열은 칸을 생략한다.
//   verificationTargets 는 보내는 기록에만 있다. 넘기는 기능에서 아는 브랜치 전부와 그 PR 번호다. 메시지를 만들기 전에 저장하고, 저장한 뒤로 이 맥은 그 브랜치의 PR 을 자동 머지하지 않고(loop/pr-ownership.ts) 검증을 새로 적지 않는다
//   (lib/verification/store.ts). 기능이 되돌아와 이 맥이 다시 맡으면 지운다.
//   verifiedBranches 는 보내는 기록과 받은 기록에 있다. 검증 기록이 실제로 메시지에 든 브랜치이고, 자동 머지의 담당 판정(loop/pr-ownership.ts)이 대표 브랜치와 함께 읽는다.
//   messageVersion 이 2 면 검증 기록을 넣어 보낸 인계다. sentAt 은 그 메시지를 마지막으로 보낸 시각이고 회신 없음 알림(noReplyDue)이 읽는다.
// 잠금: 같은 폴더의 .lock 하나를 보내기와 --sync 가 함께 잡는다(lib/flock.ts). 보드 쓰기는 이 잠금 안에서 board.ts 를 부른다.
//   .deliver.lock 은 맥의 답을 worker 에게 전하는 동안만 잡는다(lib/distribution/relay.ts 의 deliverAnswers).
// 메시지: 제목 `[orch 인계] <번호>` 나 `[orch 인계 회신] <번호>`, 본문 첫 줄 `orch-handoff v1`, `키: 값` 줄, `---` 뒤 요약.
//   독립 검증 기록이 있으면 verifications 칸에 base64url(JSON)로 넣고 첫 줄을 `orch-handoff v2` 로 쓴다. 옛 버전은 모르는 칸을 조용히 무시하지만 첫 줄이 다르면 메시지를 버리므로, 기록 없이 기능을 맡지 않는다.
//   다른 맥 회신에는 원래 메시지를 가리키는 칸이 없어 인계 번호를 제목과 본문에 함께 넣는다.
// 보낸 쪽: Orca 는 다른 맥에서 온 메시지의 from_handle 을 `<터미널 handle> on <보낸 맥 장치 이름>` 으로 적는다(2026-12-07 실측).
//   원격 여부나 환경 id 를 따로 적는 칸은 없다. remoteSender 가 이 꼴을 나누고, 접미어가 없는 값은 로컬 메시지로 본다.
// 주소 변경: 제목 `[orch 주소 변경] <보낸 맥 id>`, 본문 첫 줄 `orch-address v1`, `from`, `to`, `coordinator`(새 코디네이터 터미널) 줄.
//   코디네이터 세션이 다시 떠 터미널이 바뀐 쪽이 진행 중인 기능이 걸린 상대에게 보낸다(lib/distribution/address-notice.ts). 받는 쪽 --sync 는 환경과 장치로 알아보는 상대
//   (머신 정책 `match: "environment"`)의 것만 받아 저장소 경계 설정의 그 상대 coordinator 와 끝나지 않은 기록의 peer.coordinator 를 바꾼다.
// 되돌림 실패: 제목 `[orch 되돌림 실패] <받은 인계 번호>`, 본문 첫 줄 `orch-return v1`, `id`, `from`, `to`, `reason` 줄.
//   가져오기 요청으로 돈 `--return` 이 진행 중 커밋이나 push 를 하지 못했을 때 원래 맥에 실패했다는 사실만 보낸다. 같은 이유는 한 번만 보낸다. reason 은 RETURN_REASONS 의 낱말이고 사용자 글을 넣지 않는다.
//   로컬 send 의 --from 도 같은 문자열을 그대로 받으므로 이 확인은 위조를 막지 못한다. 요청은 claimIssue 가 이 맥으로 넘긴 댓글을, 회신은 finishSend 가 받는 맥의 맡음을 이슈에서 다시 확인한다.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { isObject } from "../../core/json.ts"
import { parseVerification, VERIFICATION_VERSION } from "../../core/verification.ts"
import type { BranchRecord } from "../../core/verification.ts"
import { saveText, savedText } from "../fs.ts"
import { handOverStatePath, stateFile, type StateFile } from "../state-layout.ts"
import { matchedEntry, readPrivateWords } from "../private-words.ts"

export type Peer = { id: string; environment: string; coordinator: string }
export type SendState = "preparing" | "recorded" | "sent" | "done"
export type ReceiveState = "registered" | "claimed" | "replied"
export type HandoffRecord = {
  version: 1
  id: string
  role: "send" | "receive"
  state: SendState | ReceiveState
  issue: string
  issueSource?: "task"
  item: string
  peer: Peer
  branch: string
  commit: string
  summary: string
  messages: string[]
  note?: string
  recordedAt?: string
  retriedAt?: string
  noticedAt?: string
  auto?: boolean
  returned?: boolean
  // 가져오기(PR4). 보낸 기록: pullRequestedAt(맥이 요청한 시각), pullRetriedAt, pullNoticedAt, pullSettledAt(되돌아온 인계나 되돌림 실패를 받은 시각).
  // 받은 기록: pullRequestedAt(요청을 받은 시각), pullDoneAt(되돌림 송신을 마친 시각), pullFailedReason(마지막으로 알린 되돌림 실패 이유)
  pullRequestedAt?: string
  pullRetriedAt?: string
  pullNoticedAt?: string
  pullSettledAt?: string
  pullDoneAt?: string
  pullFailedReason?: ReturnReason
  // 자동 인계가 함께 보낸 지시서 본문. 다시 보낼 때 메시지 헤더에 넣는다. 없으면 칸을 생략한다
  specs?: string[]
  verificationTargets?: VerificationTarget[]
  verifiedBranches?: string[]
  messageVersion?: 2
  sentAt?: string
  updatedAt: string
}
// 독립 검증 기록을 함께 넘기는 브랜치. prs 는 보드의 PR 줄에서 온 번호다
export type VerificationTarget = { branch: string; prs: number[] }

export const NO_BRANCH = "-"

// 기록을 처음 만든 시각(ms). 옛 기록은 updatedAt 으로 읽는다
export function recordedAtOf(record: HandoffRecord): number {
  return Date.parse(record.recordedAt ?? record.updatedAt)
}

export const SUMMARY_MAX = 500

// 다른 맥에서 온 메시지의 보낸 쪽을 터미널 handle 과 장치 이름으로 나눈다. 로컬 메시지 꼴이면 null 이다
export function remoteSender(fromHandle: string | undefined): { terminal: string; device: string } | null {
  const found = /^(\S+) on (\S.*)$/.exec(fromHandle ?? "")
  return found ? { terminal: found[1], device: found[2].trim() } : null
}
export const SUBJECT = { request: "[orch 인계]", reply: "[orch 인계 회신]" } as const
export type MessageKind = keyof typeof SUBJECT
// 인계 메시지의 PR 줄 하나. 저장소 경로는 넣지 않는다
export type HandoffPrLink = { number: number; pr: number; merged: boolean }
export type HandoffMessage = {
  kind: MessageKind
  id: string
  issue: string
  issueSource?: "task"
  branch: string
  commit: string
  from: string
  to: string
  summary: string
  specs?: string[]
  rows?: HandoffPrLink[]
  // 브랜치마다의 독립 검증 기록. 있으면 v2 메시지다
  verifications?: BranchRecord[]
}

function encodeField(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url")
}

// 칸이 있는데 문자열 배열이 아니면 null. 빈 배열은 칸을 생략한 것과 같이 빈 배열로 돌려준다
function decodeSpecs(encoded: string): string[] | null {
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) return null
    return parsed as string[]
  } catch {
    return null
  }
}

// 칸이 있는데 { number, pr, merged } 목록이 아니면 null. 빈 배열은 칸을 생략한 것과 같이 빈 배열로 돌려준다
function decodeRows(encoded: string): HandoffPrLink[] | null {
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown
    if (!Array.isArray(parsed)) return null
    const rows: HandoffPrLink[] = []
    for (const item of parsed) {
      if (item === null || typeof item !== "object") return null
      const row = item as Record<string, unknown>
      if (!Number.isInteger(row.number) || (row.number as number) < 1) return null
      if (!Number.isInteger(row.pr) || (row.pr as number) < 1) return null
      if (typeof row.merged !== "boolean") return null
      rows.push({ number: row.number as number, pr: row.pr as number, merged: row.merged })
    }
    return rows
  } catch {
    return null
  }
}

// 기록 파일과 같은 규칙으로 읽는다. 하나라도 모르는 버전이나 사건이면 null 이고 메시지를 버린다
function decodeVerifications(encoded: string): BranchRecord[] | null {
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown
    if (!Array.isArray(parsed) || parsed.length === 0) return null
    const records: BranchRecord[] = []
    for (const item of parsed) {
      if (!isObject(item) || typeof item.branch !== "string" || !item.branch) return null
      const read = parseVerification(JSON.stringify(item), item.branch)
      if (!read.ok) return null
      records.push({ branch: item.branch, events: read.events })
    }
    return records
  } catch {
    return null
  }
}

export const handoffDir = (repo: string): StateFile => stateFile(repo, "handoffs")
const handoffFile = (repo: string, name: string): StateFile => stateFile(repo, "handoffs", name)

// lib/flock.ts 의 잠금은 다른 프로세스가 파일을 열어 쥔다. 쥔 채 상태가 옮겨져도 같은 파일을 쥐므로 풀리지 않는다
export function lockFile(repo: string): string {
  handoffDir(repo).write((dir) => void mkdirSync(dir, { recursive: true }))
  return handOverStatePath(repo, "handoffs", ".lock")
}

// 맥의 답을 worker 에게 전하는 동안 잡는 잠금. 보내는 데 오래 걸려 위 잠금과 나눈다. 이것을 쥔 채 위 잠금을 잡고, 거꾸로는 잡지 않는다
export function deliverLockFile(repo: string): string {
  handoffDir(repo).write((dir) => void mkdirSync(dir, { recursive: true }))
  return handOverStatePath(repo, "handoffs", ".deliver.lock")
}

export function newHandoffId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 14)
  return `ho-${stamp}-${Math.random().toString(36).slice(2, 6)}`
}

const ID = /^ho-\d{14}-[a-z0-9]{1,8}$/

export function readRecords(repo: string): HandoffRecord[] {
  return handoffDir(repo).read((dir) => {
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter((name) => ID.test(name.replace(/\.json$/, "")) && name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as HandoffRecord)
  })
}

export function readRecord(repo: string, id: string): HandoffRecord | null {
  if (!ID.test(id)) return null
  const text = savedText(handoffFile(repo, `${id}.json`))
  return text === null ? null : (JSON.parse(text) as HandoffRecord)
}

export function writeRecord(repo: string, record: HandoffRecord): void {
  const now = new Date().toISOString()
  // recordedAt 이 없는 옛 기록은 고치기 전의 updatedAt 이 처음 적은 시각이다
  record.recordedAt ??= record.updatedAt || now
  record.updatedAt = now
  saveText(handoffFile(repo, `${record.id}.json`), JSON.stringify(record, null, 1) + "\n")
}

// 이 메시지 id 들을 이미 처리했다(인계와 맞지 않아 건너뛴 메시지도 다시 알리지 않으려고 둔다)
export function readSeen(repo: string): Set<string> {
  return new Set(JSON.parse(savedText(handoffFile(repo, "seen.json")) ?? "[]") as string[])
}

export function writeSeen(repo: string, seen: Set<string>): void {
  saveText(handoffFile(repo, "seen.json"), JSON.stringify([...seen].slice(-1000)) + "\n")
}

// 거절했지만 읽은 것으로 적지 않은 메시지 가운데 이미 알린 것. seen.json 과 나눠 두어 옛 seen.json 을 그대로 읽는다
export function readNoticed(repo: string): Set<string> {
  return new Set(JSON.parse(savedText(handoffFile(repo, "noticed.json")) ?? "[]") as string[])
}

export function writeNoticed(repo: string, noticed: Set<string>): void {
  saveText(handoffFile(repo, "noticed.json"), JSON.stringify([...noticed].slice(-1000)) + "\n")
}

export const finished = (record: HandoffRecord): boolean => (record.role === "send" ? record.state === "done" : record.state === "replied")

// worker 시작을 막는 이 항목의 끝나지 않은 인계 번호
export function activeHandoff(repo: string, item: string, issue?: unknown): string | null {
  const found = readRecords(repo).find((r) => !finished(r) && (r.item === item || (typeof issue === "string" && issue !== "" && r.issue === issue)))
  return found?.id ?? null
}

// 이 브랜치의 독립 검증 기록을 다른 맥에 넘긴 인계. 되돌아온 기능은 verificationTargets 를 지워 여기 걸리지 않는다
export function handedOver(repo: string, branch: string): HandoffRecord | null {
  return readRecords(repo).find((r) => r.role === "send" && r.verificationTargets?.some((target) => target.branch === branch)) ?? null
}

// 넘겼던 기능을 이 맥이 다시 맡았다. 그 뒤의 검증은 이 맥이 적는다. 바꾼 것이 있으면 true 다
export function reclaimVerification(record: HandoffRecord): boolean {
  if (!record.verificationTargets && !record.verifiedBranches) return false
  delete record.verificationTargets
  delete record.verifiedBranches
  return true
}

// 같은 이슈로 보내는 중인 인계. 재시도는 이 기록의 번호와 본문을 그대로 쓴다. 준비 표시(preparing)는 이슈가 아직 없을 수 있어 항목으로도 찾는다
export function activeSend(repo: string, issue: string, item?: string): HandoffRecord | null {
  return readRecords(repo).find((r) => r.role === "send" && r.state !== "done" && ((issue !== "" && r.issue === issue) || (r.state === "preparing" && item !== undefined && r.item === item))) ?? null
}

// 검증 기록을 넣어 보낸 인계에 회신이 없어 알릴 때인가. 옛 버전의 상대는 v2 메시지를 버리므로 직접 넘긴 인계도 알린다.
// 루프가 넘긴 인계는 waitMs 뒤 자동으로 한 번 다시 보내므로 그 뒤 waitMs 를 더 기다린다. 분배를 꺼 다시 보내지 않으면 처음 보낸 때부터 두 배를 기다린다
export function noReplyDue(record: HandoffRecord, now: number, waitMs: number): boolean {
  // verificationTargets 가 없으면 이 맥이 다시 맡은 기능이다
  if (record.role !== "send" || record.messageVersion !== 2 || !record.verificationTargets || record.state === "done" || record.noticedAt) return false
  // 전송에 실패한 직접 인계는 보낸 사람이 명령의 출력으로 이미 안다
  if (!record.auto && record.state !== "sent") return false
  const last = Math.max(recordedAtOf(record), ...[record.sentAt, record.retriedAt].flatMap((at) => (at ? [Date.parse(at)] : [])))
  return now - last >= (record.auto && !record.retriedAt ? 2 * waitMs : waitMs)
}

export function removeRecord(repo: string, id: string): void {
  if (ID.test(id)) handoffFile(repo, `${id}.json`).write((path) => rmSync(path, { force: true }))
}

// 요약 검사. 한 문단 최대 500자, 코드와 파일 경로와 비공개 낱말이 없어야 한다. 문제가 없으면 null
export function summaryProblem(summary: string, words = readPrivateWords()): string | null {
  const text = summary.trim()
  if (!text) return "인계 요약이 비었다"
  if ([...text].length > SUMMARY_MAX) return `인계 요약은 ${SUMMARY_MAX}자 이하다(지금 ${[...text].length}자)`
  if (/\n\s*\n/.test(text)) return "인계 요약은 한 문단이다"
  if (/`|```/.test(text)) return "인계 요약에 코드를 넣지 않는다"
  if (/(^|[\s(])(~\/|\.{1,2}\/|\/(?:Users|home|tmp|var|private|opt|etc)\/)/.test(text)) return "인계 요약에 파일 경로를 넣지 않는다. 자료는 GitHub 이슈와 브랜치에서 본다"
  if (/^---$/m.test(text)) return "인계 요약에 --- 줄을 넣지 않는다"
  if (matchedEntry(text, words) !== null) return "인계 요약에 비공개 낱말이 있다. 회사 자료는 보내지 않는다"
  return null
}

export function formatMessage(m: HandoffMessage): { subject: string; body: string } {
  const verified = m.verifications !== undefined && m.verifications.length > 0
  const head = [
    `orch-handoff ${verified ? "v2" : "v1"}`,
    `kind: ${m.kind}`,
    `id: ${m.id}`,
    `issue: ${m.issue}`,
    `branch: ${m.branch || NO_BRANCH}`,
    `commit: ${m.commit || NO_BRANCH}`,
    `from: ${m.from}`,
    `to: ${m.to}`,
  ]
  if (m.issueSource === "task") head.push("issue_source: task")
  if (m.specs && m.specs.length > 0) head.push(`specs: ${encodeField(m.specs)}`)
  if (m.rows && m.rows.length > 0) head.push(`pr_rows: ${encodeField(m.rows)}`)
  if (verified) head.push(`verifications: ${encodeField(m.verifications!.map((record) => ({ version: VERIFICATION_VERSION, ...record })))}`)
  return { subject: `${SUBJECT[m.kind]} ${m.id}`, body: [...head, "---", m.summary].join("\n") }
}

export function parseMessage(subject: string, body: string): HandoffMessage | null {
  const m = /^\[orch 인계( 회신)?\] (ho-\S+)$/.exec(subject.trim())
  if (!m) return null
  const [head, ...rest] = body.split("\n---\n")
  const lines = head.split("\n")
  if (lines[0] !== "orch-handoff v1" && lines[0] !== "orch-handoff v2") return null
  const fields: Record<string, string> = {}
  for (const line of lines.slice(1)) {
    const kv = /^(\w+): (.*)$/.exec(line)
    if (kv) fields[kv[1]] = kv[2].trim()
  }
  const kind = m[1] ? "reply" : "request"
  if (fields.kind !== kind || fields.id !== m[2] || !ID.test(m[2])) return null
  for (const key of ["issue", "branch", "commit", "from", "to"]) if (!fields[key]) return null
  // 브랜치 없는 인계는 branch 와 commit 이 함께 `-` 다. 읽은 값은 빈 문자열로 둔다
  const branchless = fields.branch === NO_BRANCH && fields.commit === NO_BRANCH
  if (!branchless && !/^[0-9a-f]{40}$/.test(fields.commit)) return null
  let specs: string[] | undefined
  if (fields.specs !== undefined) {
    const decoded = decodeSpecs(fields.specs)
    if (!decoded) return null
    if (decoded.length > 0) specs = decoded
  }
  // v2 인데 기록이 없거나 v1 인데 기록이 있으면 기록이 빠진 채 기능을 맡을 수 있어 버린다
  if ((lines[0] === "orch-handoff v2") !== (fields.verifications !== undefined)) return null
  const verifications = fields.verifications === undefined ? undefined : decodeVerifications(fields.verifications)
  if (verifications === null) return null
  let rows: HandoffPrLink[] | undefined
  if (fields.pr_rows !== undefined) {
    const decoded = decodeRows(fields.pr_rows)
    if (!decoded) return null
    if (decoded.length > 0) rows = decoded
  }
  return {
    kind,
    id: m[2],
    issue: fields.issue,
    branch: branchless ? "" : fields.branch,
    commit: branchless ? "" : fields.commit,
    from: fields.from,
    to: fields.to,
    summary: rest.join("\n---\n"),
    ...(fields.issue_source === "task" ? { issueSource: "task" as const } : {}),
    ...(specs ? { specs } : {}),
    ...(rows ? { rows } : {}),
    ...(verifications ? { verifications } : {}),
  }
}

// ---- 주소 변경과 되돌림 실패 메시지 ----

export const ADDRESS_SUBJECT = "[orch 주소 변경]"
export type AddressMessage = { from: string; to: string; coordinator: string }
const TERMINAL = /^term_[\w-]+$/

function fieldsOf(body: string, first: string): Record<string, string> | null {
  const lines = body.split("\n")
  if (lines[0] !== first) return null
  const fields: Record<string, string> = {}
  for (const line of lines.slice(1)) {
    const kv = /^(\w+): (.*)$/.exec(line)
    if (kv) fields[kv[1]] = kv[2].trim()
  }
  return fields
}

export function formatAddress(m: AddressMessage): { subject: string; body: string } {
  return { subject: `${ADDRESS_SUBJECT} ${m.from}`, body: ["orch-address v1", `from: ${m.from}`, `to: ${m.to}`, `coordinator: ${m.coordinator}`].join("\n") }
}

export function parseAddress(subject: string, body: string): AddressMessage | null {
  if (!subject.trim().startsWith(`${ADDRESS_SUBJECT} `)) return null
  const fields = fieldsOf(body, "orch-address v1")
  if (!fields || !fields.from || !fields.to || !TERMINAL.test(fields.coordinator ?? "")) return null
  if (subject.trim() !== `${ADDRESS_SUBJECT} ${fields.from}`) return null
  return { from: fields.from, to: fields.to, coordinator: fields.coordinator }
}

export const RETURN_FAILED_SUBJECT = "[orch 되돌림 실패]"
export const RETURN_REASONS = {
  "no-word-list": "비공개 낱말 목록이 없어 push 하지 않았다",
  "private-words": "진행 중 변경이 비공개 낱말 검사에 걸려 push 하지 않았다",
  commit: "진행 중 커밋을 만들지 못했다",
  push: "진행 중 커밋을 push 하지 못했다",
  verification: "독립 검증 기록을 함께 보낼 수 없다",
} as const
// 인계와 질문 전달 명령이 다루는 저장소 문맥. peer 는 지금 다루는 상대이고, devices 는 환경과 장치로 알아보는 상대(머신 정책 match: "environment")의 id 와 장치 이름이다
export type Env = { repo: string; board: string; peers: Peer[]; peer: Peer; selfId: string; devices: Map<string, string[]> }

export type ReturnReason = keyof typeof RETURN_REASONS
export type ReturnFailedMessage = { id: string; from: string; to: string; reason: ReturnReason }

export function formatReturnFailed(m: ReturnFailedMessage): { subject: string; body: string } {
  return { subject: `${RETURN_FAILED_SUBJECT} ${m.id}`, body: ["orch-return v1", `id: ${m.id}`, `from: ${m.from}`, `to: ${m.to}`, `reason: ${m.reason}`].join("\n") }
}

export function parseReturnFailed(subject: string, body: string): ReturnFailedMessage | null {
  if (!subject.trim().startsWith(`${RETURN_FAILED_SUBJECT} `)) return null
  const fields = fieldsOf(body, "orch-return v1")
  if (!fields || !ID.test(fields.id ?? "") || subject.trim() !== `${RETURN_FAILED_SUBJECT} ${fields.id}` || !fields.from || !fields.to) return null
  if (!Object.hasOwn(RETURN_REASONS, fields.reason ?? "")) return null
  return { id: fields.id, from: fields.from, to: fields.to, reason: fields.reason as ReturnReason }
}
