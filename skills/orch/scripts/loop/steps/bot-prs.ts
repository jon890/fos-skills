// 봇 PR: queue.bot_prs 에 맞는 열린 PR 이 after_min 분 넘게 열려 있으면 머지 큐에 넣고 주 Run 에 한 번 알린다.
//     봇이 여는 버전 PR 은 지시서 브랜치가 아니라 자동 머지(auto-merge.ts)가 보지 않는다. 넣는 주체가 없어 이틀 동안 변경 조각이 쌓인 적이 있다.
//     설정이 비었거나 열린 PR 을 읽지 못한 틱은 아무것도 하지 않는다. queue.auto_merge 와는 따로 돈다.
//     대상은 열린 PR 조회(prs.ts)의 others 다. 규칙 판정은 core/bot-prs.ts 가 소유한다. 상대 맥 설정이 있으면 이 맥이 맡은 PR 만 본다(skipPeerPr).
//     기록은 state/bot-prs.json 이다(형식은 bot-prs.schema.ts). 없거나 깨졌으면 빈 기록이고, 옆 파일에 쓰고 rename 한다.
//     1. 기록에서 이번 틱에 규칙에 맞는 열린 PR 의 `<PR>@<HEAD>` 가 아닌 항목을 지운다. 머지됐거나 닫혔거나 봇이 새 HEAD 를 push 한 것이다.
//     2. 프로세스 목록(PS)을 읽는다. 끝나지 않은 항목(end 가 null)의 pid 명령줄에 `merge-with-finish.` 가 없으면 끝난 큐다.
//        로그에 QUEUE-DUP 나 QUEUE-CLAIM-FAIL 줄이 있으면 다른 큐가 그 PR 을 맡았거나 실행권을 잡지 못한 것이라 항목을 지워 다음 틱에 다시 본다.
//        아니면 core/bot-prs.ts 의 heldReason 으로 그 PR 이 머지되지 않은 이유를 읽는다. 이유가 있으면
//        BOT-PR-HELD(pr 그 PR, text `<이유> log=<로그>`)를 주 Run 에 쓰고 end 에 이유를 둔다. 머지했으면 end 를 `merged` 로 둔다.
//        같은 HEAD 는 다시 넣지 않는다. 머지 전 검사(CI, 리뷰 봇 영수증)가 막은 PR 을 매 틱 다시 넣지 않으려는 것이다. 봇이 새 HEAD 를 push 하면 1 이 항목을 지워 다시 본다.
//        알리지 못하면 end 를 비워 두어 다음 틱이 다시 알린다.
//     2-1. queue.auto_review 가 없으면 넣지 않고 `BOT-PR-WAIT` 를 로그에 쓴 뒤 오류 이유 `queue.bot_prs 를 쓰려면 queue.auto_review 가 있어야 한다` 를 낸다.
//        리뷰 설정이 없으면 머지 큐의 검사가 리뷰 조건을 건너뛰어 리뷰 없이 머지되기 때문이다. 자동 머지의 review-config 조건과 같다.
//     3. 끝나지 않은 항목이 있거나 이 저장소의 다른 머지 큐가 돌면(lib/queue/queue-process.ts 의 repoQueues) 이 틱에는 넣지 않고 `BOT-PR-WAIT` 를 로그에 쓴다.
//        묶음 기록에 적힌 HEAD(lib/queue/batch-guard.ts)도 빼고 `BOT-PR-WAIT` 를 쓴다. 묶음 기록을 읽지 못하면 아무것도 넣지 않고 그 까닭을 오류 이유로 둔다. 띄우기 직전에 한 번 더 본다.
//     3-1. 머지 큐가 읽지 않은 커밋으로 보류한 PR(state/unread-holds.json, lib/queue/unread-hold.ts)은 아래 하나일 때만 넣는다. 아니면 빼고 `BOT-PR-WAIT` 를 로그에 쓴다.
//        HEAD 마다 한 번 BOT-PR-HELD(text `큐가 읽지 않은 커밋으로 보류했다. <이유>`)를 주 Run 에 쓰고 unread[<PR>@<HEAD>] 의 at 에 시각을 둔다.
//        조회 실패는 오류 이유로만 알리고 at 을 비워 두어, 다음 틱에 확인한 이유를 BOT-PR-HELD 로 알린다.
//          - 기준 브랜치에 없는 커밋이 모두 그 PR 을 연 봇의 것이다(lib/queue/bot-commits.ts). 커밋 목록을 읽지 못했으면 오류 이유로 남기고 다음 틱에 다시 읽는다.
//            아니라는 결과는 그 항목의 mixed 에 두고, 같은 HEAD 의 커밋 목록은 다시 읽지 않는다
//          - 지금 HEAD 를 확인한 리뷰가 있다. 자동 머지와 같은 조건 표의 review 로 본다. skip_authors 로 건너뛴 리뷰는 인정하지 않는다
//        사람이 다시 건 큐가 시작하면 보류 기록이 지워져 보통 규칙으로 돌아간다.
//     3-2. 그 밖의 PR 은 queue.auto_review.skip_authors 가 있을 때만 머지 큐와 같은 조건 표의 review 로 먼저 묻는다. 건너뛴 리뷰를 인정하려다 아래에 걸리면
//        넣지 않고 3-1 처럼 알린 뒤 다음 틱에 다시 묻는다. 큐에 넣으면 같은 HEAD 를 다시 넣지 않아 나중에 생긴 리뷰를 놓친다.
//          - 봇이 아닌 커밋이 섞였는데 지금 HEAD 의 리뷰가 없다. 리뷰를 요청할 수 있는 믿는 봇(request_comment)이 있으면 넣는다. 큐가 요청하고 기다린다.
//            섞인 커밋은 그 항목의 foreign 에 두고, 같은 HEAD 에서는 리뷰 체크와 봇 리뷰만 다시 읽는다
//          - 커밋 목록이나 리뷰를 읽지 못했다. 오류 이유로만 알린다
//     4. 넣을 PR 은 core/bot-prs.ts 의 dueBotPrs 가 고른 PR 가운데 기록에 없는 것이다. 모두 큐 하나로
//        MERGE_WITH_FINISH --repo <repo> [--run <주 Run>] --continue-on-hold [--sweep-arg <값>]... [--read-head <PR>:<판정한 HEAD>]... <PR>~... 를 자동 머지와 같이 분리 실행으로 띄운다.
//        `orch queue merge` 와 같은 경로라 머지 전 검사와 머지 뒤 마무리를 그대로 한다. `~` 는 업무의 중간 PR 표시다. 봇 PR 은 업무가 없어 업무를 완료하지 않는다.
//        로그는 state/bot-prs/<YYYYMMDDTHHMMSSZ>.log 다. 띄웠으면 PR 마다 entries[<PR>@<HEAD>] 에 {pid, log, at, end: null, announced} 를 두고
//        BOT-PR-QUEUED(pr null, text `#<PR>(<작성자>, 열린 지 <분>분)... 를 머지 큐에 넣었다. log=<로그>`)를 주 Run 에 쓴다.
//        알리지 못하면 announced 를 false 로 두고 다음 틱이 다시 알린다.
//     오류 이유는 `; ` 로 이어 errors 의 bot-prs 에 둔다. 바꿀 수 있는 명령은 orch-loop.ts 머리 주석의 「환경 변수」 의 MERGE_WITH_FINISH, PS 다.

