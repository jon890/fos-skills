// 띄우기, 준비됨, 이어하기, 루프가 함께 쓰는 독립 검증의 등록과 담당자 교체(설계 docs/features/merge/verify-before-merge/design.md 의 "등록이 새 검증이 되는 조건", "담당자가 바뀌는 경로").
// 어떤 사건을 붙일지는 core/verification.ts 가 정하고, 잠금과 PR 연결은 store.ts 가 맡는다. 여기 함수는 실패하면 던진다.
// 등록 실패를 알리고 멈출지, 경고만 낼지는 부르는 쪽이 정한다.

import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { basename } from "node:path"
import {
  assignEvents,
  canChooseAhead,
  lastChoice,
  lastMerge,
  launchedEvents,
  lastPull,
  registerEvents,
  requestsOf,
  sameAssignee,
  verificationState,
  verifySpecRegistered,
} from "../../core/verification.ts"
import type { RegisterSource } from "../../core/verification.ts"
import type { Assignee, VerificationActor, VerificationEvent } from "../../core/verifications.schema.ts"
import { github } from "../github/port.ts"
import type { Launch } from "../launch/launched-workers.schema.ts"
import { reviewPrOfSpec, verifyTargetOfSpec } from "../review/review.ts"
import { verificationNeedOf, workerRoleOf } from "../spec/spec.ts"
import { usedForImplementation } from "./caller.ts"
import { requirePushed } from "./remote-target.ts"
import { AlreadyMerged, readVerification, registerVerification, verificationRecords, withVerificationLock } from "./store.ts"
import { fileKey, keyPath } from "../folder-paths.ts"

export type WorkerRef = { dispatch: string; terminal: string | null }
const stamp = () => ({ at: new Date().toISOString(), newId: randomUUID })
const worker = ({ dispatch, terminal }: WorkerRef): Assignee => ({ kind: "worker", dispatch, terminal })

// PR 의 상태를 캐시 없이 읽는다. 읽지 못하면 null 이다
export function pullState(repo: string, pr: number): string | null {
  const got = github().pulls.viewJson(pr, "state", { cwd: repo, cache: false })
  return got.ok && typeof got.value.state === "string" ? got.value.state : null
}

export type VerifyTarget = { branch: string; pr: number | null }

// 검증 지시서가 검증하는 PR 이나 브랜치. 검증 지시서인지는 부르는 쪽이 먼저 본다. PR 을 읽지 못하면 던진다.
// 대상을 적지 않은 옛 지시서와, 닫혔거나 머지된 PR 의 지시서는 null 이다. 막을 머지가 없어 등록하지 않는다
export function verifyTarget(repo: string, text: string): VerifyTarget | null {
  const pr = reviewPrOfSpec(text)
  if (pr === null) {
    const target = verifyTargetOfSpec(text)
    return target && { branch: target.branch, pr: null }
  }
  const got = github().pulls.viewJson(pr, "headRefName,state", { cwd: repo, cache: false })
  const { headRefName, state } = got.ok ? got.value : {}
  if (typeof headRefName !== "string" || !headRefName || typeof state !== "string") throw new Error(`독립 검증을 등록할 PR ${pr} 의 브랜치와 상태를 읽지 못했다`)
  return state === "OPEN" ? { branch: headRefName, pr } : null
}

export type Register = { source: RegisterSource; key: string; reason: string; by?: VerificationActor; assignee?: WorkerRef; pause?: (ms: number) => void }

// 이미 등록한 요청인가. 확실히 등록된 것만 true 다. 아니면 잠금 안에서 registerEvents 가 다시 본다
function registered(events: readonly VerificationEvent[], target: VerifyTarget, { source, key, assignee }: Register): boolean {
  if (source === "verify-spec") return verifySpecRegistered(events, key, assignee?.dispatch ?? key)
  return source === "spec" && target.pr !== null && requestsOf(events, source, key).some((event) => event.pr === target.pr)
}

