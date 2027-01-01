import { prRowsOf, rowMerged } from "./pr-rows.ts"
import { prNumbers as prNumberTexts } from "../../skills/orch/scripts/core/board-pr-stages.ts"

import { actionsIds, currentChecks, FAILED_CONCLUSIONS, FAILED_STATES } from "../../skills/orch/scripts/core/checks.ts"
import { lastMove, STUCK_MS } from "../../skills/orch/scripts/core/stuck-prs.ts"

// 항목의 pr 칸(숫자 하나나 「492, 495」 문자열)에서 PR 번호를 모두 뽑는다. orch 와 같은 규칙이라 「#49dfc2f9」, 「(v2)」 의 숫자는 번호가 아니다
export function prNumbers(value) {
  return [...prNumberTexts(value)].map(Number)
}

// 번호가 걸린 PR 줄의 저장소를 쓴다. 줄이 없거나 저장소가 비었으면 항목의 저장소를 쓴다.
export function itemPrRepos(item, n, root) {
  const home = typeof item["feature-repo"] === "string" && item["feature-repo"] ? item["feature-repo"] : root
  const linked = prRowsOf(item).flatMap((row) => row.prs.filter((pr) => pr.number === n))
  return linked.length ? [...new Set(linked.map((pr) => (typeof pr.repo === "string" && pr.repo ? pr.repo : home)))] : [home]
}

// 어느 줄에도 이 저장소의 PR 번호로 연결되어 있지 않은가.
export function foreignPr(item, n, root) {
  return Boolean(root && !itemPrRepos(item, n, root).includes(root))
}

// 이 항목의 worker 줄과 요청문에서 찾아볼 열린 PR 목록. 다른 저장소의 것인 번호는 뺀다
export function ownPrs(item, prs, root) {
  if (!Array.isArray(prs)) return prs
  return prs.filter((pr) => !foreignPr(item, pr.number, root))
}

// 지금 실행의 검사. 같은 검사를 다시 돌렸으면 마지막 것만 남긴다(orch 의 currentChecks).
// 창은 orch 와 달리 실행 목록을 읽지 않아, 취소된 옛 실행의 늦게 시작한 job 이 새 실행의 결과를 밀어낼 수 있다. run id 가 더 작은 실행에 밀린 결과는 도로 센다
function latestChecks(rollup) {
  const kept = currentChecks(rollup)
  const runId = (row) => actionsIds(row.detailsUrl)?.run
  const older = (a, b) => Number(runId(a)) < Number(runId(b))
  const rows = Array.isArray(rollup) ? rollup.filter((row) => kept.includes(row) || (row && kept.some((one) => older(one, row) && !currentChecks([row, one]).includes(row)))) : kept
  return rows.filter((row) => !checkFailed(row) || !rows.some((other) => rerunOf(row, other)))
}

const checkResultOf = (check) => String(check.conclusion || check.state || "").toUpperCase()
const checkFailed = (check) => FAILED_CONCLUSIONS.includes(checkResultOf(check)) || FAILED_STATES.includes(checkResultOf(check))
const checkPassed = (check) => ["SUCCESS", "SKIPPED", "NEUTRAL"].includes(checkResultOf(check))

// next 가 실패한 failed 를 같은 커밋에서 다시 돌리는 중인 검사인가. 그러면 앞 실패는 지난 결과라 세지 않는다.
// 같은 워크플로의 새 실행이거나, 같은 실행 안에서 다시 띄운 같은 이름의 job 이다. 모으는 검사는 다른 job 이 끝나야 다시 생겨 이름을 보지 않는다.
// 새 실행이 끝났으면 이름이 같은 결과만 앞 결과를 대신한다(currentChecks). 새 실행에 없는 검사의 실패를 숨기지 않으려는 것이다
function rerunOf(failed, next) {
  if (checkFailed(next) || checkPassed(next) || !failed.workflowName || next.workflowName !== failed.workflowName) return false
  const before = actionsIds(failed.detailsUrl)
  const after = actionsIds(next.detailsUrl)
  if (!before || !after) return false
  if (after.run !== before.run) return after.run > before.run
  return Number(after.job) > Number(before.job) && (next.name === failed.name || AGGREGATE_CHECKS.includes(failed.name))
}

