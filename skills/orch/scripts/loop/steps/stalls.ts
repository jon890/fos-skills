// 멈춤 확인: 맡은 Run 마다 그 Run 의 worker-list(shared.ts 머리 주석의 「worker 찾기」 와 같은 조회)에서 살아 있는 dispatch(LIVE_DISPATCH)의 터미널 화면을
//     `orca terminal read --screen` 으로 읽고 core/screen.ts 의 readScreen 으로 판정한다. 등록되지 않은 Run 의 worker 화면은 읽지 않는다.
//     구조화 worker(터미널 handle 이 structworker_ 로 시작하거나 startOptions.mode.mode 가 structured)는 화면이 없어 읽지 않는다.
//     `orca orchestration worker-show` 의 worker.stage 와 worker.lastError 로 판정한다(lib/worker/sessions.ts 의 structuredScreen).
//     한 틱의 화면 읽기와 worker-show 는 최대 4개까지 함께 시작한다. 하나가 끝나면 다음 worker 를 읽는다.
//     상한 뒤의 worker 도 그 틱에서 빠짐없이 읽는다. 자리가 나면 느린 조회가 끝나기를 기다리지 않는다.
//     판정과 알림은 목록 순서를 유지한다. 그 worker 의 조회와 앞선 판정이 끝나면 뒤 조회를 기다리지 않고 판정한다.
//     알림과 "계속 진행해" 보내기는 비동기다. 그 동안 다른 조회는 출력을 받고, 시간 초과는 예정된 시각에 돈다.
//     조회를 끝내지 못한 worker 는 이전 항목을 둔 채 다음 틱에 다시 읽는다.
//     lastError 가 있으면 error 멈춤이고, 한도 문구면 사용 한도다. 움직임 확인에 넘길 화면은 없다. worker-show 를 읽지 못하면 화면을 읽지 못한 것과 같다.
//     저장소에 worker-stalled 핸들러가 있으면 그것이 다시 시도시킬지와 횟수를 정한다(templates/hook.ts, 이유는 docs/features/orch/orch-events/flow.md 의 「멈춘 worker」). 핸들러가 없으면 코어 기본이 돈다:
//     state=error 멈춤마다 pipeline.stall_error_retries(기본 3, 0 이면 끈다)번까지 `orch worker send` 로 「계속 진행해」 를 보낸다(lib/worker/stall-retry.ts).
//     갔는지 모르면(lib/pr/conflicts.ts 의 lostReason) 보낸 것과 같게 본다. worker 가 이어 가고 있을 수 있어 멈췄다고 바로 알리지 않고, 화면이 그대로면 같은 횟수 안에서 다시 시도한다.
//     확실히 보내지 못했거나 상한에 닿았거나 error 가 아닌 멈춤이면 코디네이터에게 알린다. 일시 중지한 worker(lib/worker/pause.ts)에게도 보내지 않고 코디네이터에게 알린다.
//     사용 한도 화면은 stall_ticks 와 무관하게 한도 멈춤마다 WORKER-LIMITED 알림을 한 번 쓰고 state/limit-stops.jsonl 에 한 줄 남긴다. 알림은 사용자에게 묻지 말고
//     `orch worker relaunch --dispatch <id>` 로 다음 제공자에 넘긴 뒤 결과만 알리라고 안내한다(사용자 결정 2026-12-18). 쓸 제공자가 없을 때만 사용자에게 알린다.
//     터미널 worker 와 구조화 worker 의 안내가 같다. 루프는 입력하지 않는다.
//     멈춤은 error(모델 오류로 멈춘 화면)와 idle(입력란이 빈 화면)이다. pipeline.stall_ticks 가 상태마다 기준 틱 수를 정하고, 0 이면 보지 않는다.
//     interrupted(사람이 Esc 로 끊은 화면)는 멈춤이 아니다. 사람이 일부러 멈춘 작업을 핸들러가 다시 돌리지 않게 한다.
//     기본은 error 2, idle 0 이다. idle 은 백그라운드 에이전트를 기다리는 정상 화면과 구분되지 않아 기본으로 끈다.
//     idle 을 켜도 그 dispatch(또는 그 터미널)가 보낸 미답변 질문(질문 확인의 poll 이 본 question, escalation)이 있으면 세지 않는다.
//     일시 중지한 worker 의 idle 은 세지 않는다.
//     화면에 백그라운드 작업 표시(core/screen.ts 의 backgroundWork)가 있는 idle 도 세지 않는다. 그 작업이 끝나면 하네스가 worker 를 깨운다.
//     그 Run 의 질문을 읽지 못한 틱은 질문을 기다리는지 모르므로 idle 항목을 세지도 지우지도 않는다.
//     멈춤 항목: loop.json 의 stalls[<dispatch>] 이다. 칸은 core/loop.schema.ts 의 Stall 이 정한다.
//     한도 알림을 쓰지 못하면 다음 틱에 다시 시도한다. 머신 한도 기록(lib/worker/worker-limited.ts)에 dispatch 를 함께 적어,
//     그 기록이 있는 동안 질문 확인이 이 dispatch 의 Orca 멈춤 경보를 질문에서 뺀다(lib/coordinator/questions.ts 의 「한도에 걸린 dispatch」).
//     사용 한도를 알린 뒤에는 한도가 아닌 화면(작업 중, 유휴, 오류 등)을 볼 때까지 limitedNotified 를 보존한다. 판단하지 못한 화면(unknown)은 회복으로 보지 않는다. 그 뒤 또 한도에 걸리면 다시 알린다. 일반 멈춤이 없으면 state=limited 인 항목으로 기록만 둔다.
//     입력란 아래 상태 줄(경과 시간, 컨텍스트 사용량)은 hash 에 들지 않아 그 줄만 바뀐 화면은 같은 멈춤이다.
//     상태나 터미널이 바뀌면 새 항목이다. 같은 상태에서 hash 만 바뀌면 since 는 두고 ticks 1 로 다시 센다.
//     fired 는 오류 줄 수가 errors 보다 늘 때만 false 로 되돌린다. 코디네이터가 이어 가게 한 worker 가 같은 오류로 다시 끝나면
//     화면에 오류 줄이 늘어 다시 알린다. 창 크기가 바뀌어 오류 줄이 화면 위로 밀려났다 돌아온 화면은 같은 멈춤을 다시 알리지 않는다.
//     처음 본 창보다 크게 늘려 밀려나 있던 오류 줄이 보이면 늘어난 것과 구분하지 못해 다시 알린다.
//     ticks 가 기준에 닿은 틱에 worker-stalled 를 그 Run 으로 낸다.
//     핸들러가 0 으로 끝나면(pass) Run 메시지를 보내지 않고 ticks 를 0 으로 되돌린다. 다시 시도시킨 worker 의 화면이 그대로면 hash 가 같다.
//     그래서 같은 화면이 기준 틱 수만큼 더 이어지면 핸들러를 다시 부른다. 횟수 상한은 핸들러가 since 로 센다.
//     핸들러가 없거나 0 이 아니면(10 은 넘김이다) 그 Run 에 Orca 메시지로 WORKER-STALLED 를 쓰고 fired 를 true 로 둔다. 같은 hash 가 이어지는 동안 다시 내지 않는다.
//     text 는 `<dispatch> <state> <ticks>틱 <terminal>` 이다.
//     작업 중이거나 멈춤이 아니면 항목이 빠진다. 판단하지 못한 화면이면 한도 알림 기록만 남긴다. dispatch 가 끝났거나 등록에서 빠진 Run 의 항목은 결과에서 빠진다.
//     worker-list 를 읽지 못한 Run 의 항목과 화면을 읽지 못한 dispatch 의 항목은 그대로 옮기고, 그 Run 의 errors 의 stalls@<Run> 에 이유를 둔다.
//     같은 틱에 그 Run 의 질문 확인도 실패했으면 stalls@<Run> 은 로그에만 쓰고 비워 둔다. Orca 가 꺼진 틱에 같은 원인으로 두 번 깨우지 않는다.
//     멈춤 확인 전체가 예외로 끝나면 주 Run 의 stalls 키에 이유를 둔다.

import { appendFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { isObject } from "../../core/json.ts"
import { orchWord } from "../../lib/commands.ts"
import { fire } from "../../lib/coordinator/events.ts"
import { defaultBase } from "../../lib/git.ts"
import { orcaJsonAsync } from "../../lib/orca.ts"
import { capRefused } from "../../lib/accounts/codex-cap.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { lostReason } from "../../lib/pr/conflicts.ts"
import { runAsync } from "../../lib/proc.ts"
import type { LimitStop } from "./limit-stops.schema.ts"
import { shQuote } from "../../lib/py.ts"
import { sendNoticeAsync } from "../../lib/coordinator/run-notice.ts"
import { readPause } from "../../lib/worker/pause.ts"
import { retryStalled } from "../../lib/worker/stall-retry.ts"
import { backgroundWork, readScreen, screenLines, screenTail, stallHash } from "../../core/screen.ts"
import { isStructured, limitedScreen, structuredScreen } from "../../lib/worker/sessions.ts"
import { addLimitedDispatch, recordWorkerLimited } from "../../lib/worker/worker-limited.ts"
import { LIVE_DISPATCH } from "../../lib/worker/workers.ts"
import { noteCapRefusal } from "../../worker/send-to-worker.ts"
import type { Context, StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { stallEntries, type Stall, type StallState } from "../../core/loop.schema.ts"
import { iso, log, oneLine, rowsOf } from "./shared.ts"
import type { Lookup, Waiting } from "./shared.ts"

const ORCH_BIN = fileURLToPath(new URL("../../../bin/orch.ts", import.meta.url))

// 한도로 멈춘 dispatch 하나를 limit-stops.jsonl 에 남긴다. 형식은 limit-stops.schema.ts 가 정의한다. 토큰 절약 진단의 「한도 멈춤 뒤 이어 받음」 이 읽는다.
// 쓰기 실패는 LIMIT-STOPS-FAIL 한 줄만 남기고 알림을 막지 않는다
export function recordLimitStop(repo: string, dispatch: string, provider: string | null, now = Date.now()): void {
  try {
    const line: LimitStop = { at: new Date(now).toISOString(), dispatch, provider }
    stateFile(repo, "limit-stops.jsonl").write((path) => appendFileSync(path, `${JSON.stringify(line)}\n`))
  } catch (e) {
    log(`LIMIT-STOPS-FAIL ${oneLine(e)}`)
  }
}

type StatusView = Awaited<ReturnType<typeof orcaJsonAsync<Record<string, unknown>>>>

type LiveWorker = {
  key: string
  row: Record<string, unknown>
  dispatch: string
  terminal: string
  structured: boolean
}

function liveWorkers(run: string, rows: Record<string, unknown>[]): LiveWorker[] {
  const out: LiveWorker[] = []
  for (const row of rows) {
    const dispatch = String(row.dispatchId ?? "")
    const terminal = String(row.agentTerminalHandle ?? "")
    if (!dispatch || !terminal || !LIVE_DISPATCH.has(String(row.dispatchStatus))) continue
    out.push({ key: `${run}\0${dispatch}`, row, dispatch, terminal, structured: isStructured(terminal, row.startOptions) })
  }
  return out
}

// 같은 틱에서 동시에 띄우는 상태 조회. 설정으로 바꾸지 않는다.
const STATUS_READS = 4

async function readOne(worker: LiveWorker): Promise<readonly [string, StatusView]> {
  try {
    const view = worker.structured
      ? await orcaJsonAsync<Record<string, unknown>>(["orchestration", "worker-show", "--dispatch", worker.dispatch])
      : await orcaJsonAsync<Record<string, unknown>>(["terminal", "read", "--terminal", worker.terminal, "--screen"])
    return [worker.key, view] as const
  } catch (error) {
    return [worker.key, { ok: false as const, error: oneLine(error) }] as const
  }
}

// 목록 순서대로 최대 STATUS_READS 개만 진행 중이다. 커서를 조회 전에 올리므로 같은 worker 를 두 번 읽지 않는다.
// 한 조회가 실패하거나 예외를 던져도 그 자리는 다음 worker 를 읽는다. 상한 뒤의 worker 도 그 틱에서 빠지지 않는다.
// next 는 그 자리의 조회가 끝나는 즉시 끝난다. 뒤 조회를 기다리지 않는다. done 은 자리 전부가 끝난 뒤다.
function startReads(workers: LiveWorker[]): { next: () => Promise<readonly [string, StatusView]>; done: Promise<void> } {
  const slots = workers.map(() => {
    let resolve!: (pair: readonly [string, StatusView]) => void
    const promise = new Promise<readonly [string, StatusView]>((done) => {
      resolve = done
    })
    return { promise, resolve }
  })
  let cursor = 0
  const take = async (): Promise<void> => {
    for (;;) {
      const index = cursor
      if (index >= workers.length) return
      cursor += 1
      slots[index].resolve(await readOne(workers[index]))
    }
  }
  const readers = Array.from({ length: Math.min(STATUS_READS, workers.length) }, () => take())
  let nextIndex = 0
  return {
    async next() {
      if (nextIndex >= workers.length) throw new Error(`상태 조회가 남보다 많다: ${workers.length}`)
      const pair = await slots[nextIndex].promise
      nextIndex += 1
      return pair
    },
    done: Promise.all(readers).then(() => undefined),
  }
}

// 머리 주석의 「멈춤 확인」. stalls 는 결과 줄에 담을 값, errors 는 Run 마다 errors 의 stalls@<Run> 에 둘 이유다
async function watchStalls(
  ctx: Context,
  lookup: Lookup,
  previous: Record<string, Stall>,
  waiting: Map<string, Waiting>,
  base: string,
  tails: Map<string, string[]> = new Map(),
  limitedNow: Set<string> = new Set(),
): Promise<{ stalls: Record<string, Stall>; errors: Map<string, string | null> }> {
  const stalls: Record<string, Stall> = {}
  const errors = new Map<string, string | null>()
  const keep = (dispatch: string) => {
    if (previous[dispatch]) stalls[dispatch] = previous[dispatch]
  }
  const planned: { run: string; rows: Record<string, unknown>[]; workers: LiveWorker[] }[] = []
  for (const { run } of lookup.runs) {
    if (!run) continue
    const rows = rowsOf(run, lookup)
    if (!rows.ok) {
      // 읽지 못한 Run 의 멈춤은 그대로 둔다. 다음 틱이 이어서 센다
      for (const [dispatch, entry] of Object.entries(previous)) if (entry.run === run) keep(dispatch)
      errors.set(run, `worker 목록을 읽지 못했다: ${oneLine(rows.error)}`)
      continue
    }
    planned.push({ run, rows: rows.rows, workers: liveWorkers(run, rows.rows) })
  }
  // 목록을 다 모은 뒤에 조회한다. 동시에 4개까지 읽고, 그 조회와 앞 판정이 끝나면 뒤 조회를 기다리지 않고 판정한다.
  const reads = startReads(planned.flatMap((batch) => batch.workers))
  try {
    for (const batch of planned) {
      const { run } = batch
      const failed: string[] = []
      for (const row of batch.rows) {
        const dispatch = String(row.dispatchId ?? "")
        const terminal = String(row.agentTerminalHandle ?? "")
        if (!dispatch || !terminal || !LIVE_DISPATCH.has(String(row.dispatchStatus))) continue
        const pair = await reads.next()
        if (pair[0] !== `${run}\0${dispatch}`) throw new Error(`상태 조회 순서가 어긋났다: ${pair[0]}`)
        const view = pair[1]
        let lines: string[]
        let limited: boolean
        let screen: ReturnType<typeof readScreen>
        if (!view || !view.ok || !isObject(view.data)) {
          keep(dispatch)
          const why = !view ? "조회 결과가 없다" : view.ok ? "결과가 객체가 아니다" : view.error
          failed.push(isStructured(terminal, row.startOptions) ? `${dispatch} worker-show 를 읽지 못했다: ${oneLine(why)}` : `${terminal} 화면을 읽지 못했다: ${oneLine(why)}`)
          continue
        }
        if (isStructured(terminal, row.startOptions)) {
          // 구조화 worker 는 화면이 없다. worker-show 의 단계와 마지막 오류로 판정한다(lib/worker/sessions.ts 의 structuredScreen)
          ;({ lines, limited, screen } = structuredScreen(view.data))
        } else {
          lines = screenLines(view.data)
          // 움직임 확인이 화면이 바뀌었는지 본다. 화면을 두 번 읽지 않으려고 여기서 넘긴다
          tails.set(dispatch, screenTail(lines))
          limited = limitedScreen(lines)
          screen = readScreen(lines)
        }
        if (limited) limitedNow.add(dispatch)
        // 사용 한도는 설정과 관계없이 한도 멈춤마다 한 번 알린다. 한도가 아닌 화면을 확인하면 그 멈춤이 끝난 것이다. 판단하지 못한 화면에서는 기록을 유지한다
        let limitedNotified = previous[dispatch]?.limitedNotified === true && (limited || screen.state === "unknown")
        if (limited && !limitedNotified) {
          const projection = isObject(row.projection) ? row.projection : {}
          const provider = isObject(projection.provider) && typeof projection.provider.id === "string" ? projection.provider.id.trim() : ""
          const text = `사용 한도 ${dispatch} ${terminal}: 사용자에게 묻지 않고 지시서에 재개 절을 쓴 뒤 ${orchWord()} worker relaunch --dispatch ${shQuote(dispatch)} 로 다음 제공자에 넘기고 결과만 알린다. 쓸 제공자가 없다고 거부할 때만 제공자마다 풀리는 시각을 사용자에게 알린다`
          try {
            await sendNoticeAsync("WORKER-LIMITED", null, text, run)
            limitedNotified = true
            recordLimitStop(ctx.repo, dispatch, provider || null)
            if (provider) {
              try {
                recordWorkerLimited(Date.now(), { run, provider, dispatch })
              } catch (error) {
                log(`orch-loop: 사용 한도 확인 기록을 쓰지 못했다: ${oneLine(error)}`)
              }
            }
            log(text)
          } catch (e) {
            log(`orch-loop: 사용 한도 알림을 쓰지 못했다: ${oneLine(e)}`)
          }
        } else if (limited) {
          // dispatch 를 적지 않던 옛 버전에서 이미 알린 worker 도 한도 화면이면 기존 한도 기록에 보충한다
          const projection = isObject(row.projection) ? row.projection : {}
          const provider = isObject(projection.provider) && typeof projection.provider.id === "string" ? projection.provider.id.trim() : ""
          if (provider) {
            try {
              addLimitedDispatch(run, provider, dispatch)
            } catch (error) {
              log(`orch-loop: 사용 한도 기록에 dispatch 를 보충하지 못했다: ${oneLine(error)}`)
            }
          }
        }
        // 판단하지 못한 화면에서는 한도 알림 기록만 둔다.
        if (limited || limitedNotified) {
          stalls[dispatch] = { run, terminal, state: "limited", hash: "", errors: 0, since: iso(), ticks: 0, fired: limitedNotified, limitedNotified }
        }
        if (limited) continue
        if (screen.state !== "error" && screen.state !== "idle") continue
        const state: StallState = screen.state
        const limit = ctx.stallTicks[state]
        if (limit === 0) continue
        if (state === "idle") {
          if (readPause(dispatch)) continue
          const asked = waiting.get(run) ?? null
          // 질문을 읽지 못했으면 질문을 기다리는지 모른다. 세지도 지우지도 않는다
          if (asked === null) {
            keep(dispatch)
            continue
          }
          if (asked.dispatches.has(dispatch) || asked.terminals.has(terminal)) continue
          // 백그라운드 셸이나 모니터를 기다리는 빈 입력란이다. 끝나면 하네스가 턴을 깨운다(core/screen.ts 의 「백그라운드 작업」)
          if (backgroundWork(lines)) continue
        }
        const hash = stallHash(screen)
        const before = previous[dispatch]
        const continued = before && before.state === state && before.terminal === terminal
        // 화면만 바뀐 멈춤(다시 시도한 worker 가 같은 오류로 끝남)은 since 를 두고 새 멈춤으로 센다. 핸들러가 since 로 횟수를 센다.
        // 알린 뒤 다시 알리는 것은 오류 줄 수가 이제까지 본 수보다 늘 때뿐이다. 창 크기가 바뀌어 줄 수가 줄거나 되돌아온 화면은 같은 멈춤이다
        const grew = continued && screen.errors > before.errors
        const entry: Stall = !continued
          ? { run, terminal, state, hash, errors: screen.errors, since: iso(), ticks: 1, fired: false }
          : before.hash === hash
            ? { ...before, run, ticks: before.ticks + 1 }
            : { ...before, run, hash, errors: Math.max(before.errors, screen.errors), ticks: 1, fired: before.fired && !grew }
        stalls[dispatch] = entry
        if (entry.ticks < limit || entry.fired) continue
        const notified = await notifyStall(ctx, run, row, entry, screenTail(lines), base)
        if (notified === true) {
          // 핸들러가 처리했다. 다시 시도한 뒤에도 화면이 그대로면 해시가 같으므로, 처음부터 다시 세 핸들러를 다시 부른다
          entry.ticks = 0
        } else if (notified === false) {
          entry.fired = true
        }
      }
      errors.set(run, failed.length > 0 ? failed.join("; ") : null)
    }
  } finally {
    await reads.done
  }
  return { stalls, errors }
}

// 핸들러가 없을 때의 코어 기본(lib/worker/stall-retry.ts). 다시 진행시켰거나 갔는지 모르면 true 다. 보내지 못하면 알림으로 넘긴다
async function coreRetry(ctx: Context, dispatch: string, entry: Stall, runId: string): Promise<boolean> {
  // 일시 중지한 worker 를 「계속 진행해」 로 다시 움직이지 않는다. 오류는 코디네이터가 본다
  if (readPause(dispatch)) return false
  try {
    return await retryStalled(ctx.repo, { dispatch, state: entry.state, since: entry.since }, ctx.stallErrorRetries, async (id, body) => {
      // 실패하면 받은 글을 그대로 이유로 적으려고 긴 출력으로 부른다. 그 출력은 stderr 에 문맥 줄도 내므로 이유가 든 stdout 을 앞에 둔다.
      // runAsync 라 이 보내기가 이벤트 루프를 점유하지 않는다. 진행 중인 상태 조회는 출력을 받고 시간 초과가 돈다.
      const done = await runAsync([process.execPath, "--disable-warning=ExperimentalWarning", ORCH_BIN, "worker", "send", "--full", "--dispatch", id, "--body", body])
      const lost = lostReason(done)
      if (lost) log(`orch-loop: ${runId} ${id} 에 이어 하라는 말이 갔는지 모른다(${lost}). 화면이 그대로면 다시 시도한다`)
      // 하던 일이 남은 worker 다. 같은 틱의 steps/codex-cap.ts 가 다른 제공자로 바꾼다
      else if (capRefused(done)) noteCapRefusal(id)
      else if (done.code !== 0) throw new Error(`worker send 가 ${done.code} 로 끝났다: ${oneLine(`${done.stdout}\n${done.stderr}`.trim())}`)
    })
  } catch (e) {
    log(`orch-loop: ${runId} ${dispatch} 를 다시 진행시키지 못했다: ${oneLine(e)}`)
    return false
  }
}

// worker-stalled 를 내고, 핸들러가 0 으로 끝나지 않았으면 그 Run 에 Orca 메시지로 WORKER-STALLED 를 쓴다(머리 주석의 「멈춤 확인」).
// 핸들러가 0 으로 끝났으면 true 다
async function notifyStall(ctx: Context, run: string, row: Record<string, unknown>, entry: Stall, lines: string[], base: string): Promise<boolean | null> {
  const dispatch = String(row.dispatchId)
  const resource = isObject(row.resource) ? row.resource : {}
  const id = String(resource.worktreeId ?? "")
  const worktree = id.includes("::") ? id.slice(id.indexOf("::") + 2) : null
  const text = `${dispatch} ${entry.state} ${entry.ticks}틱 ${entry.terminal}`
  log(`WORKER-STALLED ${text}`)
  let handled = false
  try {
    const fired = await fire(
      "worker-stalled",
      {
        worker: { task: row.taskId ?? null, dispatch, terminal: entry.terminal, worktree, spec: null },
        state: entry.state,
        since: entry.since,
        ticks: entry.ticks,
        lines,
      },
      { repo: ctx.repo, base, run },
    )
    // 'none' 은 핸들러가 없다는 뜻이다. 그때만 코어 기본이 다시 진행시킨다
    handled = fired.result === "pass" || (fired.result === "none" && (await coreRetry(ctx, dispatch, entry, run)))
  } catch (e) {
    log(`orch-loop: worker-stalled 를 내지 못했다: ${oneLine(e)}`)
  }
  if (handled) return true
  try {
    await sendNoticeAsync("WORKER-STALLED", null, text, run)
  } catch (e) {
    log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
    entry.fired = false
    return null
  }
  return false
}

export async function checkStalls(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { loaded, lookup, primary } = ctx
  const { waiting } = state
  const { report, errors } = reporter(ctx)
  // 6. 멈춤 확인. Run 마다 그 Run 의 살아 있는 dispatch 화면만 본다. 실패하면 결과에 stalls 를 넣지 않아 부모가 이전 값을 둔다
  const base = defaultBase(ctx.repo) ?? ""
  let stalls: Record<string, Stall> | undefined
  // 움직임 확인(6-1)이 화면이 바뀌었는지 보려고 받는다
  const tails = new Map<string, string[]>()
  const limited = new Set<string>()
  try {
    const watched = await watchStalls(ctx, lookup, stallEntries(loaded?.stalls), waiting, base, tails, limited)
    stalls = watched.stalls
    for (const [run, reason] of watched.errors) {
      // 같은 틱에 그 Run 의 질문 확인도 실패했으면(Orca 꺼짐) 그 알림 하나로 둔다. 질문 확인이 살아난 뒤에도 실패하면 그때 알린다
      if (reason !== null && waiting.get(run) === null) {
        log(`WATCH-ERROR stalls: ${reason}`)
        report("stalls", null, { run })
      } else {
        report("stalls", reason, { run })
      }
    }
    // Run 없는 루프는 위에서 키를 쓰지 않는다. 아래 catch 가 남긴 이유를 지운다
    if (!primary) report("stalls", null)
  } catch (e) {
    // 조용히 멈춤 확인을 잃지 않게 주 Run 에 알린다
    report("stalls", `멈춤 확인을 하지 못했다: ${oneLine(e)}`)
  }
  return { errors, base, ...(stalls ? { stalls } : {}), tails, limited }
}
