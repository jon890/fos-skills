// 상주 루프(orch-loop.ts)의 상태 판정 한 벌이다. 루프 상태 읽기, 생존 판정과 Run 등록을 맡는다.
// 사용처: orch-loop.ts(쓰는 쪽과 --status), orch-doctor.ts(session-resume 의 loop_alive).
// 파일 형식은 core/loop.schema.ts 와 core/loop-runs.schema.ts 가, 자리는 lib/state-layout.ts 가 정한다.
//
//   loop.json            루프 상태. 루프의 부모 프로세스만 쓴다(옆 파일에 쓰고 rename)
//   loop.lock            한 저장소에 루프 하나. orch-loop.ts --foreground 가 쥔다
//   loop-runs.lock       --start 의 등록과 마지막 Run 의 --stop 종료 신호를 직렬화한다(loop/lifecycle.ts 머리 주석의 「등록 잠금」)
//   loop-runs/<Run>.json         루프에 등록된 Run 하나. 아래 「Run 등록」
//
// Run 등록(registerRun, unregisterRun, registeredRuns. Run 규칙은 docs/features/orch/orch-main-coordinator/design.md):
//   루프는 저장소마다 하나이고 여러 Run 을 맡는다. 등록은 Run 마다 파일 하나라 잠금 없이 만들고(옆 파일에 쓰고 rename) 지운다.
//   loop.json 은 루프의 부모만 쓰는 파일이라 다른 프로세스(--start, --stop)가 쓰지 않게 등록을 따로 둔다.
//   이미 등록된 Run 을 다시 등록하면 registered_at 은 그대로 두고 specs_dir 만 바꾼다. 주 Run 의 차례가 바뀌지 않게 하려는 것이다.
//   renew 를 주면 registered_at 을 지금으로 새로 쓴다. 살아 있는 루프 없이 --start 한 세션이 자기 등록이 살아 있음을 알리는 데 쓴다
//   (loop/lifecycle.ts 머리 주석의 「Run」).
//   registeredRuns 는 registered_at 이 이른 순(같으면 Run id 순)이다. 앞이 주 Run 이다. 읽지 못한 파일은 건너뛴다.
//   readRunEntries 는 같은 순서다. 등록 폴더가 없을 때만 빈 목록이고, 폴더나 파일을 읽지 못하면 실패다. 기존 호출자는 registeredRuns 를 그대로 쓴다.
//
// 생존(loopStatus): loop.json 이 있고, pid 가 살아 있고(lib/process.ts 의 alive), alive_at 이 now 에서 max(3 × tick_sec, 120) 초 안이고,
//   그 pid 가 다른 프로그램의 것으로 확인되지 않으면(isStateLoop 이 false 가 아니면) 살아 있다. 죽은 루프의 pid 를 다른 프로세스가 곧바로
//   다시 받으면 alive_at 이 아직 새것이다. ps 로 판정하지 못하면(null) 살아 있다고 본다. 꺼졌다고 잘못 보면 루프가 둘이 될 수 있다.
//   tick_sec 은 loop.json 에 루프가 적은 값이다. last_tick 은 상태 보고용이고 판정에 쓰지 않는다.
//   틱 하나가 길어도(정리의 --wait, 끝난 dispatch 이어 쓰기) 부모가 틱과 따로 alive_at 을 쓰므로 죽은 것으로 보지 않는다.
//   죽은 이유는 `없음`(파일이 없거나 깨졌다), `pid <n> 종료`, `alive_at <시각> 이후 응답 없음`, `pid <n> 를 다른 프로그램이 쓴다`
//   가운데 하나다. 마지막 것은 alive_at 이 새것일 때만 낸다.
//   alive_at 이 새것일 때의 ps 답은 저장소, pid, started_at, alive_at 이 같으면 다시 쓴다. 한 명령이나 한 틱이 loopStatus 를 여러 번 불러도
//   ps 는 한 번이고, 오래 도는 프로세스는 루프가 alive_at 을 새로 쓰면 다시 묻는다. 판정하지 못한 것은 기억하지 않는다.
//   alive_at 이 오래됐을 때와 isStateLoop 을 직접 부르는 곳(종료 신호를 보내는 쪽)은 늘 새로 묻는다. 그사이 루프가 끝났을 수 있다.
//   alive_at 만 오래됐고 pid 가 살아 있는 루프 프로세스(isLoopProcess 가 true 나 null)면 recheck: true 를 붙인다. 잠들었다 깬 macOS 에서는
//   루프의 생존 타이머가 아직 alive_at 을 쓰지 못했을 수 있다. 판정은 동기라 기다리지 않는다. 부르는 쪽(wait-important, doctor)이
//   recheckMs() 를 기다린 뒤 한 번 더 부르고, 그때도 죽었으면 죽음으로 낸다.
//   recheckMs 는 생존 타이머 간격(ORCH_LOOP_ALIVE_SEC, 양수 초, 기본 30. 양수가 아니면 기본값)에 여유(ORCH_LOOP_RECHECK_MARGIN_SEC, 기본 5초)를 더한 값이다.
//   간격은 부르는 쪽의 환경 변수로 읽는다. 루프는 그 값을 loop.json 에 적지 않는다.
//
// 루프 프로세스(isLoopProcess): pid 가 살아 있고 `ps -o command=` 의 명령줄에 orch-loop 가 들어 있으면 true 다.
//   COLUMNS 를 내보낸 셸에서는 ps 가 그 너비로 명령줄을 잘라 살아 있는 루프를 다른 프로그램으로 보므로 지우고 부른다.
//   죽은 루프의 pid 를 다른 프로세스가 다시 받았으면 그 프로세스를 루프로 보지 않는다(false).
//   pid 가 살아 있는데 ps 가 0 이 아닌 코드로 끝나거나 실행되지 않으면 판정할 수 없어 null 이다. 부르는 쪽은 null 을 루프 프로세스로
//   다룬다(잠금을 회수하지 않고, recheck 를 붙인다). 루프가 아니라고 잘못 보면 살아 있는 루프의 잠금을 빼앗아 루프가 둘이 된다.
//   ps 가 실패한 사이 pid 가 죽었으면 false 다.
//   of 로 저장소와 시각(잠금을 만든 시각이나 loop.json 의 started_at)을 주면 pid 를 다시 받은 다른 루프도 제외한다. 다른 저장소의 루프에
//   종료 신호를 보내거나 그 루프 때문에 이 저장소의 잠금이 막히지 않게 하려는 것이다. 아래 둘은 false 다.
//     명령줄의 --repo 가 다른 저장소다. --repo 가 없거나 상대경로이거나 없는 폴더이거나 git 이 저장소를 찾지 못하면 저장소를 알 수 없어 이 이유로 제외하지 않는다
//     프로세스가 그 시각보다 START_SLACK_MS 넘게 늦게 시작했다. 다만 loop.json 의 pid 가 같고 alive_at 이 프로세스의 시작보다 늦으면 그 프로세스가
//       쓴 것이라 루프로 본다. 옛 버전은 자기 pid 의 옛 잠금을 이어받아도 시각을 새로 쓰지 않고, 시계가 앞으로 맞춰지면 시작 시각이 잠금보다 늦어진다
//

