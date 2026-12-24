#!/usr/bin/env node
// `survey_sessions.ts --process-json-out` 목록 가운데 승인한 프로세스만 SIGTERM 으로 끝낸다. 기본은 dry-run 이다.
//
// 사용법: end_processes.ts PROCESSES_JSON [--pid PID ...] [--group N ...] [--apply]
//
// --pid 는 에이전트 세션이나 helper 하나, --group 은 조사 출력의 `묶음 N` 이다. 하나 이상 준다. 목록에 없는 값이면 입력 오류다.
// 끝내기 직전에 프로세스마다 다시 확인하고, 하나라도 다르면 남기고 이유를 낸다.
//   1. 그 PID 의 시작 시각과 명령이 조사 때와 같다(PID 가 다른 프로세스에 다시 쓰였으면 남긴다)
//   2. 현재 세션이나 그 조상이 아니다
//   3. --group 으로 골랐으면 에이전트 세션이 아니고, 자손에도 에이전트 세션이 없다. 그런 프로세스는 --pid 로만 고른다
// 프로세스 목록을 읽지 못하면 끝내지 않는다. SIGKILL 은 쓰지 않는다.
//
// 종료 코드: 0 실패 없음, 1 실패, 확인하지 못함, 신호 뒤에도 남은 프로세스가 하나라도 있음, 2 입력 오류.

import { readArgs, type Entry } from "./cli.ts"
import { isMain, readInput, rjust, runText, sleep, write } from "./io.ts"
import { agentDescendants, ancestors, isAgent } from "./lib/session_survey.ts"
import { type Proc, readProcesses, type SurveyedProcess } from "./lib/processes.ts"
import { loadJson } from "./pylike.ts"

const USAGE = `usage: end_processes.ts [-h] [--pid PID] [--group N] [--apply] processes_json
`

const HELP = `${USAGE}
\`survey_sessions.ts --process-json-out\` 목록 가운데 승인한 프로세스만 끝낸다. 기본은 dry-run 이다.

positional arguments:
  processes_json

options:
  -h, --help      show this help message and exit
  --pid PID       거듭 주면 모두 고른다
  --group N       거듭 주면 모두 고른다
  --apply
`

const ENTRY: Entry = {
  prog: "end_processes.ts",
  usage: USAGE,
  help: HELP,
  spec: {
    options: [
      { name: "pid", value: true, int: true, append: true },
      { name: "group", value: true, int: true, append: true },
      { name: "apply", value: false },
    ],
    positionals: [{ name: "processes_json", nargs: 1 }],
  },
}

const EXIT_WAIT_SECONDS = 2

const same = (now: Proc | undefined, item: SurveyedProcess): boolean => now !== undefined && now.started === item.started && now.command === item.command

// 끝내면 안 되는 이유. 끝내도 되면 null 이다
export function endProblem(item: SurveyedProcess, now: Map<number, Proc>, byPid: boolean): string | null {
  const current = now.get(item.pid)
  if (current === undefined) return "이미 끝났다"
  if (!same(current, item)) return "조사 때와 다른 프로세스다(시작 시각이나 명령이 다르다)"
  const parents = new Map([...now.values()].map((p) => [p.pid, p.ppid]))
  if (item.pid <= 1 || item.pid === process.pid || ancestors(process.ppid, parents).has(item.pid)) return "현재 세션이나 그 조상이다"
  if (!byPid && isAgent(item.command)) return "에이전트 세션은 --pid 로만 고른다"
  const below = byPid ? [] : agentDescendants(item.pid, [...now.values()])
  if (below.length) return `자손에 에이전트 세션이 있다(PID ${below.join(", ")}). --pid 로만 고른다`
  return null
}

function readItems(text: string): SurveyedProcess[] {
  const items = (loadJson(text) as { processes?: unknown } | null)?.processes
  const good = (i: any) =>
    i && Number.isInteger(i.pid) && typeof i.started === "string" && i.started !== "" && typeof i.command === "string" && i.command !== "" && (i.group === null || Number.isInteger(i.group))
  if (!Array.isArray(items) || !items.every(good)) throw new Error("survey_sessions.ts --process-json-out 형식이 아니다")
  return items
}

export function main(argv: string[]): number {
  const args = readArgs(argv, ENTRY)
  if (typeof args === "number") return args
  const apply = args.options.apply === true
  const pids = new Set(((args.options.pid as string[] | undefined) ?? []).map(Number))
  const groups = new Set(((args.options.group as string[] | undefined) ?? []).map(Number))
  let picked: SurveyedProcess[]
  try {
    const items = readItems(readInput(args.positionals.processes_json as string))
    if (pids.size + groups.size === 0) throw new Error("--pid 나 --group 이 하나 이상 필요하다")
    for (const pid of pids) if (!items.some((i) => i.pid === pid)) throw new Error(`조사 목록에 없는 PID 다: ${pid}`)
    for (const group of groups) if (!items.some((i) => i.group === group)) throw new Error(`조사 목록에 없는 묶음이다: ${group}`)
    picked = items.filter((i) => pids.has(i.pid) || (i.group !== null && groups.has(i.group)))
  } catch (error) {
    write(2, `입력을 읽을 수 없다: ${(error as Error).message}\n`)
    return 2
  }

  write(1, apply ? "## 실행\n" : "## dry-run (변경 없음, 실제 종료는 --apply)\n")
  const line = (status: string, item: SurveyedProcess, detail = "") => write(1, `[${status}] ${rjust(String(item.pid), 7)}  ${detail ? `${detail}  ` : ""}${item.command}\n`)
  let failed = false
  const sent: SurveyedProcess[] = []
  for (const item of picked) {
    // 프로세스마다 신호 직전에 다시 읽는다. 앞 프로세스를 끝내는 동안 PID 가 다시 쓰일 수 있다
    const now = readProcesses()
    if (now === null) {
      line("유지", item, "프로세스 목록을 확인하지 못함")
      failed = true
      continue
    }
    const why = endProblem(item, now, pids.has(item.pid))
    if (why) {
      line("유지", item, why)
      continue
    }
    if (!apply) {
      line("종료 예정", item)
      continue
    }
    const done = runText(["kill", "-TERM", String(item.pid)], { timeoutSec: 10, closeStdin: true })
    if (done.failure || done.code !== 0) {
      line("실패", item, done.message || done.stderr.trim())
      failed = true
      continue
    }
    line("종료 신호", item)
    sent.push(item)
  }
  if (sent.length) {
    sleep(EXIT_WAIT_SECONDS)
    const now = readProcesses()
    if (now === null) {
      write(1, "\n신호 뒤 남은 프로세스를 확인하지 못함\n")
      return 1
    }
    const left = sent.filter((i) => same(now.get(i.pid), i))
    const known = new Set(picked.map((i) => `${i.pid} ${i.started}`))
    const commands = new Set(sent.map((i) => i.command))
    const again = [...now.values()].filter((p) => commands.has(p.command) && !known.has(`${p.pid} ${p.started}`))
    write(1, `\n신호 보냄 ${sent.length}개, 아직 남음 ${left.length}개, 같은 명령의 다른 프로세스 ${again.length}개(조사 뒤 떴거나 고르지 않은 것)\n`)
    if (left.length) failed = true
  }
  return failed ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
