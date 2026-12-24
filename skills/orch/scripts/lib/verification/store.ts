// 독립 검증 기록 파일을 읽고 쓴다(형식은 core/verifications.schema.ts, 뜻은 core/verification.ts, 원본을 여기 둔 이유는 docs/features/merge/verify-before-merge/design.md 의 DECISION15).
//
// 파일: <orch 루트>/state/verifications/<PR 의 HEAD 브랜치 이름의 SHA-256 앞 32자리>.json
//   상태 파일의 루트가 늘 주 checkout 을 가리켜 워크트리나 지시서를 지워도 남는다.
//   파일 안에도 브랜치를 적고 읽을 때 대조한다. 호스트와 저장소 이름은 키에 넣지 않는다. 읽는 쪽마다 주소 표기가 달라 기록을 놓치면 막아야 할 PR 을 머지한다.
// 읽기: 파일이 없을 때(ENOENT)만 기록이 없는 것이다. 그 밖의 실패는 오류로 내고 부르는 쪽이 그 PR 을 막는다. 깨진 파일은 고치지 않는다.
// 쓰기: 이 파일의 함수만 쓴다. 파일마다 있는 잠금을 잡고, 다시 읽고, 사건을 끝에 붙여 파일을 바꾼다.
//   이미 있는 사건은 고치지 않는다. PR 번호가 없는 사건에 번호를 채우는 것(linkVerification)만 예외다.
//   머지 큐는 머지 호출이 끝날 때까지 같은 잠금을 쥔다(queue/steps/merge.ts). 그래서 등록은 잠금을 30초까지 기다린다.

import { createHash, randomUUID } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { hasUnlinked, hasVerification, lastMerge, linkEvents, receiveEvents, sameEvents } from "../../core/verification.ts"
import type { BranchPull, BranchRecord } from "../../core/verification.ts"
import { parseVerification, renderVerification, type VerificationEvent } from "../../core/verifications.schema.ts"
import { handedOver } from "../distribution/handoff-records.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { jsonOf, saveText } from "../fs.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { branchPulls } from "./pulls.ts"

const LOCK_WAIT_MS = 30_000
// 머지 큐의 머지 확인과 같은 간격과 횟수다. 머지 직후 GitHub 는 잠시 OPEN 으로 답할 수 있다
const MERGE_CHECKS = 3
const MERGE_CHECK_MS = 5_000

export function verificationDir(repo: string): StateFile {
  return stateFile(repo, "verifications")
}

export function verificationFile(repo: string, branch: string): StateFile {
  return stateFile(repo, "verifications", `${createHash("sha256").update(branch).digest("hex").slice(0, 32)}.json`)
}

// events 가 null 이면 기록이 없다
export type VerificationRead = { ok: true; events: VerificationEvent[] | null } | { ok: false; error: string }

export function readVerification(repo: string, branch: string): VerificationRead {
  const file = verificationFile(repo, branch)
  const raw = file.read((path): string | VerificationRead => {
    try {
      return readFileSync(path, "utf8")
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      return code === "ENOENT" ? { ok: true, events: null } : { ok: false, error: `독립 검증 기록을 읽지 못했다(${code ?? "알 수 없음"}): ${path}` }
    }
  })
  if (typeof raw !== "string") return raw
  const parsed = parseVerification(raw, branch)
  return parsed.ok ? parsed : { ok: false, error: `독립 검증 기록이 깨졌다(${parsed.error}): ${file}` }
}

export type LockedRecord = {
  // 잠금을 잡은 뒤 읽은 사건. null 이면 기록이 없다
  events: VerificationEvent[] | null
  // 다른 맥에 넘긴 브랜치면 merge 말고는 던진다. 보낸 뒤 이 맥에만 남은 등록이나 결과는 받은 맥의 머지를 막지 못한다
  append: (...added: VerificationEvent[]) => void
}

// 기록 전체를 바꿔 쓰는 함수까지 주는 잠금. 이 파일 안에서만 쓴다
type OpenRecord = LockedRecord & { save: (next: readonly VerificationEvent[]) => void }