import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { runKey } from "../../core/loop.ts"
import type { LoopStatus } from "../../core/loop.ts"
import { parseLoop, type LoopState } from "../../core/loop.schema.ts"
import { parseRunEntry, type RunEntry } from "../../core/loop-runs.schema.ts"
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { makeParent } from "../paths.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { envMs } from "../env.ts"
import { run } from "../proc.ts"
import { alive, PS_ENV, startMs } from "../process.ts"
import { mainCheckout } from "../git.ts"
import { START_SLACK_MS } from "../owner-lock.ts"
import { repoArgOf } from "../queue/queue-process.ts"
import { judgeLoop } from "../../core/loop.ts"
import { liveSetting } from "../folder-paths.ts"

export const DEFAULT_ALIVE_SEC = 30

export function loopFile(repo: string, rootOverride?: string): StateFile {
  return stateFile({ repo, dir: rootOverride }, "loop.json")
}

function runFile(repo: string, run: string, rootOverride?: string): StateFile {
  return stateFile({ repo, dir: rootOverride }, "loop-runs", `${runKey(run)}.json`)
}

function readRunFile(file: string): RunEntry | null {
  try {
    return parseRunEntry(JSON.parse(readFileSync(file, "utf8")))
  } catch {
    return null
  }
}

// 머리 주석의 「Run 등록」. 새로 등록했으면 true, 이미 등록돼 있었으면 false
// at 을 주면 registered_at 을 그 값으로 쓴다. 넘겨받기가 남길 Run 보다 앞에 서려고 쓴다(loop/lifecycle.ts 의 takeOver)
export function registerRun(repo: string, run: string, specsDir: string | null, renew = false, coordinatorTerminal?: string | null, at?: string): boolean {
  return runFile(repo, run).write((file) => {
    const before = readRunFile(file)
    const when = at ?? ((!renew && before?.registered_at) || new Date().toISOString())
    const entry: RunEntry = {
      run,
      specs_dir: specsDir ?? before?.specs_dir ?? null,
      registered_at: when,
      coordinator_terminal: coordinatorTerminal === undefined ? (before?.coordinator_terminal ?? null) : coordinatorTerminal,
    }
    replace(file, `${JSON.stringify(entry)}\n`, repo)
    return before === null
  })
}

