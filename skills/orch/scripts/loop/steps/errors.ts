// 틱의 오류 이유를 출처마다 기록하고, 이유가 바뀔 때만 Run 에 알린다. 단계는 reporter 로 기록기를 만들어 쓰고 모은 이유를 결과로 돌려준다.
//
// 오류 줄 억제: errors 는 출처마다 마지막 오류 이유다. Run 마다 도는 출처(questions, decisions, cleanup, hook, stalls, waiter, done, lost)는 `<출처>@<Run>` 키다
//     (Run 없는 한 칸이면 출처 이름 그대로). 주 Run 이 바뀌어도 다른 Run 의 이전 값과 비교하지 않게 하려는 것이다.
//     공유 출처(SHARED_SOURCES: prs, board, wait-events, ci, merged, movement, step-ready, verification, auto-merge, bot-prs, external-prs, conflicts, refresh, fragment-pr, queue-turn, queue-stuck, batch-notices, task-links, pr-rows, step-checks, tick, slow-tick, heavy-slot, test-times, issues, distribute, stuck-prs, codex-cap)와 담당 저장소마다의 출처(cloud:<이름>)는 `<출처>@<주 Run>` 키다. 알림이 주 Run 에 가므로, 주 Run 이 바뀌면
//     진행 중인 실패가 새 주 Run 에 한 번 가야 한다. 출처 이름만 키로 두면 앞 주 Run 이 받은 값에 막혀 새 주 Run 에 오지 않는다.
//     부모는 등록에서 빠진 Run 의 키, 주 Run 이 아닌 Run 의 공유 키, 주 Run 이 있을 때의 `@` 없는 공유 키(Run 없던 루프나 옛 루프가
//     남긴 값)를 지운다. 다시 등록된 Run 의 첫 실패가 지난 값에 막히지 않게 한다. 출처는 questions(질문 조회), cleanup(정리 명령이 0 이 아닌 종료),
//     board(보드 동기화가 0 이 아닌 종료), wait-events(사건 대기의 보드 읽기와 줄을 끝낸 뒤의 알림 전송), prs(열린 PR 조회), ci(필수 체크 규칙 조회), hook(tick 핸들러), stalls(멈춤 확인의 worker 목록과 화면 읽기), movement(움직임 확인의 보드 읽기와 기록 쓰기), verification(독립 검증의 등록과 중단 기록), auto-merge(자동 머지), bot-prs(봇 PR 을 머지 큐에 넣기. bot-prs.ts), external-prs(외부 PR 감시. external-prs.ts), conflicts(충돌 처리), refresh(최신화), fragment-pr(공통 지침 조각의 갱신 PR. fragment-pr.ts), queue-turn(큐 기록), batch-notices(묶음 알림과 끝난 묶음 기록 정리. batch-notices.ts),
//     cloud(클라우드 작업의 기록 읽기와 보드 연결), cloud-notices(클라우드 작업의 알림 전송), cloud:<이름>(담당 저장소의 클라우드 작업 추적. cloud-covered.ts),
//     tick(틱 자식이 0 이 아니거나 결과 줄 없이 끝남), slow-tick(느린 틱 자식이 그렇게 끝남. orch-loop.ts 머리 주석의 「느린 단계」), heavy-slot(자리 보유 확인. 알림의 kind 는 HEAVY-SLOT-HELD), test-times(테스트 시간 기록의 CI 조회와 보드 쓰기), stuck-prs(멈춘 PR 확인), codex-cap(Codex 주간 상한 확인),
//     decisions(사용자 결정 알림), waiter(미답변 질문 확인), done(완료 보고 확인), lost(끊긴 worker 확인)이다.
//     `told:<출처>` 는 오류가 아니라 알렸지만 기록 파일에 적지 못한 것을 다음 틱에 넘기는 값이다(lib/worker/told-notices.ts). 알림을 내지 않는다.
//     tick 과 slow-tick 만 부모가 판정한다. 출처의 이유가 이전과 다를 때만 Run 에 Orca 메시지로 쓴다. hook 은 `HOOK-FAIL tick <종료 코드, timeout, lock>`,
//     나머지는 `WATCH-ERROR <출처>: <이유>` 다. 메시지 본문은 이 줄에서 kind 를 뺀 나머지(`tick 1`, `questions: offline`)다.
//     한 번 성공하면 이유를 지우고, 다시 실패하면 다시 쓴다. loop.log 에는 실패할 때마다 쓴다.
//     하네스는 백그라운드 명령의 stderr 를 알리지 않으므로 실패도 Run 메시지로 보낸다. 틱마다 같은 실패로 코디네이터를 깨우지 않으려고 억제한다.
//     Run 메시지의 HOOK-FAIL 은 tick 핸들러의 것만이다. worker-question 핸들러의 실패는 loop.log 의 HOOK-FAIL 줄로만 남는다.
//     자세한 이유(detail)는 알림과 로그에 DETAIL_MAX 자까지 붙이고, 이전 이유와 견줄 때는 숫자가 든 낱말을 가린다(stableReason). 시각이나 개수만 달라진 같은 실패를 새 실패로 보지 않게 한다.
//     알림과 로그에 쓰는 글은 비공개 낱말을 가린다. 이유를 넘긴 단계가 원문을 줘도 여기서 가려진다. 견주는 이유(errors 와 연속 횟수)는 원문이라 가리기가 알림 여부를 바꾸지 않는다.
//     연속 횟수는 detail 을 뺀 이유로 센다. 자세한 이유가 틱마다 바뀌어도 이어지는 고장은 세 번째 틱에 바로 알린다.
//
// 조회 한도: GitHub 조회 한도 때문에만 하지 못한 일(limited)은 고장이 아니다. loop.log 에 `WATCH-LIMITED <출처>: …` 만 남기고 알리지 않는다. 앞 오류와 연속 횟수도 그대로 둔다.
//     errors 의 `<출처>-limited@<Run>` 은 알리지 않을 기한(ISO)이다. 처음 한도에 걸린 틱에 한도 표시의 재설정 시각으로 한 번 정하고, 뒤 틱이 늘리지 않는다.
//     표시의 시각이 UNKNOWN_RESET_MS 안이면 시각을 몰라 적은 어림값일 수 있어 MAX_MARK_MS 뒤로 정한다(lib/github/gh-rate-limit.ts).
//     기한이 지난 뒤 시작한 일도 한도에 걸리면 WATCH-ERROR 로 알린다. 한도에 걸리지 않은 틱이 기한을 지운다.
//     열린 PR 을 읽지 못한 틱은 ci, conflicts, external-prs 를 건너뛰므로 이미 지난 기한을 지운다(prs.ts 의 readOpenPrs). 남겨 두면 뒤에 걸린 새 한도를 바로 알린다.
//     남은 기한은 둔다. 지우면 이어지는 한도를 계속 미룬다. 느린 틱은 이 단계들을 원래 돌지 않으므로 지우지 않는다.
//     다른 서비스의 몫을 남기려고 쉰 것(GH-RESERVED. lib/github/gh-counters.ts)은 정한 대로 한 일이라 기한이 지나도 알리지 않는다. limited 로 넘기지 않은 이유도 쉰 것뿐이면 그렇게 본다. 쉬는 시각마다 `WATCH-RESERVED <출처>: …` 를 한 번 남기고, 그 시각을 `<출처>-reserved@<Run>` 에 둔다.
//     한도의 기한은 지운다. 쉰 뒤에 걸린 첫 한도를 풀리지 않는 한도로 읽지 않게 한다.
//     한도와 다른 실패가 함께 있으면 다른 실패를 알리고 한도는 로그에만 남긴다. 이유가 여럿인 출처는 잇기 전에 나눈다(splitLimited).
//     원인을 뺀 이유에는 한도일 때만 원인을 붙인다(limitCause). 늘 붙이면 요청 번호만 바뀐 같은 실패를 틱마다 다시 알린다.
//     지금 쓰는 출처는 cleanup, prs, ci, conflicts, external-prs, cloud-notices, cloud:<이름> 이다. cloud 는 한도를 받을 일이 없다. 이슈 연결의 실패는 loop.log 에만 남는다.

