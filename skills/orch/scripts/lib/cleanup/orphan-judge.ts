// 주인 없는 워크트리와 브랜치의 판정. 조회하지 않고 확인 결과만 받는다(cleanup/steps/orphan-collect.ts 가 모은다).
// 조건과 우선순위는 docs/features/orch/orphan-cleanup/design.md 의 "삭제 조건" 이 갖는다. 주지 않은 확인은 모름이다.

export type Check = { state: "pass" } | { state: "block" | "unknown"; reason: string }

export const PASS: Check = { state: "pass" }
export const block = (reason: string): Check => ({ state: "block", reason })
export const unknown = (reason: string): Check => ({ state: "unknown", reason })

// 같은 조건을 여러 곳에서 봤을 때 하나로 줄인다. 막음이 모름보다 앞서고, 같으면 먼저 준 것이다
export function worst(...checks: Check[]): Check {
  return checks.find((check) => check.state === "block") ?? checks.find((check) => check.state === "unknown") ?? PASS
}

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
  repos: "work",
} as const

export type CheckName = keyof typeof CHECKS
export type Checks = Partial<Record<CheckName, Check>>

// owned 와 marked: 확인된 주인이나 표시다. 알리지 않고 앞 기록을 지운다
// notify: 남은 작업이 있거나 전용 폴더 밖이라 알릴 것
// keep: 사용 중이거나 확인하지 못해 남긴다
// delete: 모두 통과해 지울 대상이다
export type Verdict = { kind: "owned" | "marked" | "notify" | "keep" | "delete"; unknown: boolean; reasons: string[] }

// 임시 워크트리를 남긴 까닭. 알림을 이것으로 묶는다
//   work     남은 작업이 있다
//   outside  전용 폴더 밖이라 스스로 지우지 않는다
//   busy     사용 중이 확인됐다
//   unsure   확인하지 못했다
export type KeptWhy = "work" | "outside" | "busy" | "unsure"

const blocked = (checks: Checks, kind: string): boolean => (Object.keys(CHECKS) as CheckName[]).some((name) => CHECKS[name] === kind && checks[name]?.state === "block")

// 다른 조건이 모름이어도 사용 중인 것은 확인됐는지
export function busyNow(checks: Checks): boolean {
  return blocked(checks, "busy")
}

// 주인이나 표시가 있거나 지울 대상이면 null 이다
export function keptWhy(checks: Checks, verdict: Verdict): KeptWhy | null {
  if (verdict.kind === "notify") return blocked(checks, "work") ? "work" : "outside"
  if (verdict.kind !== "keep") return null
  const ownerUnsure = (Object.keys(CHECKS) as CheckName[]).some((name) => (CHECKS[name] === "owner" || CHECKS[name] === "mark") && checks[name]?.state !== "pass")
  return !ownerUnsure && busyNow(checks) ? "busy" : "unsure"
}

// 하루 셈(lib/cleanup/orphan-notice.ts)에서 남긴 것을 묶는 까닭. 남은 작업을 고친 파일(changes)과 커밋(commits)과 나머지로 더 나눈다
export type KeptCause = KeptWhy | "changes" | "commits"

// pushed 는 막은 커밋이 이 컴퓨터에만 있는 것은 아니라는 뜻이다(orphan-collect.ts 의 Target)
export function keptCause(checks: Checks, verdict: Verdict, pushed: boolean): KeptCause | null {
  const why = keptWhy(checks, verdict)
  if (why !== "work") return why
  return checks.changes?.state === "block" ? "changes" : checks.commits?.state === "block" && !pushed ? "commits" : "work"
}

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