// gh pr list --json 의 결과를 PR 한 줄씩으로 바꾼다.
export function parsePullRequests(stdout) {
  const rows = JSON.parse(stdout)
  return rows.map((pr) => {
    const checks = latestChecks(pr.statusCheckRollup)
    let pass = 0
    let fail = 0
    let pending = 0
    const failed: string[] = []
    const cancelled: string[] = []
    let failedAt = 0
    for (const check of checks) {
      if (checkPassed(check)) pass += 1
      else if (checkFailed(check)) {
        // fail 은 통과하지 못한 채 끝난 수라 취소도 센다(ciPassed). 이름은 실패와 취소를 나눈다
        fail += 1
        const names = checkResultOf(check) === "CANCELLED" ? cancelled : failed
        const name = String(check.name || check.context || "")
        names.push(name)
        const at = Date.parse(check.completedAt || check.startedAt || "")
        if (names === failed && at > 0 && neededChecks([name]).length > 0 && (!failedAt || at < failedAt)) failedAt = at
      } else pending += 1
    }
    const movedAt = lastMove(pr.updatedAt, checks, "")
    return {
      number: pr.number,
      ...(pr.updatedAt ? { updatedAt: pr.updatedAt } : {}),
      ...(pr.url ? { url: pr.url } : {}),
      author: (pr.author && pr.author.login) || "",
      title: pr.title || "",
      branch: pr.headRefName || "",
      draft: Boolean(pr.isDraft),
      merge: pr.mergeStateStatus || "",
      ...(pr.reviewDecision ? { review: pr.reviewDecision } : {}),
      pass,
      fail,
      pending,
      failed,
      cancelled,
      // 필요한 검사가 처음 실패한 시각(ms). 고치라고 보낸 기록이 이 실패의 것인지 가린다(fixState)
      ...(failedAt ? { failedAt } : {}),
      // 지금 커밋
      ...(pr.headRefOid ? { head: pr.headRefOid } : {}),
      // 누군가 마지막으로 손댄 시각(ms). PR 이 바뀌었거나 검사가 시작하거나 끝난 때다. orch 의 멈춘 PR 알림(core/stuck-prs.ts)과 같은 기준이다
      ...(movedAt === null ? {} : { movedAt }),
    }
  })
}

// 활동 판정(modules/work-board/activity.ts)에 넘길 PR 줄. 큐는 이 창의 저장소에서만 읽으므로 줄의 미머지 PR 가운데 저장소가 root 이거나 비어 있는 것만 넘긴다.
// root 를 모르면 이 보드의 줄을 모두 넘긴다
export function activityPrRows(item, root) {
  return prRowsOf(item).map((row) => ({ id: row.id, open: !rowMerged(row), prs: row.prs.filter((pr) => !pr.merged && (!pr.repo || !root || pr.repo === root)).map((pr) => pr.number) }))
}

// PR 한 줄의 CI 요약.
// 머지에 필요 없는 검사. 이것만 실패한 UNSTABLE 은 머지 가능으로 본다(pr-merge 스킬의 규칙)
const OPTIONAL_CHECKS = ["claude-review"]
// 다른 검사의 결과를 모으기만 하는 검사. 이름으로만 알아본다. 검사 하나가 정말 실패해도 나머지가 취소될 수 있어, 실패와 취소의 수로 추측하지 않는다
const AGGREGATE_CHECKS = ["required"]

const neededChecks = (names) => (names || []).filter((name) => !OPTIONAL_CHECKS.includes(name))