import { markStreakSent, watchStreak } from "../../lib/coordinator/notice-digest.ts"
import { limitResetAt, MAX_MARK_MS, rateLimited, rateLimitedAt, reservedOnly, UNKNOWN_RESET_MS } from "../../lib/github/gh-rate-limit.ts"
import { ghTickOffline, ghTransportError } from "../../lib/github/gh-tick.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { mask, readPrivateWords } from "../../lib/private-words.ts"
import type { StepContext } from "./context.ts"
import { log, oneLine } from "./shared.ts"

// 저장소 공유 일의 오류 출처. 알림이 주 Run 에 가므로 키에 주 Run 을 붙인다(머리 주석의 「오류 줄 억제」)
const SHARED_SOURCES: ReadonlySet<string> = new Set([
  "prs",
  "board",
  "ci",
  "merged",
  "movement",
  "step-ready",
  "verification",
  "auto-merge",
  "bot-prs",
  "external-prs",
  "conflicts",
  "refresh",
  "fragment-pr",
  "queue-turn",
  "queue-stuck",
  "batch-notices",
  "task-links",
  "pr-rows",
  "step-checks",
  "tick",
  "slow-tick",
  "heavy-slot",
  "review-request",
  "fix-drafts",
  "wait-events",
  "test-times",
  "issues",
  "distribute",
  "cloud",
  "cloud-notices",
  "stuck-prs",
  "codex-cap",
])