import { closeSync, openSync, readFileSync } from "node:fs"
import { dueBotPrs, heldReason, matchesRule } from "../../core/bot-prs.ts"
import { apiTarget } from "../../lib/github/gh.ts"
import { baseHead, fetchPrHead } from "../../lib/pr/conflicts.ts"
import { checkReadiness } from "../../lib/pr/merge-readiness.ts"
import { batchHold } from "../../lib/queue/batch-guard.ts"
import { botCommitsOnly } from "../../lib/queue/bot-commits.ts"
import { readUnreadHolds, reviewableHeads } from "../../lib/queue/unread-hold.ts"
import type { UnreadHolds } from "../../lib/queue/unread-hold.schema.ts"
import { sweepArgs } from "../../lib/pr/auto-merge.ts"
import { scriptPath } from "../../lib/commands.ts"
import { makeParent } from "../../lib/paths.ts"
import { mask, readPrivateWords } from "../../lib/private-words.ts"
import { livePathOr } from "../../lib/folder-paths.ts"
import { jsonOf, saveText } from "../../lib/fs.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { launchProtectedQueue } from "../../lib/pr/guarded-port.ts"
import { candidateHold, protectedRuntime } from "../../lib/pr/guarded-write.ts"
import { launchDetached, scriptCommand } from "../../lib/proc.ts"
import { repoQueues } from "../../lib/queue/queue-process.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { parseBotPrs, type BotPrEntry, type BotPrState, type BotPrUnread } from "./bot-prs.schema.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { ownedPrs } from "../pr-ownership.ts"
import { reporter } from "./errors.ts"
import { processes } from "./queue-turns.ts"
import type { Proc } from "./queue-turns.ts"
import { iso, log, oneLine } from "./shared.ts"
import type { OtherPr } from "./shared.ts"