// 머지에 필요한 검사의 결과. failed 는 실패로 보일 검사 이름이고, stopped 는 실패 없이 취소되어 다시 돌려야 하는지다.
// 모으는 검사만 실패했고 취소가 있으면 멈춤이다. 취소가 없으면 이유를 모르므로 실패다
function checkResult(pr) {
  const failed = neededChecks(pr.failed)
  const own = failed.filter((name) => !AGGREGATE_CHECKS.includes(name))
  if (own.length > 0) return { failed: own, stopped: false }
  return neededChecks(pr.cancelled).length > 0 ? { failed: [], stopped: true } : { failed, stopped: false }
}

// 「✗ 실패 quality, lint 외 3」. 이름은 둘까지 적는다
export function failText(names) {
  const unique = [...new Set(names)]
  const shown = unique.slice(0, 2).filter(Boolean).join(", ")
  return ["✗ 실패", shown, unique.length > 2 ? "외 " + (unique.length - 2) : ""].filter(Boolean).join(" ")
}

// PR 하나의 머지 판정. rank 는 정렬 순서다(작을수록 위)
// 창의 실패 표시와 실패 수는 모두 여기의 failed 를 쓴다. stopped 는 판정이 「검사 멈춤」 일 때만 참이다
export function mergeVerdict(pr) {
  const { failed, stopped } = checkResult(pr)
  const say = (label, color, rank) => ({ label, color, rank, failed, stopped: false })
  const blocked = pr.draft ? 4 : 2
  const waiting = pr.draft ? 4 : 1
  if (pr.merge === "DIRTY") return say(failed.length > 0 ? "충돌 · " + failText(failed) : "충돌", "red", blocked)
  if (failed.length > 0) return say(failText(failed), "red", blocked)
  if (pr.pending > 0) return say("검사 중", "yellow", waiting)
  if (stopped) return { ...say("검사 멈춤", undefined, blocked), stopped: true, dim: true }
  if (pr.merge === "BEHIND") return say("main 뒤처짐", "yellow", waiting)
  const clean = pr.merge === "CLEAN" || pr.merge === "UNSTABLE" || pr.merge === "HAS_HOOKS"
  if (pr.draft) return say(clean ? "CI 통과, Ready 전" : pr.merge || "상태 모름", undefined, 3)
  if (pr.review === "REVIEW_REQUIRED") return say("리뷰 대기", "yellow", 1)
  if (pr.review === "CHANGES_REQUESTED") return say("리뷰 수정 대기", "yellow", 1)
  if (pr.merge === "BLOCKED") return say("머지 대기", "yellow", 1)
  return clean ? say("머지 가능", "green", 0) : say(pr.merge || "상태 모름", "yellow", 1)
}

// CI 를 통과했는가. orch 루프의 ciState(skills/orch/scripts/lib/github/gh.ts)처럼 선택 검사를 포함해 실패가 하나라도 있으면 통과가 아니다
export function ciPassed(pr) {
  return pr.pass + pr.fail + pr.pending > 0 && pr.fail === 0 && pr.pending === 0
}

// 이 PR 의 독립 검증. wait 는 지금 커밋으로 통과하기를 기다리는 것이고, 기록을 읽지 못했거나 다른 커밋의 판정이면 unknown 이다. 막지 않으면 빈 글이다
export function verificationOf(pr, queue) {
  const found = queue?.verifications?.[String(pr.number)]
  if (!found || found.head !== (pr.head || "")) return "unknown"
  return found.state === "clear" ? "" : found.state === "wait" ? "wait" : "unknown"
}

export const CLOUD_STATES = { starting: "시작하는 중", running: "작업 중", overdue: "기한 지남", "pr-open": "PR 열림" }

export const PROBLEMS = { ci: "실패", conflict: "충돌", review: "리뷰 지적" }