// 담당 저장소마다의 출처 앞부분. 뒤에 저장소 이름이 붙어 위 목록에 적을 수 없다
export const COVERED_CLOUD_SOURCE = "cloud:"
// 출처 뒤에 붙어 조회 한도의 기한 키를 만든다(머리 주석의 「조회 한도」)
const LIMITED = "-limited"
// 출처 뒤에 붙어 몫을 남기려고 쉬는 시각의 키를 만든다
const RESERVED = "-reserved"
const shared = (source: string) => SHARED_SOURCES.has(source.replace(new RegExp(`(?:${LIMITED}|${RESERVED})$`), "")) || source.startsWith(COVERED_CLOUD_SOURCE)

// 출처의 조회 한도 기한을 두는 errors 키. run 은 주 Run 이다
export const limitKeyOf = (source: string, run: string | null) => `${source}${LIMITED}${run ? `@${run}` : ""}`
// 이유 뒤에 붙일 원인. 조회 한도일 때만 붙인다(머리 주석의 「조회 한도」)
export const limitCause = (why: string) => (rateLimited(why) ? `: ${oneLine(why)}` : "")

// 지난 오류 키를 지운다(머리 주석의 「오류 줄 억제」). runs 는 등록된 Run, primary 는 주 Run 이다
export function dropStaleErrors(errors: Record<string, string | null>, runs: string[], primary: string | null): void {
  for (const key of Object.keys(errors)) {
    const at = key.indexOf("@")
    const source = at > 0 ? key.slice(0, at) : key
    const run = at > 0 ? key.slice(at + 1) : null
    if (run !== null && !runs.includes(run)) delete errors[key]
    else if (shared(source) && primary && run !== primary) delete errors[key]
  }
}

// 숫자가 든 낱말을 가린 이유. 종료 코드와 HTTP 상태는 실패의 종류라 남긴다
export function stableReason(reason: string): string {
  return reason.replace(/(?<!\S)(?<!종료 코드 |HTTP )\S*\d\S*/g, "#")
}

