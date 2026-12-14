// 봇 PR: queue.bot_prs 에 맞는 열린 PR 이 after_min 분 넘게 열려 있으면 머지 큐에 넣고 주 Run 에 한 번 알린다.
//     봇이 여는 버전 PR 은 지시서 브랜치가 아니라 자동 머지(auto-merge.ts)가 보지 않는다. 넣는 주체가 없어 이틀 동안 변경 조각이 쌓인 적이 있다.
//     설정이 비었거나 열린 PR 을 읽지 못한 틱은 아무것도 하지 않는다. queue.auto_merge 와는 따로 돈다.
//     대상은 열린 PR 조회(prs.ts)의 others 다. 규칙 판정은 core/bot-prs.ts 가 소유한다. 상대 맥 설정이 있으면 이 맥이 맡은 PR 만 본다(skipPeerPr).
//     기록은 state/bot-prs.json 이다(entries. 형식은 docs/data-schema.md). 없거나 깨졌으면 빈 기록이고, 옆 파일에 쓰고 rename 한다.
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
//     4. 넣을 PR 은 core/bot-prs.ts 의 dueBotPrs 가 고른 PR 가운데 기록에 없는 것이다. 모두 큐 하나로
//        MERGE_WITH_FINISH --repo <repo> [--run <주 Run>] --continue-on-hold [--sweep-arg <값>]... <PR>~... 를 자동 머지와 같이 분리 실행으로 띄운다.
//        `orch queue merge` 와 같은 경로라 머지 전 검사와 머지 뒤 마무리를 그대로 한다. `~` 는 업무의 중간 PR 표시다. 봇 PR 은 업무가 없어 업무를 완료하지 않는다.
//        로그는 state/bot-prs/<YYYYMMDDTHHMMSSZ>.log 다. 띄웠으면 PR 마다 entries[<PR>@<HEAD>] 에 {pid, log, at, end: null, announced} 를 두고
//        BOT-PR-QUEUED(pr null, text `#<PR>(<작성자>, 열린 지 <분>분)... 를 머지 큐에 넣었다. log=<로그>`)를 주 Run 에 쓴다.
//        알리지 못하면 announced 를 false 로 두고 다음 틱이 다시 알린다.
//     오류 이유는 `; ` 로 이어 errors 의 bot-prs 에 둔다. 바꿀 수 있는 명령은 orch-loop.ts 머리 주석의 「환경 변수」 의 MERGE_WITH_FINISH, PS 다.

import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dueBotPrs, heldReason, matchesRule } from '../../core/bot-prs.ts'
import { isObject } from '../../core/json.ts'
import { sweepArgs } from '../../lib/pr/auto-merge.ts'
import { scriptPath } from '../../lib/commands.ts'
import { makeParent, pathOf } from '../../lib/paths.ts'
import { scriptCommand } from '../../lib/proc.ts'
import { repoQueues } from '../../lib/queue/queue-process.ts'
import { sendNotice } from '../../lib/coordinator/run-notice.ts'
import type { StepContext, StepResult, StepState } from './context.ts'
import { reporter } from './errors.ts'
import { processes } from './queue-turns.ts'
import type { Proc } from './queue-turns.ts'
import { iso, log, oneLine } from './shared.ts'
import type { OtherPr } from './shared.ts'

type Entry = { pid: number; log: string; at: string; end: string | null; announced: boolean }

type BotPrState = { entries: Record<string, Entry> }

// 큐가 실행권을 잡지 못해 아무것도 걸지 않고 끝났을 때 로그에 남는 줄(lib/queue/pr-claim.ts 의 refusal)
const NOT_ADMITTED = /^(QUEUE-DUP|QUEUE-CLAIM-FAIL)\b/m

function stateFile(repo: string): string {
  return join(pathOf('state', repo), 'bot-prs.json')
}

function isEntry(value: unknown): value is Entry {
  return (
    isObject(value) &&
    Number.isInteger(value.pid) &&
    typeof value.log === 'string' &&
    typeof value.at === 'string' &&
    (value.end === null || typeof value.end === 'string') &&
    typeof value.announced === 'boolean'
  )
}

function readState(file: string): BotPrState {
  let parsed: unknown = null
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    // 없거나 깨졌다
  }
  const entries: Record<string, Entry> = {}
  if (isObject(parsed) && isObject(parsed.entries)) for (const [key, entry] of Object.entries(parsed.entries)) if (isEntry(entry)) entries[key] = entry
  return { entries }
}