// 루프가 더 보내지 않기로 한 문제가 지금도 막혀 있는가. 새 커밋이 왔거나, 같은 커밋에서 실패한 검사가 다시 돌거나 통과했거나, 충돌이 풀렸으면 바로 막힘이 아니다.
// 상관없는 검사만 도는 동안에는 다시 돌지 않는 실패가 pr.failed 에 남아 있다(rerunOf).
// 검사가 없거나, 취소만 됐거나, 선택 검사가 실패했으면 풀린 것이 아니므로 남긴다. pr 은 열린 PR 목록의 것이고 없으면 기록을 따른다
function stillStuck(kind, problem, pr) {
  if (problem?.state !== "stuck") return false
  if (!pr) return true
  if (problem.head && pr.head && problem.head !== pr.head) return false
  if (kind === "ci") return pr.failed.length > 0 || (pr.pending === 0 && !ciPassed(pr))
  return kind !== "conflict" || ["DIRTY", "UNKNOWN", ""].includes(pr.merge)
}

// 그 클라우드 작업에 남은, 루프가 더 보내지 않기로 한 문제의 종류
export function stuckProblems(row, prs) {
  const pr = row.pr ? (prs ?? []).find((one) => one.number === row.pr) : undefined
  return Object.keys(PROBLEMS).filter((kind) => stillStuck(kind, row.problems?.[kind], pr))
}

// 코디네이터가 볼 작업: 기한이 지났거나, 시작하지 못해 되돌리는 중이거나, 막혔다
export function cloudNeedsLook(row, prs) {
  return row.state === "overdue" || !CLOUD_STATES[row.state] || stuckProblems(row, prs).length > 0
}

// 마지막으로 손댄 시각(ms). 고치라고 보낸 시각도 손댄 것이다. 모르면 null 이고 오래됐다고 하지 않는다
const ordersOf = (rows) => rows.flatMap((row) => Object.values<{ at: string }>(row.problems ?? {}).map((problem) => Date.parse(problem.at))).filter(Number.isFinite)

export function isStuckPull(pr, status, view, now) {
  const at = prMovedAt(pr, view)
  return prGroup(pr, status) === "fail" && at !== null && now - at >= STUCK_MS
}

export function prMovedAt(pr, view) {
  return pr.movedAt ? Math.max(pr.movedAt, ...ordersOf((view?.sessions ?? []).filter((row) => row.pr === pr.number))) : null
}

// 연 PR 이 움직였으면 그 작업도 움직인 것이다
export function cloudMovedAt(row, prs) {
  const pr = row.pr ? (prs ?? []).find((one) => one.number === row.pr) : undefined
  const times = [Date.parse(row.lateSince || ""), pr?.movedAt || NaN, ...ordersOf([row])].filter(Number.isFinite)
  return times.length ? Math.max(...times) : null
}

// STUCK_MS 넘게 손대지 못한 것만 모은 한 줄. 「막힌 PR 3개, 가장 오래된 것 5시간」. 없으면 빈 글이다
export function longStuckText(label, times, at) {
  const old = times.filter((time) => time !== null && at - time >= STUCK_MS)
  return old.length ? label + " " + old.length + "개, 가장 오래된 것 " + spanText((at - Math.min(...old)) / 60000) : ""
}

// 실패했거나 충돌한 PR 을 담당이 고치고 있는지. 상주 루프가 클라우드 작업에 남긴 기록(view 의 problems)만 본다.
// fixing 은 남은 문제를 모두 세션에 보냈고 결과를 기다리는 것, stuck 은 루프가 더 보내지 않기로 한 것, 빈 값은 고치는 기록이 없는 것이다.
// 보낸 뒤에 새로 실패했으면 다른 커밋의 실패다. 검사가 아직 돌면 고치는 중이고, 모두 끝났으면 루프가 다시 보낼 때까지 고치는 중이 아니다
export function fixState(pr, view) {
  const kinds = [...(pr.merge === "DIRTY" ? ["conflict"] : []), ...(checkResult(pr).failed.length > 0 ? ["ci"] : [])]
  const own = (view?.sessions ?? []).filter((row) => row.pr === pr.number && row.problems)
  if (kinds.length === 0 || own.length === 0) return ""
  const states = kinds.map((kind) => {
    const problem = own.map((row) => row.problems[kind]).find(Boolean)
    if (problem?.state === "stuck") return stillStuck(kind, problem, pr) ? "stuck" : undefined
    if (problem?.state !== "sent" || kind !== "ci" || !pr.failedAt || pr.failedAt <= Date.parse(problem.at) || pr.pending > 0) return problem?.state
    return undefined
  })
  return states.includes("stuck") ? "stuck" : states.every((state) => state === "sent") ? "fixing" : ""
}