// 알림에 붙이는 자세한 이유의 길이. 견주는 이유는 가린 뒤에 KEY_MAX 자로 자른다. 먼저 자르면 자릿수에 따라 끝이 달라진다
const DETAIL_MAX = 400
const KEY_MAX = 2000

// 처음 한도에 걸린 틱에 정하는 기한(ms). 머리 주석의 「조회 한도」
function limitDeadline(why: string, now: number): number {
  const at = limitResetAt(why)
  return at !== undefined && at - now > UNKNOWN_RESET_MS ? Math.min(at, now + MAX_MARK_MS) : now + MAX_MARK_MS
}

// detail 은 reason 뒤에 붙는 자세한 이유다. limited 는 조회 한도 때문에 하지 못한 이유이고, startedAt 은 그 일을 시작한 때다(기본 지금)
type ReportOptions = {
  run?: string | null
  kind?: string
  text?: string
  logged?: boolean
  output?: string
  detail?: string | null
  limited?: { why: string; startedAt?: number } | null
}
export type Report = (source: string, reason: string | null, opts?: ReportOptions) => void

const joined = (reasons: string[]) => (reasons.length > 0 ? oneLine([...new Set(reasons)].join("; ")) : null)

// 이유 목록을 조회 한도와 그 밖으로 나눠 각각 `; ` 로 잇는다. 이은 글로 한도인지 보면 함께 난 다른 실패가 가려진다
export function splitLimited(reasons: string[]): { limited: string | null; other: string | null } {
  return { limited: joined(reasons.filter(rateLimited)), other: joined(reasons.filter((why) => !rateLimited(why))) }
}

// 한 출처의 이유 목록을 기록한다. startedAt 은 그 일을 시작한 때다
export function reportReasons(report: Report, source: string, reasons: string[], startedAt: number): void {
  const { limited, other } = splitLimited(reasons)
  report(source, other, { limited: limited === null ? null : { why: limited, startedAt } })
}

// 건너뛰는 단계의 출처들에 남은 지난 기한을 지우는 errors 조각. 모두 공유 출처라 키는 주 Run 이다(머리 주석의 「조회 한도」)
export function clearLimits(ctx: StepContext, sources: string[]): Record<string, null> {
  if (ctx.kind === "slow") return {}
  const keys = sources.map((source) => limitKeyOf(source, ctx.primary))
  return Object.fromEntries(keys.filter((key) => Date.parse(String(ctx.previous[key])) <= Date.now()).map((key) => [key, null]))
}