// 지웠으면 true, 등록돼 있지 않았으면 false
export function unregisterRun(repo: string, run: string): boolean {
  try {
    runFile(repo, run).read((file) => unlinkSync(file))
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false
    throw e
  }
}

// 파일 이름이 같아도(runKey 가 겹친다) 안의 Run 이 다르면 등록되지 않은 것이다
export function isRegistered(repo: string, run: string, rootOverride?: string): boolean {
  return runFile(repo, run, rootOverride).read(readRunFile)?.run === run
}

function byRegistration(a: RunEntry, b: RunEntry): number {
  return a.registered_at < b.registered_at ? -1 : a.registered_at > b.registered_at ? 1 : a.run < b.run ? -1 : a.run > b.run ? 1 : 0
}

export function registeredRuns(repo: string, rootOverride?: string): RunEntry[] {
  const entries = stateFile({ repo, dir: rootOverride }, "loop-runs").read((dir) => {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return []
    }
    return names
      .filter((name) => name.endsWith(".json"))
      .map((name) => readRunFile(join(dir, name)))
      .filter((e): e is RunEntry => e !== null)
      .map((e) => ({ ...e, specs_dir: e.specs_dir && liveSetting(mainCheckout(repo), e.specs_dir) }))
  })
  return entries.sort(byRegistration)
}

// 등록이 없으면 빈 목록이다. 폴더를 열지 못하거나 등록 파일이 깨졌으면 실패다. 실패를 빈 목록으로 바꾸지 않는다.
export type RunRead = { ok: true; entries: RunEntry[] } | { ok: false }

export function readRunEntries(repo: string, rootOverride?: string): RunRead {
  try {
    const entries = stateFile({ repo, dir: rootOverride }, "loop-runs").read((dir) => {
      let names: string[]
      try {
        names = readdirSync(dir)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
        throw error
      }
      const parsed: RunEntry[] = []
      for (const name of names) {
        if (!name.endsWith(".json")) continue
        const entry = readRunEntry(join(dir, name))
        if (entry === "missing") continue
        if (entry === "bad") throw new Error("등록 파일을 읽지 못했다")
        parsed.push(entry)
      }
      return parsed
    })
    return { ok: true, entries: entries.sort(byRegistration) }
  } catch {
    return { ok: false }
  }
}

// 읽는 사이에 지워진 파일은 등록이 아니다. 깨졌거나 열지 못하면 실패다.
function readRunEntry(file: string): RunEntry | "missing" | "bad" {
  try {
    return parseRunEntry(JSON.parse(readFileSync(file, "utf8"))) ?? "bad"
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "bad"
  }
}

export function lockFile(repo: string): StateFile {
  return stateFile(repo, "loop.lock")
}

// 루프 시작의 등록과 마지막 Run 의 종료 신호를 직렬화하는 잠금(loop/lifecycle.ts 머리 주석의 「등록 잠금」)
export function runsLockFile(repo: string): StateFile {
  return stateFile(repo, "loop-runs.lock")
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
    throw e
  }
}

// 옆 파일에 쓰고 바꾼다. 쓰는 도중에 끊겨도 읽는 쪽이 반쯤 쓴 파일을 보지 않는다.
// 폴더 만들기와 git 무시(makeParent)는 파일이 처음 생길 때만 한다. 생존 타이머가 쓸 때마다 git 을 부르지 않게 한다
function replace(file: string, content: string, repo: string): void {
  if (!existsSync(file)) makeParent(file, repo)
  writeFileAtomic(file, content)
}

export function readLoop(repo: string, rootOverride?: string): LoopState | null {
  const parsed: unknown = loopFile(repo, rootOverride).read((file) => {
    try {
      return JSON.parse(readText(file) ?? "null")
    } catch {
      return null
    }
  })
  return parseLoop(parsed)
}

// loop.json 을 쓴다. 루프의 부모 프로세스만 부른다(머리 주석).
export function writeLoop(repo: string, state: LoopState): void {
  loopFile(repo).write((file) => replace(file, `${JSON.stringify(state, null, 1)}\n`, repo))
}

// 머리 주석의 「루프 프로세스」
export function isLoopProcess(pid: number, of?: LoopOwner): boolean | null {
  if (!alive(pid)) return false
  const timed = of !== undefined && Number.isFinite(of.since)
  const done = run(["ps", ...(timed ? ["-o", "lstart="] : []), "-o", "command=", "-p", String(pid)], { env: { ...PS_ENV, COLUMNS: undefined } })
  if (done.code !== 0) return alive(pid) ? null : false
  const row = timed ? /^\s*(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)/.exec(done.stdout) : null
  const command = row?.[2] ?? done.stdout.trim()
  if (!command.includes("orch-loop")) return false
  if (of === undefined) return true
  if (ofOtherRepo(command, of.repo)) return false
  const started = row && startMs(row[1])
  if (started === null || started <= of.since + START_SLACK_MS) return true
  const state = readLoop(of.repo, of.dir)
  return Number(state?.pid) === pid && Date.parse(state?.alive_at ?? "") >= started
}