function withRecord<T>(repo: string, branch: string, work: (record: OpenRecord) => T, waitMs = LOCK_WAIT_MS): T {
  const file = verificationFile(repo, branch)
  return withOwnerLock(
    file.beside(".lock"),
    () => {
      const read = readVerification(repo, branch)
      if (!read.ok) throw new Error(read.error)
      const record: OpenRecord = {
        events: read.events,
        save(next) {
          saveText(file, renderVerification(branch, next))
          record.events = [...next]
        },
        append(...added) {
          const moved = hasVerification(added) ? handedOver(repo, branch) : null
          if (moved) throw new Error(`${branch} 는 인계 ${moved.id} 로 ${moved.peer.environment} 에 넘겼다. 독립 검증은 그쪽에서 기록한다`)
          record.save([...(record.events ?? []), ...added])
        },
      }
      return work(record)
    },
    { waitMs },
  )
}

// 한 브랜치의 기록을 잠그고 work 를 부른다. 잠그지 못하거나 읽지 못하면 던진다. work 는 동기 함수여야 한다
export function withVerificationLock<T>(repo: string, branch: string, work: (record: LockedRecord) => T, waitMs = LOCK_WAIT_MS): T {
  return withRecord(repo, branch, work, waitMs)
}

// 기록을 읽고, PR 번호가 없는 사건이 있으면 그 브랜치에서 처음 연 PR 에 연결해 저장한 뒤 돌려준다. 그런 사건이 없으면 읽기만 한다.
// 연결할 PR 이 없으면 그대로 두고, PR 을 조회하지 못하면 실패다. PR 목록은 잠금 밖에서 읽는다. 머지 호출을 쥔 큐가 GitHub 응답을 기다리게 하지 않는다
export function linkVerification(repo: string, branch: string): VerificationRead {
  const read = readVerification(repo, branch)
  if (!read.ok || !read.events || !hasUnlinked(read.events)) return read
  const ids = new Set(read.events.filter((event) => event.pr === null).map((event) => event.id))
  let pulls: BranchPull[] = []
  // 같은 검증의 다른 사건이 이미 연결돼 있으면 조회하지 않아도 정해진다
  if (hasUnlinked(linkEvents(read.events, pulls, ids))) {
    const got = branchPulls(repo, branch)
    if (!got.ok) return got
    pulls = got.pulls
  }
  if (sameEvents(linkEvents(read.events, pulls, ids), read.events)) return read
  try {
    return withRecord(repo, branch, (record) => {
      const linked = linkEvents(record.events ?? [], pulls, ids)
      if (!sameEvents(linked, record.events)) record.save(linked)
      return { ok: true, events: record.events }
    })
  } catch (error) {
    return { ok: false, error: `독립 검증 기록을 PR 에 연결하지 못했다: ${(error as Error).message}` }
  }
}

// 다른 맥이 넘긴 사건을 합쳐 저장한다. 저장하지 못하면 던진다. 이미 받은 사건뿐이면 쓰지 않는다
export function receiveVerification(repo: string, branch: string, incoming: readonly VerificationEvent[]): void {
  withRecord(repo, branch, (record) => {
    const next = receiveEvents(record.events ?? [], incoming, { at: new Date().toISOString(), newId: randomUUID })
    if (!sameEvents(next, record.events)) record.save(next)
  })
}

const records = (repo: string): BranchRecord[] => verificationRecords(repo).records

// 저장된 기록 전부. errors 는 읽지 못한 파일마다 한 줄이다
export function verificationRecords(repo: string): { records: BranchRecord[]; errors: string[] } {
  const names = verificationDir(repo).read((dir): string[] | { error: string | null } => {
    try {
      return readdirSync(dir)
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      return { error: code === "ENOENT" ? null : `독립 검증 기록 폴더를 읽지 못했다(${code ?? "알 수 없음"}): ${dir}` }
    }
  })
  if (!Array.isArray(names)) return { records: [], errors: names.error === null ? [] : [names.error] }
  const found: BranchRecord[] = []
  const errors: string[] = []
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    const file = stateFile(repo, "verifications", name)
    const branch = (jsonOf(file) as { branch?: unknown } | null)?.branch
    if (typeof branch !== "string") {
      errors.push(`독립 검증 기록이 깨졌다: ${file}`)
      continue
    }
    const read = readVerification(repo, branch)
    if (!read.ok) errors.push(read.error)
    else if (read.events) found.push({ branch, events: read.events })
  }
  return { records: found, errors }
}

