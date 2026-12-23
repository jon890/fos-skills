// 질문 전달 기록의 읽기와 쓰기. 설계: docs/features/orch/instance-distribution/design.md 의 "질문 기록".
// 흐름은 lib/distribution/relay.ts, 메시지 꼴과 판정은 core/relay.ts 가 소유한다.
//
// 기록: <orch 루트>/state/relay/<질문 번호>.json. 원격 인스턴스(role ask)와 맥(role relay)이 같은 꼴을 쓴다.
//   잠금은 인계 기록과 같은 저장소 인계 잠금(lib/distribution/handoff-records.ts 의 lockFile)이다. 바꾸는 쪽은 잠금 안에서 다시 읽고 고친다.
//   state 는 open 에서 answered(맥의 답) 나 closed(원격 세션, worker, 가져오기의 닫힘) 로 바뀐다. 원격 쪽은 한 번만 바뀐다.
//   맥 쪽은 답한 뒤에도 늦은 답(RELAY-LATE), 닫힘 알림, 되돌아온 인계로 closed 가 되고, 원격이 더 높은 버전을 보내면 open 으로 다시 열린다.
//   기록은 그 기능이 끝날 때까지 지우지 않는다. 정리(cleanup/steps/state.ts)는 relayCleanupCandidates 가 고른 기록만 옮긴다.
// 칸
//   id, role, handoff, issue, item(원격만), peer(상대 id), kind, rev, body, hash, title(맥만. 이슈 제목)
//   worker             { dispatch, message } 질문한 worker. 코디네이터가 스스로 묻는 질문은 없다
//   state, answer, answerHash, answeredBy(mac|session|worker|pull)
//   followup, followupHash  원격이 받은 되물음
//   sentAt, retriedAt, ackedAt, unreachableAt     원격 쪽 질문 송신의 시각
//   answerSentAt, answerRetriedAt, answerAckedAt, answerNoticedAt, answerType   맥 쪽 답 송신의 시각
//   closedSentAt, closedRetriedAt, closedAckedAt, closedNoticedAt, closedBy     원격 쪽 닫힘 알림의 시각
//   resendDue          주소 변경으로 다시 보낼 차례(true). 다음 relayTick 이 보내고 지운다
//   card, run          맥 쪽 승인 카드 id 와 카드를 올린 주 Run
//   stepMark           원격 쪽이 바꾼 보드 단계의 번호와 바꾸기 전 표시. 그 항목의 첫 열린 질문만 적는다
//   deliveredAt        원격 쪽에서 답을 worker 에게 전한 시각. noticedRun 은 전하지 않은 답이나 열린 질문을 마지막으로 알린 주 Run 이다
//   blocked            맥 쪽 답이 비공개 낱말 검사에 걸린 횟수. 두 번째부터 원격 세션에서 답하라고 안내한다

import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isRelayId, type AnswerType, type ClosedBy, type RelayKind } from "../../core/relay.ts"
import { pathOf } from "../paths.ts"

export type RelayState = "open" | "answered" | "closed"
export type StepMark = { number: number; mark: "auto" | "ask" | "wait" | null; condition: string | null }
export type RelayRecord = {
  version: 1
  id: string
  role: "ask" | "relay"
  handoff: string
  issue: string
  item?: string
  peer: string
  kind: RelayKind
  rev: number
  body: string
  hash: string
  title?: string
  worker?: { dispatch: string; message: string }
  state: RelayState
  answer?: string
  answerHash?: string
  answeredBy?: "mac" | ClosedBy
  answerType?: AnswerType
  followup?: string
  followupHash?: string
  sentAt?: string
  retriedAt?: string
  ackedAt?: string
  unreachableAt?: string
  answerSentAt?: string
  answerRetriedAt?: string
  answerAckedAt?: string
  answerNoticedAt?: string
  closedSentAt?: string
  closedRetriedAt?: string
  closedAckedAt?: string
  closedNoticedAt?: string
  closedBy?: ClosedBy
  resendDue?: boolean
  card?: string
  run?: string
  stepMark?: StepMark
  deliveredAt?: string
  noticedRun?: string
  blocked?: number
  updatedAt: string
}

export function relayDir(repo: string): string {
  return join(pathOf("state", repo), "relay")
}

export function readRelays(repo: string): RelayRecord[] {
  const dir = relayDir(repo)
  if (!existsSync(dir)) return []
  const out: RelayRecord[] = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json") || !isRelayId(name.slice(0, -5))) continue
    try {
      out.push(JSON.parse(readFileSync(join(dir, name), "utf8")) as RelayRecord)
    } catch {
      // 반쯤 쓴 파일은 없다(rename). 깨진 파일은 건너뛰고 다음 정리에 맡긴다
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }))
}

export function readRelay(repo: string, id: string): RelayRecord | null {
  if (!isRelayId(id)) return null
  const file = join(relayDir(repo), `${id}.json`)
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as RelayRecord) : null
}

export function writeRelay(repo: string, record: RelayRecord): void {
  const dir = relayDir(repo)
  mkdirSync(dir, { recursive: true })
  record.updatedAt = new Date().toISOString()
  const target = join(dir, `${record.id}.json`)
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(record, null, 1) + "\n", { flag: "wx" })
    renameSync(temporary, target)
  } finally {
    rmSync(temporary, { force: true })
  }
}

// 루프가 마지막으로 열린 질문을 알린 주 Run. 주 Run 이 바뀌면 카드의 run 을 옮기고 다시 알린다
export function readNoticeRun(repo: string): string | null {
  try {
    const data = JSON.parse(readFileSync(join(relayDir(repo), "notice.json"), "utf8")) as { run?: unknown }
    return typeof data.run === "string" ? data.run : null
  } catch {
    return null
  }
}

export function writeNoticeRun(repo: string, run: string): void {
  mkdirSync(relayDir(repo), { recursive: true })
  writeFileSync(join(relayDir(repo), "notice.json"), JSON.stringify({ run }) + "\n")
}

// 정기 정리가 옮길 기록. 원격 쪽은 그 보드 항목이 끝났거나(없거나 done) 가져오기로 넘어갔고, 맥 쪽은 넘김 장부의 그 인계 줄이 끝났으며,
// 기록을 마지막으로 바꾼 지 cutoff 가 지난 것이다. 열린 질문은 옮기지 않는다
export function relayCleanupCandidates(
  repo: string,
  cutoff: number,
  facts: { itemDone: (item: string) => boolean; pulled: (handoff: string) => boolean; handoffEnded: (handoff: string) => boolean },
): string[] {
  const out: string[] = []
  for (const record of readRelays(repo)) {
    if (record.state === "open" || Date.parse(record.updatedAt) > cutoff) continue
    const over = record.role === "ask" ? (record.item !== undefined && facts.itemDone(record.item)) || facts.pulled(record.handoff) : facts.handoffEnded(record.handoff)
    if (over) out.push(join(relayDir(repo), `${record.id}.json`))
  }
  return out
}