// 이 저장소의 루프인지 볼 때 비교할 값. since 는 그 루프가 이미 떠 있던 시각(epoch ms)이고, 모르면 NaN 이다. dir 은 ORCH_DIR 대신 쓸 값이다
export type LoopOwner = { repo: string; since: number; dir?: string }

// main 이 실제 주 checkout 인지. mainCheckout 은 git 이 저장소를 찾지 못하면(워크트리의 .git 만 지워졌거나 git 이 잠깐 실패했을 때) 받은 폴더를 그대로 낸다.
// 주 checkout 의 .git 은 폴더이고 연결된 워크트리의 .git 은 파일이다
const isMain = (main: string): boolean => statSync(join(main, ".git"), { throwIfNoEntry: false })?.isDirectory() ?? false

// 명령줄의 --repo 가 다른 저장소의 것인지. 둘 가운데 하나라도 저장소를 알 수 없으면 false 다
function ofOtherRepo(command: string, repo: string): boolean {
  // 부모가 띄운 루프와 틱은 주 checkout 경로를 그대로 받는다. git 을 부르지 않고 먼저 비교한다
  if (`${command} `.includes(` --repo ${repo} `)) return false
  const named = repoArgOf(command)
  const own = mainCheckout(repo)
  return named !== null && named !== own && isMain(named) && isMain(own)
}

// 명령줄 목록에서 이 저장소의 틱 자식(--tick)을 고른다. 부모가 KILL 로 죽은 뒤 남은 틱을 새 루프가 찾는 데 쓴다. 저장소를 알 수 없는 틱은 뺀다
export function tickPids(list: { pid: number; command: string }[], repo: string): number[] {
  return list
    .filter(({ command }) => command.includes("orch-loop") && / --tick( |$)/.test(command) && (`${command} `.includes(` --repo ${repo} `) || repoArgOf(command) === mainCheckout(repo)))
    .map(({ pid }) => pid)
}

// loop.json 에 적힌 루프가 이 저장소의 살아 있는 루프인지. dir 은 state 를 읽은 rootOverride 다
export function isStateLoop(repo: string, state: LoopState | null, dir?: string): boolean | null {
  return isLoopProcess(Number(state?.pid), { repo, since: Date.parse(state?.started_at ?? ""), dir })
}

// 머리 주석의 「생존」 에서 다시 쓰는 ps 답
const freshVerdicts = new Map<string, boolean>()

function freshStateLoop(repo: string, state: LoopState, dir?: string): boolean | null {
  const key = JSON.stringify([repo, state.pid, state.started_at, state.alive_at])
  const known = freshVerdicts.get(key)
  if (known !== undefined) return known
  const verdict = isStateLoop(repo, state, dir)
  if (verdict !== null) freshVerdicts.set(key, verdict)
  return verdict
}

// 머리 주석의 「생존」. 다시 판정하기 전에 기다릴 ms
export function recheckMs(): number {
  return envMs("ORCH_LOOP_ALIVE_SEC", DEFAULT_ALIVE_SEC) + envMs("ORCH_LOOP_RECHECK_MARGIN_SEC", 5)
}

// 외부 상태는 여기서 읽고, 결과는 값만으로 정한다.
export function loopStatus(repo: string, now: number, rootOverride?: string): LoopStatus {
  const state = readLoop(repo, rootOverride)
  if (state === null || !alive(Number(state.pid))) return judgeLoop(state, now, false)
  const unchecked = judgeLoop(state, now, true)
  if (!unchecked.alive && !unchecked.recheck) return unchecked
  const ask = unchecked.alive ? freshStateLoop : isStateLoop
  return judgeLoop(state, now, true, ask(state.repo || repo, state, rootOverride))
}

export { DEFAULT_TICK_SEC, MIN_DEAD_SEC, runKey } from "../../core/loop.ts"
export type { LoopStatus } from "../../core/loop.ts"

// 느린 틱의 시간 상한(loop/lifecycle.ts 머리 주석의 「틱 자식」). 3 × slow_sec, 적어도 30분. ORCH_SLOW_TICK_LIMIT_SEC 로 바꾼다
export function slowTickLimitMs(slowSec: number): number {
  const given = Number(process.env.ORCH_SLOW_TICK_LIMIT_SEC)
  return (Number.isFinite(given) && given > 0 ? given : Math.max(3 * slowSec, 1800)) * 1000
}
