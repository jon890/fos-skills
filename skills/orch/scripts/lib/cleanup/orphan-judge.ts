// 주인 없는 워크트리와 브랜치의 판정. 조회하지 않고 확인 결과만 받는다(cleanup/steps/orphan-collect.ts 가 모은다).
// 조건과 우선순위는 docs/features/orch/orphan-cleanup/design.md 의 "삭제 조건" 이 갖는다. 주지 않은 확인은 모름이다.

export type Check = { state: "pass" } | { state: "block" | "unknown"; reason: string }

export const PASS: Check = { state: "pass" }
export const block = (reason: string): Check => ({ state: "block", reason })
export const unknown = (reason: string): Check => ({ state: "unknown", reason })

// owner: 주인이 있다. mark: 남김 표시. busy: 사용 중이거나 git 이 지키는 것이 있어 지우지 못한다. work: 남은 작업이 있다
export const CHECKS = {
  liveWorker: "owner",
  disconnect: "owner",
  launchWait: "owner",
  openPr: "owner",
  followup: "owner",
  agentTerminal: "owner",
  mark: "mark",
  terminals: "busy",
  processes: "busy",
  containers: "busy",
  nested: "busy",
  submodules: "busy",
  changes: "work",
  commits: "work",
  stash: "work",
  ignored: "work",
} as const

export type CheckName = keyof typeof CHECKS
export type Checks = Partial<Record<CheckName, Check>>

// owned 와 marked: 확인된 주인이나 표시다. 알리지 않고 앞 기록을 지운다
// notify: 남은 작업이 있거나 전용 폴더 밖이라 알릴 것
// keep: 사용 중이거나 확인하지 못해 남긴다
// delete: 모두 통과해 지울 대상이다
export type Verdict = { kind: "owned" | "marked" | "notify" | "keep" | "delete"; unknown: boolean; reasons: string[] }

export function judge(checks: Checks, { outside }: { outside: boolean }): Verdict {
  const rows = (Object.keys(CHECKS) as CheckName[]).map((name) => ({ kind: CHECKS[name], check: checks[name] ?? unknown(`확인하지 않았다(${name})`) }))
  const failed = rows.flatMap(({ kind, check }) => (check.state === "pass" ? [] : [{ kind, state: check.state, reason: check.reason }]))
  const reasons = (list: typeof failed) => list.map((row) => row.reason)
  const owners = failed.filter((row) => row.kind === "owner" || row.kind === "mark")
  const confirmed = owners.filter((row) => row.state === "block")
  if (confirmed.length) return { kind: confirmed.every((row) => row.kind === "mark") ? "marked" : "owned", unknown: false, reasons: reasons(confirmed) }
  if (owners.length) return { kind: "keep", unknown: true, reasons: reasons(owners) }
  const unsure = failed.some((row) => row.state === "unknown")
  if (outside || failed.some((row) => row.kind === "work" && row.state === "block")) {
    return { kind: "notify", unknown: unsure, reasons: [...(outside ? ["orch 전용 폴더 밖"] : []), ...reasons(failed)] }
  }
  if (failed.length) return { kind: "keep", unknown: unsure, reasons: reasons(failed) }
  return { kind: "delete", unknown: false, reasons: [] }
}
