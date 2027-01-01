import { jsonEqual } from "../../core/json.ts"
import { hold, label, quiet, type Action, type ServiceState, type TempHold, type TempOwner } from "../../core/temp-lifecycle.ts"
import { assessTemp, visitRegistry, type RetentionManager, type TempManager } from "./temp-lifecycle.ts"
import type { Binding, Registry, TempIssue } from "./temp-lifecycle.schema.ts"
import { closedAndAbsent, recoverTemp } from "./temp-recovery.ts"

// 시스템 서비스가 계정별로 호출을 직렬화한다. locked는 재시작해도 유지하는
// 계정 배정 잠금이다. 관리자만 쓰는 저장소의 발급 목록과 등록부를 별도로 확인한다.
export type Supervisor = Pick<TempManager, "repo" | "parent" | "instance"> & {
  account: string
  lease: string
  locked: () => boolean
  register: (id: string, owner: TempOwner) => boolean
  assigned: () => { id: string; owner: TempOwner }[]
  service: () => ServiceState | null
  error: (text: string) => void
}

export type ExecutionManager = Supervisor &
  RetentionManager & {
    notify: (text: string) => boolean
    cleaner: () => number | null
    pinned: (id: string, owner: TempOwner, generation: number, hash: string) => boolean
    // 관리자가 정리 프로세스 종료 후에만 호출한다. 잠금 번호가 같을 때만 해제한다.
    cleanerEnded: () => boolean
    unlock: (lease: string) => boolean
  }

function bound(m: Supervisor, registry: Registry, issuing?: TempOwner): TempIssue[] {
  if (!label(m.lease) || !label(m.account) || m.locked() !== true) throw new Error("배정 잠금 미확인")
  const expected = m.assigned()
  const bindings = new Map(registry.bindings.map((b) => [b.id, b]))
  const rows = registry.issues.filter((i) => {
    const b = bindings.get(i.id)
    if (b?.lease === m.lease) {
      if (b.account !== m.account || i.parent !== m.parent || i.owner.instance !== m.instance) throw new Error("배정과 발급 위치 불일치")
      return true
    }
    if (i.status !== "closed" && (b?.account === m.account || i.parent === m.parent)) throw new Error("다른 배정이 남아 있다")
    return false
  })
  if (
    (!rows.length && !issuing) ||
    (issuing && rows.some((i) => i.owner.task !== issuing.task)) ||
    rows.length !== expected.length ||
    !rows.every((i) => i.owner.task === rows[0].owner.task && expected.some((e) => e.id === i.id && jsonEqual(e.owner, i.owner)))
  )
    throw new Error("배정 목록 불일치")
  return rows
}

export function validateIssue(m: Supervisor, registry: Registry, owner: TempOwner): void {
  bound(m, registry, owner)
}

function guarded(m: ExecutionManager) {
  return {
    ...m,
    validateLease: (registry: Registry, id: string) => {
      if (!bound(m, registry).some((i) => i.id === id)) throw new Error("점검 도중 배정 변경")
    },
  }
}

export function matchesLease(m: Supervisor): TempIssue[] {
  return visitRegistry(m.repo, (registry) => bound(m, registry))
}

function notice(m: ExecutionManager, issue: TempIssue, decision?: TempHold): void {
  const update = (change: (b: Binding) => void) =>
    visitRegistry(m.repo, (registry, save) => {
      if (!bound(m, registry).some((i) => i.id === issue.id)) throw new Error("배정 변경")
      const b = registry.bindings.find((row) => row.id === issue.id)!
      const before = structuredClone(b)
      change(b)
      if (!jsonEqual(before, b)) save()
      return b.notices
    })
  const notices = update((b) => {
    const last = b.notices.at(-1)
    if (decision && (last?.reason !== decision.reason || last.retry !== decision.retry)) {
      b.notices = b.notices.filter((n) => !n.sent)
      b.notices.push({ reason: decision.reason, retry: decision.retry, sent: false })
    }
  })
  for (const [index, n] of notices.entries()) {
    if (n.sent) continue
    try {
      if (m.notify(`${issue.owner.task} / ${issue.owner.purpose} / ${issue.id} 보류 기록 — ${n.reason}, 재확인 시점은 ${n.retry}`) !== true) return
    } catch {
      return
    }
    update((b) => {
      if (jsonEqual(b.notices[index], n)) b.notices[index].sent = true
    })
  }
}