// 단계 하나가 쓰는 기록기. report 는 그 자리에서 로그와 알림을 내고, errors 는 그 단계가 결과로 돌려줄 오류 이유다.
// 출처 하나는 단계 하나만 쓴다. 그래서 단계 결과를 차례로 합친 errors 의 키 순서가 기록한 순서와 같다
export function reporter(ctx: StepContext): { report: Report; errors: Record<string, string | null> } {
  const { primary, previous } = ctx
  const errors: Record<string, string | null> = {}
  // errors 키는 `<출처>@<Run>` 이다. 공유 출처는 주 Run 이 Run 이다. Run 없는 한 칸이면 출처 이름 그대로다(머리 주석의 「오류 줄 억제」)
  const keyOf = (source: string, run: string | null) => (run ? `${source}@${run}` : source)
  // 출처의 실패를 기록한다. 이유가 이전과 다를 때만 그 Run 에 Orca 메시지로 쓴다(머리 주석의 「오류 줄 억제」).
  // 로그 줄은 `<kind> <text>` 이고 메시지 본문은 kind 를 뺀 나머지다. logged 면 그 줄은 이미 stdout 에 나갔다(fire 의 HOOK-FAIL 줄)
  const report: Report = (source, given, opts = {}) => {
    // 한도를 나눠 넘기지 않는 출처의 이유도 몫을 남기려고 쉰 것뿐이면 고장이 아니다
    const whole = given === null ? null : `${given}${opts.detail ? `: ${opts.detail}` : ""}`
    if (whole !== null && !opts.limited && !opts.kind && whole.split("; ").every(reservedOnly)) return report(source, null, { run: opts.run, limited: { why: whole } })
    const run = opts.run === undefined ? primary : opts.run
    const key = keyOf(source, run)
    const limitKey = keyOf(`${source}${LIMITED}`, run)
    const reservedKey = keyOf(`${source}${RESERVED}`, run)
    const forget = (name: string) => void (typeof previous[name] === "string" && (errors[name] = null))
    const kind = opts.kind ?? "WATCH-ERROR"
    // 연속 횟수를 세는 이유다
    let steady = given
    let reason = given !== null && opts.detail ? `${given}: ${stableReason(opts.detail).slice(0, KEY_MAX)}` : given
    let text = opts.text ?? `${source}: ${given}${opts.detail ? `: ${opts.detail.slice(0, DETAIL_MAX)}` : ""}`
    if (opts.limited) {
      const { why, startedAt = Date.now() } = opts.limited
      // 다른 서비스의 몫을 남기려고 쉰 것은 정한 대로 한 일이다. 쉬는 시각마다 로그에 한 번만 남기고 알리지 않는다
      if (reservedOnly(why)) {
        const until = new Date(rateLimitedAt(why) ?? Date.now()).toISOString()
        errors[reservedKey] = until
        forget(limitKey)
        if (previous[reservedKey] !== until) log(`WATCH-RESERVED ${source}: 다른 서비스의 GitHub 몫을 남기려고 ${until} 까지 자동 조회를 쉰다: ${why}`)
        if (reason === null) return
      } else {
        const saved = Date.parse(String(previous[limitKey]))
        const deadline = Number.isFinite(saved) ? saved : limitDeadline(why, Date.now())
        errors[limitKey] = new Date(deadline).toISOString()
        forget(reservedKey)
        const at = limitResetAt(why)
        log(`WATCH-LIMITED ${source}: GitHub 조회 한도 때문에 건너뛰었다. ${at === undefined ? "풀리는 시각을 모른다" : `${new Date(at).toISOString()} 에 풀린다`}: ${why}`)
        if (reason === null) {
          if (startedAt < deadline) return
          steady = reason = "GitHub 조회 한도가 재설정 시각을 넘겨서도 풀리지 않는다"
          text = `${source}: ${reason}: ${why.slice(0, DETAIL_MAX)}`
        }
      }
    }
    // 연결 장애를 가릴 때는 자세한 이유를 보지 않는다. 함께 있는 다른 실패가 연결 장애로 가려지지 않게 한다
    const diagnostic = `${given ?? ""}\n${opts.output ?? ""}`
    const network =
      kind === "WATCH-ERROR" &&
      reason !== null &&
      ghTickOffline() &&
      (source === "prs" || ghTransportError(diagnostic) || /이번 틱에 GitHub 에 연결하지 못해 gh 호출을 건너뛰었다|gh .+ 종료 코드 124/.test(diagnostic))
    if (!opts.limited && !network) for (const name of [limitKey, reservedKey]) forget(name)
    // 연결 장애의 전송은 틱 끝에서 호스트마다 한 번만 한다. 이 줄은 로그용이다.
    const streak = kind === "WATCH-ERROR" && run ? watchStreak(ctx.repo, key, network ? null : steady) : false
    if (reason === null) {
      errors[key] = null
      return
    }
    const shown = mask(text, readPrivateWords())
    if (!opts.logged) log(`${kind} ${shown}`)
    if (network) {
      errors[key] = null
      return
    }
    errors[key] = previous[key] === reason ? reason : null
    if (previous[key] === reason && !streak) return
    try {
      sendNotice(kind, null, shown, run, ctx.repo, streak)
      if (streak) markStreakSent(ctx.repo, key)
      errors[key] = reason
    } catch (e) {
      log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
    }
  }
  return { report, errors }
}