function writeState(file: string, repo: string, state: BotPrState): void {
  if (!existsSync(file)) makeParent(file, repo)
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(state, null, 1)}\n`)
  renameSync(temporary, file)
}

// 주 Run 에 쓰고 같은 줄을 로그에 쓴다. 쓰지 못하면 false 다
function notify(ctx: StepContext, kind: string, pr: number | null, text: string): boolean {
  log(`${kind} ${pr === null ? '' : `#${pr} `}${text}`)
  try {
    sendNotice(kind, pr, text, ctx.primary, ctx.repo)
    return true
  } catch (e) {
    log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
    return false
  }
}

function running(entry: Entry, list: Proc[]): boolean {
  return list.some((p) => p.pid === entry.pid && p.command.includes('merge-with-finish.'))
}

function readLog(file: string): string | null {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

function launchDetached(argv: string[], cwd: string, fd: number): Promise<{ ok: true; pid: number } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['ignore', fd, fd], detached: true })
    child.once('error', (e) => resolve({ ok: false, error: e.message }))
    child.once('spawn', () => {
      child.unref()
      resolve(child.pid === undefined ? { ok: false, error: 'pid 가 없다' } : { ok: true, pid: child.pid })
    })
  })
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
    const pr = Number(key.slice(0, key.indexOf('@')))
    const reason = text === null ? '로그 없음' : heldReason(text, pr)
    if (reason === null) {
      entry.end = 'merged'
      continue
    }
    if (notify(ctx, 'BOT-PR-HELD', pr, `${reason} log=${entry.log}`)) entry.end = reason
  }
}

// 넣었다는 알림을 보내지 못한 항목을 로그마다 다시 알린다
function announce(ctx: StepContext, state: BotPrState, rows: Map<number, { row: OtherPr; openMin: number }>): void {
  const byLog = new Map<string, string[]>()
  for (const [key, entry] of Object.entries(state.entries)) if (!entry.announced) byLog.set(entry.log, [...(byLog.get(entry.log) ?? []), key])
  for (const [file, keys] of byLog) {
    const names = keys.map((key) => {
      const n = Number(key.slice(0, key.indexOf('@')))
      const found = rows.get(n)
      return found ? `#${n}(${found.row.author}, 열린 지 ${found.openMin}분)` : `#${n}`
    })
    if (notify(ctx, 'BOT-PR-QUEUED', null, `${names.join(' ')} 를 머지 큐에 넣었다. log=${file}`)) for (const key of keys) state.entries[key].announced = true
  }
}

async function botPrStep(ctx: StepContext, others: OtherPr[], state: BotPrState, errors: Set<string>): Promise<void> {
  // 1. 지난 항목
  const matched = others.filter((pr) => ctx.botPrs.some((rule) => matchesRule(pr, rule)) && !ctx.skipPeerPr(pr.number, pr.branch))
  const open = new Set(matched.map((pr) => `${pr.number}@${pr.head}`))
  for (const key of Object.keys(state.entries)) if (!open.has(key)) delete state.entries[key]

  // 2. 끝난 큐
  const listed = processes()
  if (!listed) {
    errors.add('프로세스 목록을 읽지 못했다')
    return
  }
  settle(ctx, state, listed)
  const due = dueBotPrs(matched, ctx.botPrs, Date.now())
  const rows = new Map(due.map((d) => [d.row.number, d]))
  announce(ctx, state, rows)

  // 3. 도는 큐
  const fresh = due.filter((d) => !Object.hasOwn(state.entries, `${d.row.number}@${d.row.head}`))
  if (fresh.length === 0) return
  if (Object.values(state.entries).some((entry) => entry.end === null) || repoQueues(listed, ctx.repo).length > 0) {
    log(`BOT-PR-WAIT ${fresh.map((d) => `#${d.row.number}`).join(' ')} 도는 머지 큐가 끝나기를 기다린다`)
    return
  }

  // 리뷰 설정이 없으면 머지 큐의 검사가 리뷰 조건을 건너뛴다. 자동 머지처럼 리뷰 없는 머지를 막으려고 넣지 않는다
  if (!ctx.autoMerge.review) {
    log(`BOT-PR-WAIT ${fresh.map((d) => `#${d.row.number}`).join(' ')} queue.auto_review 가 없어 넣지 않는다`)
    errors.add('queue.bot_prs 를 쓰려면 queue.auto_review 가 있어야 한다')
    return
  }

  // 4. 띄우기
  const args = ['--repo', ctx.repo, ...(ctx.primary ? ['--run', ctx.primary] : []), '--continue-on-hold']
  if (ctx.primary) for (const arg of sweepArgs(ctx.sweepArgs, ctx.primary) ?? []) args.push('--sweep-arg', arg)
  for (const d of fresh) args.push(`${d.row.number}~`)
  const queueLog = join(pathOf('state', ctx.repo), 'bot-prs', `${iso().replace(/[-:]/g, '').replace(/\.\d+/, '')}.log`)
  makeParent(queueLog, ctx.repo)
  const fd = openSync(queueLog, 'a')
  let launched: Awaited<ReturnType<typeof launchDetached>>
  try {
    launched = await launchDetached(scriptCommand(process.env.MERGE_WITH_FINISH || scriptPath('merge-with-finish'), args), ctx.repo, fd)
  } finally {
    closeSync(fd)
  }
  if (!launched.ok) {
    errors.add(`merge-with-finish 를 띄우지 못했다: ${oneLine(launched.error)}`)
    return
  }
  const at = iso()
  for (const d of fresh) state.entries[`${d.row.number}@${d.row.head}`] = { pid: launched.pid, log: queueLog, at, end: null, announced: false }
  announce(ctx, state, rows)
}

export async function runBotPrs(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  const { prs } = state
  if (!prs.ok || ctx.botPrs.length === 0) return { errors }
  const file = stateFile(ctx.repo)
  const record = readState(file)
  const found = new Set<string>()
  try {
    await botPrStep(ctx, prs.others ?? [], record, found)
  } catch (e) {
    found.add(oneLine(e))
  } finally {
    try {
      writeState(file, ctx.repo, record)
    } catch (e) {
      found.add(`state/bot-prs.json 을 쓰지 못했다: ${oneLine(e)}`)
    }
  }
  report('bot-prs', found.size > 0 ? [...found].join('; ') : null)
  return { errors }
}