function check(m: ExecutionManager, issue: TempIssue, action?: Action): TempHold | null {
  const { id, owner } = issue
  if (issue.status === "pending") return hold("발급 도중 중단")
  const stopped = () => m.locked() === true && quiet(m.service())
  if (issue.status === "active") {
    const retention: RetentionManager = { ...guarded(m), stopped: (...args) => (stopped() ? m.stopped(...args) : null) }
    // 중단 뒤에는 종료를 입증할 수 있는 사용만 반납한다. 예약은 명시적으로 해제한다.
    const actions: Action[] = action ? [action] : issue.usage.uses.filter((u) => !u.ended && u.kind === "use").map(({ key, session }) => ({ key, session, kind: "release" }))
    if (!actions.length) actions.push({ kind: "check", key: "first", session: owner.session })
    for (const a of actions) {
      let failed = false
      const result = assessTemp(retention, id, a, () => {
        failed = true
        m.error(`${owner.task} 사용 기록 또는 등록부 확인 실패, 다음 점검 때 재확인`)
      })
      if (!result.ready && (a === actions.at(-1) || failed)) return result
    }
  }
  let reason = hold("정리 중단 또는 실물 확인 실패")
  const prove = (key: string, source: TempOwner, generation: number, hash: string) => {
    if (!stopped() || m.cleaner() !== process.pid || m.pinned(key, source, generation, hash) !== true) {
      reason = hold("배타 실행, 자식 종료 또는 보관본 보호 미확인")
      return null
    }
    return { pid: process.pid, exclusive: true, childrenEnded: true, preservationPinned: true }
  }
  const result = recoverTemp({ ...guarded(m), prove }, id, (detail) => {
    if (detail) reason = detail
    else m.error(`${owner.task} 임시 폴더 정리 또는 등록부 확인 실패, 다음 점검 때 재확인`)
  })
  return result === "closed" ? null : reason
}

// 반납과 전달 확인, 시작 시점과 정리 주기의 공통 진입점. 경로는 받지 않는다.
export function recheckManaged(m: ExecutionManager, event?: { id: string; action: Action }): boolean {
  try {
    const rows = matchesLease(m)
    if (event && !rows.some((i) => i.id === event.id)) throw new Error("배정에 없는 발급")
    let closed = true
    for (const issue of rows) {
      if (event && issue.id !== event.id) {
        closed = false
        continue
      }
      const reason = check(m, issue, event?.action)
      notice(m, issue, reason ?? undefined)
      if (reason) closed = false
    }
    return closed
  } catch {
    m.error(`${m.lease} 배정 또는 등록부 점검 실패, 원위치 보존 후 다음 점검 때 재확인`)
    return false
  }
}

// 정리 프로세스의 반환값만으로 잠금을 풀지 않는다. 재시작 뒤에도 전체 실물을 다시 본다.
export function releaseManaged(m: ExecutionManager): boolean {
  try {
    const rows = matchesLease(m)
    if (!quiet(m.service()) || m.cleanerEnded() !== true) return false
    for (const issue of rows) {
      if (issue.status !== "closed" || recoverTemp({ ...guarded(m), prove: () => null }, issue.id) !== "closed") return false
      notice(m, issue)
    }
    return visitRegistry(m.repo, (registry) => {
      if (!jsonEqual(rows, bound(m, registry)) || registry.bindings.some((b) => b.lease === m.lease && b.notices.some((n) => !n.sent))) return false
      if (!quiet(m.service()) || m.cleanerEnded() !== true || m.locked() !== true) return false
      // 알림을 보내는 동안 앞서 확인한 경로가 다시 생겼을 수 있다.
      return rows.every(closedAndAbsent) && m.unlock(m.lease) === true
    })
  } catch {
    m.error(`${m.lease} 재배정 확인 실패, 잠금 유지 후 다음 점검 때 재확인`)
    return false
  }
}