// 큐가 실행권을 잡지 못해 아무것도 걸지 않고 끝났을 때 로그에 남는 줄(lib/queue/pr-claim.ts 의 refusal)
const NOT_ADMITTED = /^(QUEUE-DUP|QUEUE-CLAIM-FAIL)\b/m

// 주 Run 에 쓰고 같은 줄을 로그에 쓴다. 쓰지 못하면 false 다
function notify(ctx: StepContext, kind: string, pr: number | null, text: string): boolean {
  log(`${kind} ${pr === null ? "" : `#${pr} `}${text}`)
  try {
    sendNotice(kind, pr, text, ctx.primary, ctx.repo)
    return true
  } catch (e) {
    log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
    return false
  }
}

function running(entry: BotPrEntry, list: Proc[]): boolean {
  return list.some((p) => p.pid === entry.pid && p.command.includes("merge-with-finish."))
}

function readLog(file: string): string | null {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return null
  }
}

// 끝난 큐의 결과를 읽는다(머리 주석의 2)
function settle(ctx: StepContext, state: BotPrState, list: Proc[]): void {
  for (const [key, entry] of Object.entries(state.entries)) {
    if (entry.end !== null || running(entry, list)) continue
    const text = readLog(entry.log)
    if (text !== null && NOT_ADMITTED.test(text)) {
      delete state.entries[key]
      continue
    }
    const pr = Number(key.slice(0, key.indexOf("@")))
    const reason = text === null ? "로그 없음" : heldReason(text, pr)
    if (reason === null) {
      entry.end = "merged"
      continue
    }
    if (notify(ctx, "BOT-PR-HELD", pr, `${reason} log=${entry.log}`)) entry.end = reason
  }
}

// 넣었다는 알림을 보내지 못한 항목을 로그마다 다시 알린다
function announce(ctx: StepContext, state: BotPrState, rows: Map<number, { row: OtherPr; openMin: number }>): void {
  const byLog = new Map<string, string[]>()
  for (const [key, entry] of Object.entries(state.entries)) if (!entry.announced) byLog.set(entry.log, [...(byLog.get(entry.log) ?? []), key])
  for (const [file, keys] of byLog) {
    const names = keys.map((key) => {
      const n = Number(key.slice(0, key.indexOf("@")))
      const found = rows.get(n)
      return found ? `#${n}(${found.row.author}, 열린 지 ${found.openMin}분)` : `#${n}`
    })
    if (notify(ctx, "BOT-PR-QUEUED", null, `${names.join(" ")} 를 머지 큐에 넣었다. log=${file}`)) for (const key of keys) state.entries[key].announced = true
  }
}

// 아직 넣지 않을 이유. failed 는 조회하지 못했다는 뜻이라 오류 이유로만 남기고 BOT-PR-HELD 로는 알리지 않는다
type NotYet = { reason: string; failed?: true }

// 보류한 PR 을 아직 넣지 않을 이유(머리 주석의 3-1). 넣어도 되면 null 이다. 같은 HEAD 에서 바뀌지 않는 결과는 known 에 적는다
async function unreadReason(ctx: StepContext, holds: UnreadHolds, row: OtherPr, known: BotPrUnread, errors: Set<string>): Promise<NotYet | null> {
  try {
    const at = apiTarget(row.url)
    if (!at?.host) return { reason: "PR 의 URL 을 읽지 못했다" }
    const target = { number: row.number, branch: row.branch, head: row.head, base: row.base, host: at.host, slug: at.slug }
    let mixed: NotYet | null = known.mixed === null ? null : { reason: known.mixed }
    if (mixed === null) {
      const fetchRefs = () => baseHead(ctx.repo, row.base).ok && fetchPrHead(ctx.repo, { number: row.number, headRefName: row.branch, headRefOid: row.head, isCrossRepository: false }).ok
      const own = botCommitsOnly(ctx.repo, { ...target, author: row.author }, fetchRefs)
      if (own.ok) return null
      mixed = { reason: own.reason, ...(own.error ? { failed: true as const } : {}) }
      if (own.error) errors.add(`#${row.number} 의 ${own.reason}`)
      else known.mixed = own.reason
    }
    const unread = reviewableHeads(ctx.repo, holds, target)
    const reviewed = await checkReadiness({ ...target, repo: ctx.repo, draft: row.draft }, { scope: "light", auto: { attempted: false, unread }, only: ["review"], stopAtFirst: true })
    return reviewed.reasons.length === 0 ? null : mixed
  } catch (e) {
    errors.add(`#${row.number} 의 보류를 풀 수 있는지 읽지 못했다: ${oneLine(e)}`)
    return { reason: `보류를 풀 수 있는지 읽지 못했다: ${oneLine(e)}`, failed: true }
  }
}