// PR 번호가 든 기록의 브랜치. 없으면 null 이고 부르는 쪽이 PR 을 조회한다
export const branchOfPull = (repo: string, pr: number): string | null => records(repo).find(({ events }) => events.some((event) => event.pr === pr))?.branch ?? null

// PR 이 열리기 전에 맡긴 검증이 있는 브랜치
export const unlinkedBranches = (repo: string): string[] => records(repo).flatMap(({ branch, events }) => (events.some((event) => event.pr === null && event.type !== "merge") ? [branch] : []))

export type Registration = {
  // 등록하려는 PR. 브랜치만 알면 null 이다
  pr: number | null
  // 잠금 안에서 읽은 사건으로 붙일 사건을 정한다. pr 은 등록할 PR 이고, 브랜치만 적었는데 열린 PR 을 찾지 못했으면 null 이다
  add: (events: readonly VerificationEvent[], pr: number | null) => VerificationEvent[]
  // PR 의 상태를 캐시 없이 읽는다. 읽지 못하면 null 이다
  prState: (pr: number) => string | null
  pause?: (ms: number) => void
}

// 등록하려는 PR 이 이미 머지됐다. 막을 머지가 없으므로 자동 등록은 실패로 보지 않는다
export class AlreadyMerged extends Error {
  constructor(pr: number | null) {
    super(`이미 머지됨: PR ${pr}`)
  }
}

// 그 브랜치의 열린 PR. 여럿이면 연결 규칙처럼 번호가 가장 작은 PR 이다
function openPull(repo: string, branch: string): number | null {
  const got = branchPulls(repo, branch)
  if (!got.ok) throw new Error(got.error)
  const open = got.pulls.filter((pull) => pull.open && !pull.fork).map((pull) => pull.number)
  return open.length > 0 ? Math.min(...open) : null
}

const sleepSync = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

// 검증을 등록한다. 머지 호출이 끝나기를 기다린 등록이 이미 머지된 PR 에 성공으로 끝나지 않게, 잠금 안에서 큐가 남긴 merge 사건을 먼저 본다.
// 브랜치만 적었어도 파일에 PR 번호가 든 사건이 있으면 그 브랜치의 열린 PR 에 등록한다. 그 PR 의 통과나 취소를 새 대기로 바꾸지 않으려면 add 가 그 PR 의 사건을 봐야 한다.
// 열린 PR 이 없으면 기다리는 동안 생긴 merge 사건만 본다. 전에 머지된 PR 의 사건이면 같은 브랜치의 다음 PR 을 위한 등록이다
export function registerVerification(repo: string, branch: string, registration: Registration): void {
  const { add, prState, pause = sleepSync } = registration
  const before = linkVerification(repo, branch)
  if (!before.ok) throw new Error(before.error)
  const pr = registration.pr ?? (before.events?.some((event) => event.pr !== null) ? openPull(repo, branch) : null)
  const known = new Set((before.events ?? []).map((event) => event.id))
  withVerificationLock(repo, branch, (record) => {
    const events = record.events ?? []
    const recent = events.findLast((event) => event.type === "merge" && !known.has(event.id))
    const merge = pr !== null ? lastMerge(events, pr) : recent?.type === "merge" ? recent : null
    if (merge?.step === "done") throw new AlreadyMerged(merge.pr)
    for (let i = 0; merge?.pr && i < MERGE_CHECKS; i++) {
      if (i > 0) pause(MERGE_CHECK_MS)
      const state = prState(merge.pr)
      if (state === "MERGED") throw new AlreadyMerged(merge.pr)
      if (state !== "OPEN") throw new Error(`머지를 시도한 PR ${merge.pr} 이 열려 있는지 확인하지 못했다(${state ?? "조회 실패"})`)
    }
    const added = add(events, pr)
    if (added.length > 0) record.append(...added)
  })
}
