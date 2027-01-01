// 같은 회차의 자료만 받는다. 로그, 원본 키와 오류 문장은 화면에 넘기지 않는다.
const stages = { pull: "PR", issue: "이슈", project: "프로젝트", branch: "브랜치", task: "업무", read: "자료", apply: "결과 반영", conditions: "조건 검사" }
const sources = { github: "GitHub", tasks: "외부", board: "보드" }
const causes = {
  unavailable: "응답 없음",
  unverified: "응답 미확인",
  refused: "조회 거절",
  login: "인증 필요",
  permission: "권한 부족",
  limit: "조회 한도 도달",
  deadline: "시간 초과",
  paused: "조회 중단",
  unknown: "",
}
type Cause = keyof typeof causes
type Scope = { source: keyof typeof sources; stage: keyof typeof stages; cause: Cause }
type Miss = Partial<Scope> & { key: string; status: "failed" | "deferred"; at?: number; reason?: string }
const phases = { reading: "자료 조회 중", tasks: "업무 확인 중", applying: "결과 반영 중", conditions: "조건 확인 중", finished: "동기화 완료", interrupted: "동기화 중단" }
type Round = {
  id: string
  phase: keyof typeof phases
  missed: readonly Miss[]
  error?: string
  summary?: { round: string; closed: number; checked: number; comparing: number; confirm: number; error?: string; success?: string; at: string }
}
type Group = Scope & { status: Miss["status"]; targets: Map<string, Miss> }

// 기존 회차에는 원인 코드가 없다. 확인된 문구만 분류하고 임의의 오류를 인증이나 통신 장애로 해석하지 않는다.
function reason(text = "") {
  if (typeof text !== "string") return ""
  return text.replace(/^(PR|Project) 조회 실패: /, "").trim()
}

function causeOf(text: string): Cause {
  if (text === "GitHub 응답을 확인하지 못했다") return "unverified"
  if (text === "GitHub가 조회를 거절해 이번 회차를 중단했다") return "refused"
  if (text === "GitHub 조회 중단 표시") return "paused"
  if (text === "실행 시한" || text.startsWith("시간이 모자라 끝내지 못했다")) return "deadline"
  if (text === "회차 상한" || text === "이슈 조건 조회의 시간당 몫을 다 썼다") return "limit"
  if (text.endsWith(" 에 로그인하지 않았거나 인증이 만료됐다")) return "login"
  if (text === "gh 토큰의 권한이 부족하다. Project 조회에는 read:project 가 필요하다") return "permission"
  return "unknown"
}