// 봇이 아닌 커밋 때문에 아직 넣지 않을 이유(머리 주석의 3-2). 넣어도 되면 null 이다. 섞인 커밋은 known 에 적는다
async function foreignReason(ctx: StepContext, row: OtherPr, known: BotPrUnread, errors: Set<string>): Promise<NotYet | null> {
  const review = ctx.autoMerge.review
  if (!review?.skipAuthors?.length) return null
  const at = apiTarget(row.url)
  if (!at?.host) return null
  const target = { repo: ctx.repo, number: row.number, branch: row.branch, head: row.head, base: row.base, host: at.host, slug: at.slug, draft: row.draft }
  // 열린 PR 목록은 봇 계정만 `app/<이름>` 으로 낸다
  const read = { author: { login: row.author, bot: row.author.startsWith("app/") }, foreignCommits: known.foreign }
  let judged: Awaited<ReturnType<typeof checkReadiness>>
  try {
    judged = await checkReadiness(target, { scope: "light", only: ["review"], requireQuotaConfirmation: true, stopAtFirst: true }, read)
  } catch (e) {
    const reason = `#${row.number} 의 리뷰 조건을 읽지 못했다: ${oneLine(e)}`
    errors.add(reason)
    return { reason, failed: true }
  }
  const commits = judged.snapshot.facts.foreignCommits
  if (commits?.ok && commits.value !== null) known.foreign = commits.value
  const blocked = judged.reasons[0]
  if (blocked === undefined) return null
  if (blocked.code === "lookup") {
    errors.add(blocked.text)
    return { reason: blocked.text, failed: true }
  }
  return commits?.ok && commits.value !== null && !review.trustedBots?.some((bot) => bot.requestComment) ? { reason: blocked.text } : null
}

