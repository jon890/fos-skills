// 독립 검증 기록 파일을 읽고 쓴다(형식은 docs/data-schema.md, 뜻은 core/verification.ts, 원본을 여기 둔 이유는 ADR-051).
//
// 파일: <orch 루트>/state/verifications/<PR 의 HEAD 브랜치 이름의 SHA-256 앞 32자리>.json
//   pathOf("state", repo) 가 늘 주 checkout 을 가리켜 워크트리나 지시서를 지워도 남는다.
//   파일 안에도 브랜치를 적고 읽을 때 대조한다. 호스트와 저장소 이름은 키에 넣지 않는다. 읽는 쪽마다 주소 표기가 달라 기록을 놓치면 막아야 할 PR 을 머지한다.
// 읽기: 파일이 없을 때(ENOENT)만 기록이 없는 것이다. 그 밖의 실패는 오류로 내고 부르는 쪽이 그 PR 을 막는다. 깨진 파일은 고치지 않는다.
// 쓰기: 이 파일의 함수만 쓴다. 파일마다 있는 잠금을 잡고, 다시 읽고, 사건을 끝에 붙여 파일을 바꾼다.
//   머지 큐는 머지 호출이 끝날 때까지 같은 잠금을 쥔다(queue/steps/merge.ts). 그래서 등록은 잠금을 30초까지 기다린다.

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { lastMerge, parseVerification, renderVerification } from "../../core/verification.ts"
import type { VerificationEvent } from "../../core/verification.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { makeParent, pathOf } from "../paths.ts"

const LOCK_WAIT_MS = 30_000
// 머지 큐의 머지 확인과 같은 간격과 횟수다. 머지 직후 GitHub 는 잠시 OPEN 으로 답할 수 있다
const MERGE_CHECKS = 3
const MERGE_CHECK_MS = 5_000

export function verificationDir(repo: string): string {
  return join(pathOf("state", repo), "verifications")
}

export function verificationFile(repo: string, branch: string): string {
  return join(verificationDir(repo), `${createHash("sha256").update(branch).digest("hex").slice(0, 32)}.json`)
}

// events 가 null 이면 기록이 없다
export type VerificationRead = { ok: true; events: VerificationEvent[] | null } | { ok: false; error: string }

export function readVerification(repo: string, branch: string): VerificationRead {
  const file = verificationFile(repo, branch)
  let raw: string
  try {
    raw = readFileSync(file, "utf8")
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === "ENOENT" ? { ok: true, events: null } : { ok: false, error: `독립 검증 기록을 읽지 못했다(${code ?? "알 수 없음"}): ${file}` }
  }
  const parsed = parseVerification(raw, branch)
  return parsed.ok ? parsed : { ok: false, error: `독립 검증 기록이 깨졌다(${parsed.error}): ${file}` }
}

export type LockedRecord = {
  // 잠금을 잡은 뒤 읽은 사건. null 이면 기록이 없다
  events: VerificationEvent[] | null
  append: (...added: VerificationEvent[]) => void
}

// 한 브랜치의 기록을 잠그고 work 를 부른다. 잠그지 못하거나 읽지 못하면 던진다. work 는 동기 함수여야 한다
export function withVerificationLock<T>(repo: string, branch: string, work: (record: LockedRecord) => T, waitMs = LOCK_WAIT_MS): T {
  const file = verificationFile(repo, branch)
  makeParent(file, repo)
  return withOwnerLock(
    `${file}.lock`,
    () => {
      const read = readVerification(repo, branch)
      if (!read.ok) throw new Error(read.error)
      const record: LockedRecord = {
        events: read.events,
        append(...added) {
          const next = [...(record.events ?? []), ...added]
          writeFileAtomic(file, renderVerification(branch, next))
          record.events = next
        },
      }
      return work(record)
    },
    { waitMs },
  )
}

export type Registration = {
  // 등록하려는 PR. 브랜치만 알면 null 이다
  pr: number | null
  // 잠금 안에서 읽은 사건으로 붙일 사건을 정한다
  add: (events: readonly VerificationEvent[]) => VerificationEvent[]
  // PR 의 상태를 캐시 없이 읽는다. 읽지 못하면 null 이다
  prState: (pr: number) => string | null
  pause?: (ms: number) => void
}

const sleepSync = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

// 검증을 등록한다. 머지 호출이 끝나기를 기다린 등록이 이미 머지된 PR 에 성공으로 끝나지 않게, 잠금 안에서 큐가 남긴 merge 사건을 먼저 본다.
// 브랜치만 적은 등록은 기다리는 동안 생긴 merge 사건만 본다. 전에 머지된 PR 의 사건이면 같은 브랜치의 다음 PR 을 위한 등록이다
export function registerVerification(repo: string, branch: string, registration: Registration): void {
  const { pr, add, prState, pause = sleepSync } = registration
  const before = pr === null ? readVerification(repo, branch) : null
  if (before && !before.ok) throw new Error(before.error)
  const known = new Set((before?.events ?? []).map((event) => event.id))
  withVerificationLock(repo, branch, (record) => {
    const events = record.events ?? []
    const recent = events.findLast((event) => event.type === "merge" && !known.has(event.id))
    const merge = pr !== null ? lastMerge(events, pr) : recent?.type === "merge" ? recent : null
    if (merge?.step === "done") throw new Error(`이미 머지됨: PR ${merge.pr}`)
    for (let i = 0; merge?.pr && i < MERGE_CHECKS; i++) {
      if (i > 0) pause(MERGE_CHECK_MS)
      const state = prState(merge.pr)
      if (state !== "OPEN") throw new Error(state === "MERGED" ? `이미 머지됨: PR ${merge.pr}` : `머지를 시도한 PR ${merge.pr} 이 열려 있는지 확인하지 못했다(${state ?? "조회 실패"})`)
    }
    const added = add(events)
    if (added.length > 0) record.append(...added)
  })
}