function stageOf(key: string): Scope["stage"] {
  if (key.startsWith("task:")) return "task"
  if (key.includes(":")) return "branch"
  if (/#\d+\/pull$/.test(key)) return "pull"
  if (/#\d+\/project$/.test(key)) return "project"
  if (/#\d+$/.test(key)) return "issue"
  return "read"
}

const clock = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short" })

function time(at?: string | number) {
  if (at === undefined) return ""
  const date = new Date(at)
  return Number.isFinite(date.getTime()) ? clock.format(date) : ""
}

// 한국 날짜의 자정 경계를 호스트 시간대와 무관하게 계산한다.
function compactTime(at: string, now: number) {
  const stamp = Date.parse(at)
  if (!Number.isFinite(stamp)) return ""
  const korea = (ms: number) => new Date(ms + 9 * 3600000).toISOString()
  const date = korea(stamp)
  return (date.slice(0, 10) === korea(now).slice(0, 10) ? "" : date.slice(5, 10).replace("-", "/") + " ") + date.slice(11, 16)
}

function describe(group: Group) {
  const { source, stage, cause, status, targets } = group
  const action = status === "deferred" ? "보류" : "실패"
  const what = stages[stage] + (stage === "apply" || stage === "conditions" ? "" : " 조회")
  return [sources[source] + " " + what + " " + targets.size + "건 " + action, causes[cause]].filter(Boolean).join(" · ")
}

// 저장된 키 전체를 출력하지 않는다. 확인할 수 있는 저장소, 번호와 브랜치만 읽는다.
function targetName(key: string, stage: Scope["stage"], index: number, hosts: Map<string, number>) {
  const task = /^task:(?:[\w-]+:)?(?:([가-힣\w.-]+)\/)?(\d+)$/.exec(key)
  if (task) return [task[1], "업무 #" + task[2]].filter(Boolean).join(" · ")
  const scoped = /^(?:([\w.-]+)\/)?([\w-]+\/[\w.-]+)(?:#(\d+)(?:\/(?:pull|project))?|:([가-힣\w#-]+(?:[./][가-힣\w#-]+)*))$/.exec(key)
  if (scoped) {
    const [, host, repo, number, branch] = scoped
    if (host && !hosts.has(host)) hosts.set(host, hosts.size + 1)
    const home = host ? "호스트 " + hosts.get(host) + " · " : ""
    return home + repo + " · " + stages[stage] + " " + (number ? "#" + number : branch)
  }
  return stages[stage] + " " + index
}

// target은 조회 쪽에서 검증한 표시명이다. 원래 키나 외부 URL을 그대로 내보내지 않는다.
export function syncSummary(round: Round, target?: (key: string) => string | undefined, now = Date.now()) {
  const running = round.phase !== "finished" && round.phase !== "interrupted"
  const lines: string[] = []
  const details: string[] = []
  if (running) return { running, failed: false, lines: [phases[round.phase]], details }
  const summary = round.summary?.round === round.id ? round.summary : undefined
  const groups = new Map<string, Group>()
  const seen = new Set<string>()
  for (const row of round.missed) {
    const stage = row.stage ?? stageOf(row.key)
    const text = reason(row.reason)
    const source = row.source ?? (stage === "task" ? "tasks" : ["apply", "conditions"].includes(stage) || (stage === "read" && !text.startsWith("GitHub")) ? "board" : "github")
    const cause = row.cause ?? causeOf(text)
    const key = JSON.stringify([source, stage, row.status, cause, cause === "unknown" ? text : ""])
    const group = groups.get(key) ?? { source, stage, status: row.status, cause, targets: new Map<string, Miss>() }
    group.targets.set(row.key, row)
    groups.set(key, group)
    if (text) seen.add(text)
  }
  if (round.phase === "interrupted") lines.push(phases.interrupted)
  const hosts = new Map<string, number>()
  for (const group of groups.values()) {
    const line = describe(group)
    lines.push(line)
    if (groups.size > 1) details.push(line)
    let index = 0
    for (const { key, at } of group.targets.values()) {
      index++
      const name = target?.(key) || targetName(key, group.stage, index, hosts)
      const stamp = time(at)
      details.push([name, stamp && "마지막 확인 " + stamp].filter(Boolean).join(" · "))
    }
  }
  for (const error of [round.error, summary?.error]) {
    if (!error) continue
    const text = reason(error)
    if (seen.has(text)) continue
    seen.add(text)
    const cause = causes[causeOf(text)]
    lines.push(cause ? "동기화 실패 · " + cause : "동기화를 끝내지 못했습니다")
  }
  const failed = lines.length > 0
  if (summary) {
    const counts = [
      summary.closed > 0 && "이슈 " + summary.closed + "건 닫음",
      summary.checked > 0 && "조건 " + summary.checked + "건 확인",
      summary.comparing > 0 && "PR " + summary.comparing + "건 대조 중",
      summary.confirm > 0 && "확인 후보 " + summary.confirm + "건",
    ].filter(Boolean)
    if (counts.length) details.unshift(counts.join(" · "))
    if (!failed) {
      const stamp = compactTime(summary.at, now)
      lines.push([phases.finished, stamp].filter(Boolean).join(" · "))
      if (stamp) details.unshift("완료 시각 " + time(summary.at))
    }
    if (summary.success && failed && Date.parse(summary.success) < Date.parse(summary.at)) {
      const success = time(summary.success)
      if (success) details.push("마지막 성공 " + success)
    }
  }
  if (lines.length > 1) {
    details.unshift(...lines.filter((line) => !details.includes(line)))
    lines.splice(
      0,
      lines.length,
      round.phase === "interrupted"
        ? phases.interrupted
        : [...groups.values()].every((g) => g.status === "deferred") && !round.error && !summary?.error
          ? "동기화 일부 보류"
          : "동기화를 끝내지 못했습니다",
    )
  }
  if (!lines.length) lines.push(phases.finished)
  return { running, failed, lines, details }
}