// 루프의 AUTO-MERGE-WAIT 이유(skills/orch/scripts/loop/orch-loop.ts 의 judgeTarget, lib/pr/auto-merge.ts 의 judgeReview)를 사람이 읽는 말로.
// 모르는 이유는 그대로 둔다. 루프가 이유를 더해도 줄이 빠지지 않게 하려는 것이다
const WAIT_TEXTS: [RegExp, (match: RegExpExecArray) => string][] = [
  [/^draft$/, () => "Draft"],
  [/^CI 없음$/, () => "체크 결과 없음"],
  [/^CI pending$/, () => "체크 대기"],
  [/^CI failed$/, () => "체크 실패"],
  [/^CI 규칙을 읽지 못했다$/, () => "체크 규칙을 읽지 못함"],
  [/^이미 건 HEAD$/, () => "같은 HEAD 로 이미 머지 시도"],
  [/^지시서 보류: /, () => "지시서 보류"],
  [/^보드 보류: /, () => "보드 보류"],
  [/^미해결 스레드 (\d+)$/, (m) => "미해결 대화 " + m[1]],
  [/^HEAD \S+ 에 .*(?:봇 영수증|리뷰 체크).*없다$/, () => "리뷰 대기"],
  [/^(?:기능 )?자동 머지는 queue\.auto_review/, () => "독립 리뷰 설정 없음"],
  [/^마이그레이션 겹침: /, () => "마이그레이션 겹침"],
  [/ 이 (.+) 을 기다린다$/, (m) => "마이그레이션 순서 대기(" + m[1] + ")"],
]

export function waitText(reason) {
  const text = String(reason || "").trim()
  for (const [pattern, say] of WAIT_TEXTS) {
    const m = pattern.exec(text)
    if (m) return say(m)
  }
  return text
}

// ISO 시각을 지역 시각 「HH:MM」 으로. 읽지 못하면 빈 글이다
export function clockOf(at) {
  const time = Date.parse(at || "")
  if (!time) return ""
  const date = new Date(time)
  return String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0")
}

// 열린 PR 아래에 붙일 머지 줄. 붙이지 않으면 null 이다.
// 큐를 쓰지 않는 저장소(enabled false), 출력을 읽지 못했을 때, 그 PR 의 기록이 없을 때는 붙이지 않는다
export function mergeLine(view, number) {
  if (!view || !view.enabled || !view.prs) return null
  const row = view.prs[String(number)]
  if (!row || typeof row !== "object") return null
  const at = clockOf(row.at)
  const since = at ? at + " 부터" : ""
  if (row.place === "turn") {
    const phase = row.reason && row.reason !== "머지" ? row.reason : ""
    return { text: "머지 중" + (phase ? " · " + phase : ""), color: "green", since }
  }
  if (row.place === "queued" && Number.isInteger(row.rank)) return { text: "머지 큐 " + row.rank + " 번째", color: "cyan", since }
  if (row.place === "ready") return { text: "머지 가능", color: "green", since }
  if (row.place === "out" && row.reason) return { text: "대기: " + waitText(row.reason), color: "yellow", since }
  return null
}