// 검증을 등록한다. 이미 등록한 요청이면 GitHub 를 부르지 않고 끝낸다. 머지된 PR 이면 막을 머지가 없어 아무것도 적지 않는다
export function registerFrom(repo: string, target: VerifyTarget, input: Register): void {
  const { source, reason, by, assignee, pause } = input
  // 지시서 출처의 키는 경로다. 폴더를 옮긴 뒤 같은 지시서를 다시 등록하지 않게 키 꼴로 적고 비교한다
  const key = source === "spec" ? keyPath(input.key) : input.key
  const read = readVerification(repo, target.branch)
  if (read.ok && registered(read.events ?? [], target, { ...input, key })) return
  try {
    registerVerification(repo, target.branch, {
      pr: target.pr,
      prState: (pr) => pullState(repo, pr),
      add: (events, pr) => registerEvents(events, pr, { source, key, reason, by, assignee: assignee ? worker(assignee) : null, ...stamp() }),
      ...(pause ? { pause } : {}),
    })
  } catch (error) {
    if (!(error instanceof AlreadyMerged)) throw error
  }
}

// 준비됨 보고의 선택. 선택과 필요한 요청을 파일 교체 한 번으로 적고, 적은 뒤의 사건을 돌려준다. 저장하지 못하면 던진다.
// 같은 dispatch 가 같은 선택을 다시 하면 아무것도 늘지 않는다. not-needed 는 있는 검증을 바꾸지 않는다. 이미 머지된 PR 이면 빈 목록이다
export function registerChoice(repo: string, target: { branch: string; pr: number }, choice: "needed" | "not-needed", dispatch: string): VerificationEvent[] {
  let saved: VerificationEvent[] = []
  try {
    registerVerification(repo, target.branch, {
      pr: target.pr,
      prState: (pr) => pullState(repo, pr),
      add(events, pr) {
        const by = { kind: "worker" as const, dispatch }
        const last = lastChoice(events, pr)
        const same = last !== null && last.choice === choice && last.dispatch === dispatch
        const { at, newId } = stamp()
        const added: VerificationEvent[] = same ? [] : [{ id: newId(), at, pr, type: "choice", choice, dispatch, by }]
        if (choice === "needed") added.push(...registerEvents(events, pr, { source: "ready", key: dispatch, reason: "준비됨 보고에서 독립 검증이 필요하다고 골랐다", by, assignee: null, at, newId }))
        saved = [...events, ...added]
        return added
      },
    })
  } catch (error) {
    if (!(error instanceof AlreadyMerged)) throw error
  }
  return saved
}

// 클라우드 작업의 지시서가 미리 적은 선택. 적을 수 없는 기록이거나(canChooseAhead) 머지된 PR 이면 적지 않고 false 다. 저장하지 못하면 던진다.
// "필요" 의 검증은 지시서를 띄울 때 registerSpec 이 등록했으므로 여기서는 선택만 적는다
export function registerSpecChoice(repo: string, target: { branch: string; pr: number }, work: { id: string; spec: string; choice: "needed" | "not-needed"; reason: string }): boolean {
  let added = false
  try {
    registerVerification(repo, target.branch, {
      pr: target.pr,
      prState: (pr) => pullState(repo, pr),
      add(events) {
        if (!canChooseAhead(events, target.pr, work.choice)) return []
        added = true
        const { at, newId } = stamp()
        return [{ id: newId(), at, pr: target.pr, type: "choice", choice: work.choice, dispatch: work.id, spec: { path: work.spec, reason: work.reason } }]
      },
    })
  } catch (error) {
    if (!(error instanceof AlreadyMerged)) throw error
  }
  return added
}

export type SpecRegistration = {
  branch: string
  pr: number | null
  // 검증 지시서였는가. 거짓이면 merge.verification 칸이 있는 구현 지시서다
  verify: boolean
}

// 지시서 하나를 등록한다. 검증 지시서면 대상 PR 이나 브랜치에 등록 번호(key)로, merge.verification 칸이 있으면 그 브랜치에 지시서 경로로 적는다.
// 둘 다 아니면 null 이고 아무것도 읽지 않는다. 막을 머지가 없는 검증 지시서도 null 이다. place 는 검증 worker 를 띄울 자리다. 구현에 쓰인 자리면 던진다.
// PR 전 검증의 대상 브랜치나 커밋이 원격에 없으면 적지 않고 던진다
export function registerSpec(repo: string, spec: string, text: string, key: string, place?: { terminal: string | null; worktree: string }): SpecRegistration | null {
  if (workerRoleOf(text) !== "verify") {
    const need = verificationNeedOf(text)
    if (!need) return null
    registerFrom(repo, need, { source: "spec", key: fileKey(spec), reason: need.reason })
    return { branch: need.branch, pr: need.pr, verify: false }
  }
  // 이미 등록한 번호면 GitHub 를 부르지 않는다. 대기열에서 기다리는 동안 PR 이 닫혔거나 GitHub 가 잠시 끊겨도 띄운다
  const known = verificationRecords(repo).records.find(({ events }) => verifySpecRegistered(events, key, key))
  if (known) return { branch: known.branch, pr: lastPull(known.events), verify: true }
  // PR 을 열기 전 검증은 대상이 원격에 있어야 worker 가 뜬다. PR 검증은 PR head 를 받으므로 보지 않는다
  const local = verifyTargetOfSpec(text)
  if (local) requirePushed(repo, local)
  const target = verifyTarget(repo, text)
  if (!target) return null
  if (place && usedForImplementation(repo, target.branch, place)) throw new Error(`이 터미널이나 워크트리는 ${target.branch} 의 구현에 쓰여 검증을 맡기지 못한다. 새 워크트리에 띄운다`)
  registerFrom(repo, target, { source: "verify-spec", key, reason: `검증 지시서를 띄웠다: ${/^#\s+(.+)$/m.exec(text)?.[1]?.trim() || basename(spec)}` })
  return { ...target, verify: true }
}

