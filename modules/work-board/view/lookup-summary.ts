import { mergeVerdict, fixState } from "../pulls.ts"

// 조회 세대와 대상 버전이 일치하는 응답만 호출자가 넘긴다. 과거 자료는 실행 근거로 돌려주지 않는다.
const failures = {
  workers: ["workers", "작업자 목록을 읽지 못해 작업자와 질문을 확인하지 못했습니다"],
  ownership: ["workers", "공유 보드에서 저장소를 확인할 수 없는 작업과 관련 질문은 제외했습니다"],
  membership: ["workers", "작업자 소속을 확인하지 못해 작업과 질문이 일부 빠질 수 있습니다"],
  questions: ["questions", "질문을 모두 확인하지 못했습니다"],
  history: ["questions", "조회 한도보다 오래된 질문은 확인하지 못했습니다"],
  pulls: ["pulls", "GitHub PR을 모두 확인하지 못했습니다"],
  pullLimit: ["pulls", "조회 한도 이후의 PR과 검사 결과는 포함되지 않습니다"],
  approvals: ["approvals", "승인 요청을 모두 확인하지 못했습니다"],
} as const
const diagnoses = { timeout: "조회 시간 초과", denied: "접근 거절", offline: "연결 실패", limit: "조회 한도 도달" }
const retry = { scheduled: "재시도 예정", running: "재시도 중", manual: "새로고침으로 다시 확인할 수 있습니다" }
const actions = { login: "GitHub에 다시 로그인하세요", select: "메인이 열린 저장소를 선택하세요" }

export type LookupGap = {
  // 한 실행에서 같은 실패 때문에 작업과 질문이 함께 빠지면 두 곳에서 동일한 원인과 실행 키를 준다.
  run: string
  cause: keyof typeof failures
  diagnosis?: keyof typeof diagnoses
  retry?: keyof typeof retry
  // 실제 사용자 조치가 확인된 경우만 조회 쪽에서 지정한다. 실패 문구나 HTTP 상태만으로 추측하지 않는다.
  userAction?: keyof typeof actions
}
export type Section = (typeof failures)[LookupGap["cause"]][0]
type Reading = { version: string; last: Partial<Record<Section, number>> }
export type LookupRow = { section: Section; text: string; details: string[]; action?: { kind: keyof typeof actions; label: string } }

const clock = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short" })

// 한 창의 한 번의 표시. complete는 이번에 끝까지 확인한 출처만, gaps는 아직 남은 누락 전체다.
export function lookupSummary(previous: Reading | undefined, version: string, complete: readonly Section[], gaps: readonly LookupGap[], now: number) {
  const last = previous?.version === version ? { ...previous.last } : {}
  const groups = new Map<string, { gap: LookupGap; runs: Set<string> }>()
  const incomplete = new Set<Section>()
  for (const gap of gaps) {
    const { run, cause, diagnosis, retry, userAction } = gap
    incomplete.add(failures[cause][0])
    if (cause === "membership" || cause === "workers") incomplete.add("questions")
    const key = JSON.stringify([cause, diagnosis, retry, userAction])
    const group = groups.get(key) ?? { gap, runs: new Set<string>() }
    group.runs.add(run)
    groups.set(key, group)
  }
  for (const section of complete) if (!incomplete.has(section) && Number.isFinite(new Date(now).getTime())) last[section] = now
  const rows: LookupRow[] = []
  const shown = new Set<string>()
  for (const { gap, runs } of groups.values()) {
    const [section, message] = failures[gap.cause]
    const details: string[] = []
    if (gap.diagnosis) details.push(diagnoses[gap.diagnosis])
    if (gap.retry) details.push(retry[gap.retry])
    const stamp = last[section]
    if (stamp !== undefined) details.push("마지막 성공 " + clock.format(stamp))
    const text = runs.size > 1 ? "실행 " + runs.size + "건에서 " + message : message
    const row: LookupRow = { section, text, details }
    if (gap.userAction && !shown.has(gap.userAction)) {
      shown.add(gap.userAction)
      row.action = { kind: gap.userAction, label: actions[gap.userAction] }
    }
    rows.push(row)
  }
  return { reading: { version, last }, rows }
}

// 작성자 필터로 목록이 줄어도 조회 전에 확인한 상한은 두 수치에 모두 남는다.
export function pullCounts(open: number, failed: number, limited: boolean) {
  const suffix = limited ? "+" : ""
  return { open: String(open) + suffix, failed: String(failed) + suffix }
}

// 과거 자료는 상세용 글만 보관한다. 링크, 클릭 대상과 활동 상태를 이전 조회에서 복원하지 않는다.
export function lookupWindow() {
  let previous: Reading | undefined
  const saved = new Map<Section, string[]>()
  return (version: string, complete: Section[], gaps: LookupGap[], now: number, values: Partial<Record<Section, string[]>> = {}) => {
    if (previous?.version !== version) saved.clear()
    const { reading, rows } = lookupSummary(previous, version, complete, gaps, now)
    previous = reading
    for (const section of Object.keys(values) as Section[]) {
      const current = values[section]!
      const missing = rows.find((row) => row.section === section || (section === "questions" && row.section === "workers"))
      if (missing) {
        const identity = (text: string) => (section === "pulls" ? (/^#\d+\b/.exec(text)?.[0] ?? text) : text)
        const confirmed = new Set(current.map(identity))
        const older = (saved.get(section) ?? []).filter((text) => !confirmed.has(identity(text)))
        if (older.length) missing.details.push(...older.map((text) => "이전 조회 · " + text))
        saved.set(section, [...current, ...older])
      } else if (complete.includes(section)) saved.set(section, current)
    }
    return rows
  }
}

// gh가 직접 로그인을 안내한 경우만 사용자 조치로 분류한다. HTTP 상태나 조회 오류만으로는 판단하지 않는다.
export function pullFailure(message: string): LookupGap {
  const login = /^To get started with GitHub CLI, please run:\s+gh auth login\s*$/m.test(message)
  return { run: "", cause: "pulls", retry: "scheduled", ...(login ? { userAction: "login" as const } : {}), ...(/^(?:timeout|timed out)$/i.test(message) ? { diagnosis: "timeout" as const } : {}) }
}

export function failedCheck(pr: Parameters<typeof mergeVerdict>[0], clouds: Parameters<typeof fixState>[1]) {
  return !!mergeVerdict(pr).failed.length && fixState(pr, clouds) !== "fixing"
}

export function visiblePullCounts(prs: readonly Parameters<typeof mergeVerdict>[0][], clouds: Parameters<typeof fixState>[1], limited: boolean) {
  return pullCounts(prs.length, prs.filter((pr) => failedCheck(pr, clouds)).length, limited)
}