// 열린 PR 상자와 단계가 함께 쓰는 짧은 상태. 큐가 제시한 상세 이유는 열린 PR 상자의 머지 줄에 남긴다.
// 초안이어도 실패와 충돌, 멈춤은 가리지 않고, 앞에 lead 「초안」 을 따로 붙여 다른 자리와 같은 말을 보인다
// 고치는 기록(fixState)이 있으면 실패 대신 「고치는 중」 이나 「막힘」 으로 보인다
// 독립 검증이 남았으면(held) GitHub 이 머지할 수 있다고 해도 「검증 대기」 다. 기록을 읽지 못했으면 머지할 수 있다고 하지 않는다
export function openPrStatus(pr, queue, clouds) {
  const found = mergeVerdict(pr)
  const fix = fixState(pr, clouds)
  const verdict = fix === "fixing" ? { ...found, label: "고치는 중", color: "yellow", fix, problem: found.label } : fix === "stuck" ? { ...found, label: "막힘 · " + found.label, fix } : found
  if (pr.draft) return verdict.color === "red" || fix || verdict.stopped ? { ...verdict, lead: "초안" } : { ...verdict, label: "초안" }
  if (verdict.rank === 2 || pr.pending > 0 || pr.merge === "BEHIND") return verdict
  const row = queue?.enabled && queue.prs[String(pr.number)]
  const line = mergeLine(queue, pr.number)
  if (line && (row.place === "turn" || row.place === "queued")) return { ...verdict, label: line.text, color: line.color }
  const held = verificationOf(pr, queue)
  if (held === "wait") return { ...verdict, label: "검증 대기", color: "yellow", rank: 1, held }
  if (held === "unknown" && verdict.rank === 0) return { ...verdict, label: "검증 확인 안 됨", color: "yellow", rank: 1, held }
  if (!line || row.place === "ready") return verdict
  const reason = waitText(row.reason)
  const label = /검증/.test(reason) ? "검증 대기" : /리뷰|대화/.test(reason) ? "리뷰 대기" : verdict.rank === 0 ? "머지 대기" : verdict.label
  return { ...verdict, label, color: line.color, rank: 1 }
}

// 사용자가 할 일이 아니라 코디네이터가 챙기는 실패, 충돌, 막힘을 접힌 줄에서 세는 말
export const HANDLED = "코디네이터가 처리 중"
// 열린 PR 을 세는 묶음. 접힌 화면에 줄로 보이는 것은 merge 와 merging 이다
export const PR_GROUPS = { fail: HANDLED, merging: "머지 중", fixing: "고치는 중", verify: "검증 대기", running: "검사 중", stopped: "멈춤" }

export function prGroup(pr, status) {
  if (status.fix === "fixing") return "fixing"
  if (status.color === "red") return "fail"
  if (status.color === "green") return status.label === "머지 가능" ? "merge" : "merging"
  if (status.label === PR_GROUPS.verify) return "verify"
  return status.stopped ? "stopped" : pr.pending > 0 ? "running" : "other"
}

// 경과 분을 「N분」, 「N시간」, 「N일」 로
export function spanText(minutes) {
  const m = Math.max(0, Math.floor(Number(minutes) || 0))
  if (m < 60) return m + "분"
  if (m < 24 * 60) return Math.floor(m / 60) + "시간"
  return Math.floor(m / (24 * 60)) + "일"
}

export function sortPullRequests(prs, verdictOf: (pr: any) => { rank: number } = mergeVerdict) {
  return [...prs].sort((a, b) => verdictOf(a).rank - verdictOf(b).rank || a.number - b.number)
}

export function checkSummary(pr) {
  const total = pr.pass + pr.fail + pr.pending
  if (total === 0) return "CI 없음"
  const parts = ["CI " + pr.pass + "/" + total]
  const failed = mergeVerdict(pr).failed.length
  const cancelled = neededChecks(pr.cancelled).length
  if (failed > 0) parts.push("실패 " + failed)
  if (cancelled > 0) parts.push("취소 " + cancelled)
  if (pr.pending > 0) parts.push("진행 " + pr.pending)
  return parts.join(" · ")
}