type Stamp = ReturnType<typeof stamp>

// 기록에 든 PR 마다 붙일 사건을 정해 적는다. 잠금 안에서 다시 읽은 사건으로 정한다
function appendEach(repo: string, branch: string, add: (events: readonly VerificationEvent[], pr: number | null, stamp: Stamp) => VerificationEvent[]): void {
  withVerificationLock(repo, branch, (record) => {
    for (const pr of new Set((record.events ?? []).map((event) => event.pr))) {
      const added = add(record.events ?? [], pr, stamp())
      if (added.length > 0) record.append(...added)
    }
  })
}

// 띄운 검증 worker 를 담당자로 적는다. 등록한 뒤 PR 이 연결됐을 수 있어 PR 이 아니라 등록 번호로 찾는다. 기다리는 동안 그 검증이 끝난 경우는 launchedEvents 가 정한다
export function assignRegistered(repo: string, branch: string, key: string, assignee: WorkerRef, ended = false): void {
  appendEach(repo, branch, (events, pr, at) => launchedEvents(events, pr, key, { assignee: worker(assignee), ended, ...at }))
}

// 검증을 맡은 dispatch 가 새 dispatch 로 바뀌었다. 옛 dispatch 가 담당인 검증을 모두 찾아 담당자를 바꾸고, 바꾼 것이 있으면 true 다. 맡은 검증이 없으면 아무것도 쓰지 않는다.
// 중단된 검증은 새로 연다. reopen 이 거짓이면(후속 지시) 진행 중인 것만 바꾼다. 이미 머지한 PR 의 검증은 새로 열지 않는다.
// 읽지 못한 기록이 있어도 나머지는 바꾸고, 끝에서 던진다
export function moveAssignee(repo: string, from: string, to: WorkerRef, { reopen = true } = {}): boolean {
  const old = worker({ dispatch: from, terminal: null })
  const held = (events: readonly VerificationEvent[], pr: number | null): boolean => {
    const { status, assignee } = verificationState(events, pr)
    return sameAssignee(old, assignee) && (status === "running" || (reopen && status === "stopped")) && (pr === null || lastMerge(events, pr)?.step !== "done")
  }
  const { records, errors } = verificationRecords(repo)
  const failures = [...errors]
  let moved = false
  for (const { branch, events } of records) {
    if (!events.some((event) => held(events, event.pr))) continue
    try {
      appendEach(repo, branch, (now, pr, at) => (held(now, pr) ? assignEvents(now, pr, { assignee: worker(to), ...at }) : []))
      moved = true
    } catch (error) {
      failures.push((error as Error).message)
    }
  }
  if (failures.length > 0) throw new Error(failures.join(" / "))
  return moved
}

// 이어 띄운 worker 의 기록에 남길 등록 번호. 번호 없이 띄운 옛 검증 worker 는 앞 dispatch 가 번호를 대신한다.
// 이 값이 없으면 루프가 새 dispatch 를 등록하지 않은 검증으로 보고, 이미 통과한 PR 에 새 검증을 연다
export function carriedNumber(launch: Launch | null): { verification?: string } {
  if (!launch) return {}
  if (launch.verification) return { verification: launch.verification }
  try {
    return launch.spec && workerRoleOf(readFileSync(launch.spec, "utf8")) === "verify" ? { verification: launch.dispatch } : {}
  } catch {
    return {}
  }
}