async function botPrStep(ctx: StepContext, others: OtherPr[], state: BotPrState, errors: Set<string>): Promise<void> {
  // 1. 지난 항목
  const {
    owned: matched,
    unread,
    errors: failed,
  } = ownedPrs(
    others.filter((pr) => ctx.botPrs.some((rule) => matchesRule(pr, rule))),
    ctx.skipPeerPr,
  )
  for (const reason of failed) errors.add(reason)
  const open = new Set([...matched, ...unread].map((pr) => `${pr.number}@${pr.head}`))
  for (const record of [state.entries, state.unread]) for (const key of Object.keys(record)) if (!open.has(key)) delete record[key]

  // 2. 끝난 큐
  const listed = processes()
  if (!listed) {
    errors.add("프로세스 목록을 읽지 못했다")
    return
  }
  settle(ctx, state, listed)
  const due = dueBotPrs(matched, ctx.botPrs, Date.now())
  const rows = new Map(due.map((d) => [d.row.number, d]))
  announce(ctx, state, rows)

  // 3. 도는 큐
  const unbatched = ({ row }: (typeof due)[number]): boolean => {
    const hold = batchHold(ctx.repo, row)
    if (hold?.unread) errors.add(hold.reason)
    else if (hold) log(`BOT-PR-WAIT #${row.number} ${hold.reason}`)
    return hold === null
  }
  const waiting = due.filter((d) => !Object.hasOwn(state.entries, `${d.row.number}@${d.row.head}`)).filter(unbatched)
  if (waiting.length === 0) return
  if (Object.values(state.entries).some((entry) => entry.end === null) || repoQueues(listed, ctx.repo).length > 0) {
    log(`BOT-PR-WAIT ${waiting.map((d) => `#${d.row.number}`).join(" ")} 도는 머지 큐가 끝나기를 기다린다`)
    return
  }

  // 리뷰 설정이 없으면 머지 큐의 검사가 리뷰 조건을 건너뛴다. 자동 머지처럼 리뷰 없는 머지를 막으려고 넣지 않는다
  if (!ctx.autoMerge.review) {
    log(`BOT-PR-WAIT ${waiting.map((d) => `#${d.row.number}`).join(" ")} queue.auto_review 가 없어 넣지 않는다`)
    errors.add("queue.bot_prs 를 쓰려면 queue.auto_review 가 있어야 한다")
    return
  }

  // 3-1, 3-2. 읽지 않은 커밋으로 보류한 PR 과 봇이 아닌 커밋이 섞인 PR
  const holds = readUnreadHolds(ctx.repo)
  const passed: typeof waiting = []
  for (const d of waiting) {
    const key = `${d.row.number}@${d.row.head}`
    const known = state.unread[key] ?? { at: null, mixed: null }
    const held = Object.hasOwn(holds, String(d.row.number))
    const notYet = held ? await unreadReason(ctx, holds, d.row, known, errors) : await foreignReason(ctx, d.row, known, errors)
    if (notYet === null) {
      passed.push(d)
      continue
    }
    // unreadReason 의 이유는 checkReadiness 를 거치지 않은 원문이다. known 에는 원문을 두고 내보내는 글만 가린다
    const reason = mask(notYet.reason, readPrivateWords())
    const text = held ? `큐가 읽지 않은 커밋으로 보류했다. ${reason}` : reason
    state.unread[key] = known
    // 조회 실패는 오류 이유로 나간다. 여기서 알린 것으로 적으면 뒤에 확인한 이유를 알리지 못한다
    if (known.at !== null || notYet.failed) log(`BOT-PR-WAIT #${d.row.number} ${text}`)
    else if (notify(ctx, "BOT-PR-HELD", d.row.number, text)) known.at = iso()
  }
  const fresh = passed.filter(unbatched).filter(({ row }) => {
    if (!protectedRuntime()) return true
    const repo = apiTarget(row.url)
    const hold = repo ? candidateHold(row.number, row.head, repo) : "봇 PR 주소를 확인하지 못했다"
    if (hold) protectedRuntime()?.report(hold)
    return !hold
  })
  if (fresh.length === 0) return

  // 4. 띄우기
  const args = ["--repo", ctx.repo, ...(ctx.primary ? ["--run", ctx.primary] : []), "--continue-on-hold"]
  if (ctx.primary) for (const arg of sweepArgs(ctx.sweepArgs, ctx.primary) ?? []) args.push("--sweep-arg", arg)
  // 판정한 뒤 올라온 커밋을 큐가 읽은 것으로 치지 않게 판정한 HEAD 를 넘긴다
  for (const d of fresh) args.push("--read-head", `${d.row.number}:${d.row.head}`)
  for (const d of fresh) args.push(`${d.row.number}~`)
  const logFile = stateFile(ctx.repo, "bot-prs", `${iso().replace(/[-:]/g, "").replace(/\.\d+/, "")}.log`)
  const fd = logFile.write((path) => {
    makeParent(path, ctx.repo)
    return openSync(path, "a")
  })
  let launched: Awaited<ReturnType<typeof launchDetached>>
  try {
    launched =
      launchProtectedQueue(
        fresh.map((d) => d.row),
        args,
        fd,
      ) ?? (await launchDetached(scriptCommand(process.env.MERGE_WITH_FINISH || scriptPath("merge-with-finish"), args), ctx.repo, fd))
  } finally {
    closeSync(fd)
  }
  if (!launched.ok) {
    errors.add(`merge-with-finish 를 띄우지 못했다: ${oneLine(launched.error)}`)
    return
  }
  const at = iso()
  for (const d of fresh) state.entries[`${d.row.number}@${d.row.head}`] = { pid: launched.pid, log: String(logFile), at, end: null, announced: false }
  announce(ctx, state, rows)
}

export async function runBotPrs(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  const { prs } = state
  if (!prs.ok || ctx.botPrs.length === 0) return { errors }
  const file = stateFile(ctx.repo, "bot-prs.json")
  const record = parseBotPrs(jsonOf(file))
  for (const entry of Object.values(record.entries)) entry.log = livePathOr(entry.log)
  const found = new Set<string>()
  try {
    await botPrStep(ctx, prs.others ?? [], record, found)
  } catch (e) {
    found.add(oneLine(e))
  } finally {
    try {
      saveText(file, `${JSON.stringify(record, null, 1)}\n`)
    } catch (e) {
      found.add(`bot-prs.json 을 쓰지 못했다: ${oneLine(e)}`)
    }
  }
  report("bot-prs", found.size > 0 ? [...found].join("; ") : null)
  return { errors }
}
