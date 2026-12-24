#!/usr/bin/env node
// 에이전트 세션 프로세스, 반복 helper 프로세스, 대화 기록 크기를 조사한다. 읽기 전용이다.
//
// 사용법:
//   survey_sessions.ts [--min-age-hours 24] [--log-age-days 30] [--json] [--json-out FILE]
//                      [--process-json-out FILE]
//
// 종료 코드: 0 조사 완료, 1 --process-json-out 에 쓸 프로세스 목록을 읽지 못함, 2 인자 오류.
// 현재 세션과 그 조상 PID 는 항상 제외 표시한다.
//
// 「워크트리가 사라진 대화 기록」 절은 Claude 기록 폴더(`~/.claude/projects`, `CLAUDE_CONFIG_DIR` 이 있으면 그 `projects`)의
// 하위 폴더 가운데, 안의 `.jsonl` 을 이름순으로 열어 앞 50줄에서 처음 나온 `cwd` 와, 모든 기록에 나온 `cwd` 경로가 이미 없는 폴더를 센다. 하나라도 남아 있거나 읽지 못한 기록이 있으면 세지 않는다.
// `cwd` 를 읽지 못한 폴더는 후보에 넣지 않는다. 경과일은 폴더 안 파일의 가장 늦은 수정 시각으로 잰다.
// 「대화 기록」 절은 폴더를 실제 경로(realpath) 기준으로 합친다. 다른 폴더가 같은 곳을 가리키는 심볼릭 링크면 한 줄로 보이고
// 링크 경로를 줄 끝에 적는다(합치지 않으면 같은 크기가 링크 수만큼 거듭 보인다). `--json` 의 logs 항목에는 링크가 있을 때만 `links` 목록이 붙는다.
// --json-out 은 이 후보를 `delete_sessions.ts` 입력 형식으로 파일에 쓴다. `created` 는 조사 시각(초)이고, 삭제는 이 시각으로 나이를 계산한다.
// --process-json-out 은 에이전트 세션과 반복 helper 를 `end_processes.ts` 입력으로 쓰고(현재 세션과 조상은 뺀다), helper 묶음마다 번호와 PID 를 보인다.
// 묶음 가운데 에이전트 세션이거나 자손에 세션이 있는 것은 묶음 줄에서 빼고 이유를 보인다. 두 번 읽는 사이에 달라져 파일에 쓰지 못한 것도 이유를 보인다.
// 시작 시각과 명령을 함께 적어, 끝내기 직전에 PID 가 다른 프로세스에 다시 쓰였는지 대조한다.

import { writeFileSync } from "node:fs"
import { readArgs, type Entry } from "./cli.ts"
import { isMain, ljust, rjust, runText, write } from "./io.ts"
import { pyHead } from "./kit/py.ts"
import { dumpJson, isDir, osErrorMessage, parsePyFloat, parsePyInt, PyFloat, pyFixed, pyG, pyTime } from "./pylike.ts"
import {
  agentDescendants,
  ancestors,
  claudeProjectsDir,
  dirSizes,
  expandLogDirs,
  findOrphanSessions,
  groupByRealpath,
  groupHelpers,
  HELPER_MIN_COUNT,
  HELPER_PREFIX_LEN,
  human,
  isAgent,
  ORPHAN_EXAMPLES,
  orphanBuckets,
  parseLsofCwd,
  parsePs,
} from "./lib/session_survey.ts"
import { psEnv, readProcesses, type SurveyedProcess } from "./lib/processes.ts"

// 판정 함수는 홈서버 조사와 함께 쓰려고 lib/session_survey.ts 로 옮겼다. 예전 import 를 깨지 않으려고 다시 내보낸다
export {
  ancestors,
  claudeProjectsDir,
  dirSizes,
  findOrphanSessions,
  folderStats,
  groupHelpers,
  human,
  isAgent,
  liveCwd,
  orphanBuckets,
  parseEtime,
  parseLsofCwd,
  parsePs,
  readCwd,
  type Orphan,
  type PsRow,
} from "./lib/session_survey.ts"

const USAGE = `usage: survey_sessions.ts [-h] [--min-age-hours MIN_AGE_HOURS]
                          [--log-age-days LOG_AGE_DAYS] [--json]
                          [--json-out FILE] [--process-json-out FILE]
`

// argparse 가 만든 도움말(80칸)과 같다. 옵션 이름 대신 파일 이름이 .ts 다
const HELP = `${USAGE}
에이전트 세션 프로세스, 반복 helper 프로세스, 대화 기록 크기를 조사한다. 읽기 전용이다.

options:
  -h, --help            show this help message and exit
  --min-age-hours MIN_AGE_HOURS
  --log-age-days LOG_AGE_DAYS
  --json
  --json-out FILE       워크트리가 사라진 대화 기록 후보를 delete_sessions.py 입력으로 쓴다
  --process-json-out FILE
                        에이전트 세션과 반복 helper 를 end_processes.ts 입력으로 쓴다
`

const ENTRY: Entry = {
  prog: "survey_sessions.ts",
  usage: USAGE,
  help: HELP,
  spec: {
    options: [
      { name: "min-age-hours", value: true, float: true },
      { name: "log-age-days", value: true, int: true },
      { name: "json", value: false },
      { name: "json-out", value: true },
      { name: "process-json-out", value: true },
    ],
    positionals: [],
  },
}

const LOG_DIRS = ["~/.claude/projects", "~/.codex/sessions", "~/Library/Application Support/orca/codex-accounts/*/home/sessions"]

const run = (argv: string[], env?: NodeJS.ProcessEnv): string => {
  const done = runText(argv, { timeoutSec: 30, env })
  return done.failure ? "" : done.stdout
}

export function main(argv: string[]): number {
  const args = readArgs(argv, ENTRY)
  if (typeof args === "number") return args
  const minAgeHours = args.options["min-age-hours"] === undefined ? 24 : parsePyFloat(args.options["min-age-hours"] as string)
  const logAgeDays = args.options["log-age-days"] === undefined ? 30 : parsePyInt(args.options["log-age-days"] as string)
  const jsonOut = args.options["json-out"] as string | undefined

  const rows = parsePs(run(["ps", "-axo", "pid=,ppid=,etime=,tty=,rss=,pcpu=,command="], psEnv()))
  const parents = new Map(rows.map((r) => [r.pid, r.ppid]))
  const protectedPids = new Set([...ancestors(process.ppid, parents), process.pid])
  const sessions = rows.filter((r) => isAgent(r.command)).map((r) => ({ ...r }))
  let cwds = new Map<number, string>()
  if (sessions.length) cwds = parseLsofCwd(run(["lsof", "-a", "-p", sessions.map((r) => r.pid).join(","), "-d", "cwd", "-Fpn"]))
  const detailed = sessions.map((r) => ({ ...r, cwd: cwds.get(r.pid) ?? "?", protected: protectedPids.has(r.pid), old: r.hours >= minAgeHours }))
  const helpers = groupHelpers(rows)
  // 다른 폴더가 같은 곳을 가리키는 심볼릭 링크면 한 줄로 합친다. links 는 링크가 있을 때만 낸다
  const logs = groupByRealpath(expandLogDirs(LOG_DIRS)).map(({ dir, links }) => {
    const [total, old] = dirSizes(dir, logAgeDays)
    return { dir, total, older_than_days: old, ...(links.length ? { links } : {}) }
  })

  const projects = claudeProjectsDir()
  const unknownLogs: string[] = []
  const orphans = isDir(projects) ? findOrphanSessions(projects, (path) => unknownLogs.push(path)) : []
  const now = pyTime()
  if (jsonOut) {
    try {
      writeFileSync(jsonOut, dumpJson({ base: projects, created: new PyFloat(now), orphans: orphans.map((o) => ({ ...o, newest_mtime: new PyFloat(o.newest_mtime) })) }))
    } catch (error) {
      write(2, `--json-out 을 쓸 수 없다: ${osErrorMessage(error, jsonOut)}\n`)
      return 2
    }
  }

  const processOut = args.options["process-json-out"] as string | undefined
  let processes: SurveyedProcess[] = []
  const left: { pid: number; command: string; why: string }[] = []
  const held = new Map<number, string>()
  if (processOut) {
    const now = readProcesses()
    if (now === null) {
      write(2, "프로세스 시작 시각을 읽지 못해 --process-json-out 을 쓰지 않는다\n")
      return 1
    }
    const groupOf = new Map(helpers.map((g, i) => [g.command, i + 1]))
    processes = rows.flatMap((r) => {
      const proc = now.get(r.pid)
      const group = groupOf.get(pyHead(r.command, HELPER_PREFIX_LEN)) ?? null
      if (group === null && !isAgent(r.command)) return []
      // 두 번 읽는 사이에 PID 가 다시 쓰였으면 명령이 다르다
      const why = protectedPids.has(r.pid) ? "현재 세션이나 그 조상이다" : proc === undefined ? "조사하는 사이에 끝났다" : proc.command !== r.command ? "조사하는 사이에 명령이 달라졌다" : null
      if (why || !proc) {
        left.push({ pid: r.pid, command: r.command, why: why ?? "" })
        return []
      }
      if (group !== null) {
        const below = agentDescendants(r.pid, rows)
        if (isAgent(r.command)) held.set(r.pid, "에이전트 세션이다")
        else if (below.length) held.set(r.pid, `자손에 에이전트 세션이 있다(PID ${below.join(", ")})`)
      }
      return [{ pid: r.pid, started: proc.started, command: r.command, group }]
    })
    try {
      writeFileSync(processOut, `${dumpJson({ processes })}\n`)
    } catch (error) {
      write(2, `--process-json-out 을 쓸 수 없다: ${osErrorMessage(error, processOut)}\n`)
      return 2
    }
  }

  const excluded = [...left.map((p) => `[목록에서 뺌] PID ${p.pid}  ${p.why}  ${p.command}\n`), ...[...held].map(([pid, why]) => `[묶음에서 뺌] PID ${pid}  ${why}. --pid 로만 고른다\n`)].join("")
  if (args.options.json) {
    if (excluded) write(2, excluded)
    write(1, `${dumpJson({ sessions: detailed.map((r) => ({ ...r, hours: new PyFloat(r.hours), cpu: new PyFloat(r.cpu) })), helpers, logs })}\n`)
    return 0
  }

  write(1, `## 에이전트 세션 ${detailed.length}개 (오래됨 기준 ${pyG(minAgeHours)}시간)\n`)
  write(1, `${rjust("PID", 7)} ${rjust("시간", 7)} ${ljust("TTY", 8)} ${rjust("RSS", 9)} ${rjust("CPU", 5)}  표시   cwd\n`)
  for (const r of [...detailed].sort((a, b) => b.hours - a.hours)) {
    const mark = r.protected ? "현재" : r.old ? "오래됨" : ""
    write(1, `${rjust(String(r.pid), 7)} ${rjust(pyFixed(r.hours, 1), 6)}h ${ljust(r.tty, 8)} ${rjust(human(r.rss_kb * 1024), 9)} ${rjust(pyFixed(r.cpu, 1), 5)}  ${ljust(mark, 5)}  ${r.cwd}\n`)
  }
  write(1, "현재 세션과 조상은 '현재' 로 표시했다. 종료 대상에 넣지 않는다.\n")
  write(1, `\n## 반복 helper 프로세스 (같은 명령줄 ${HELPER_MIN_COUNT}개 이상)\n`)
  for (const g of helpers) write(1, `${rjust(String(g.count), 4)}개 ${rjust(human(g.rss_kb * 1024), 9)}  ${g.command}\n`)
  if (helpers.length === 0) write(1, "없음\n")
  if (processOut)
    for (const i of helpers.keys())
      write(
        1,
        `묶음 ${i + 1}: PID ${processes
          .filter((p) => p.group === i + 1 && !held.has(p.pid))
          .map((p) => p.pid)
          .join(", ")}\n`,
      )
  if (excluded) write(1, excluded)
  write(1, `\n## 대화 기록 (오래된 기준 ${logAgeDays}일)\n`)
  for (const item of logs) {
    const links = item.links ? `  (심볼릭 링크 ${item.links.length}개가 같은 곳을 가리킴, 크기는 한 번만 셌다: ${item.links.join(", ")})` : ""
    write(1, `${rjust(human(item.total), 9)} 중 오래된 것 ${rjust(human(item.older_than_days), 9)}  ${item.dir}${links}\n`)
  }
  if (logs.length === 0) write(1, "없음\n")
  write(1, `\n## 워크트리가 사라진 대화 기록 (${projects})\n`)
  if (orphans.length === 0) write(1, "없음\n")
  else {
    for (const [days, [count, size]] of orphanBuckets(orphans, now)) write(1, `${rjust(String(days), 3)}일 넘은 것 ${rjust(String(count), 5)}개 ${rjust(human(size), 9)}\n`)
    write(1, `전체 ${orphans.length}개 ${rjust(human(orphans.reduce((sum, o) => sum + o.size_bytes, 0)), 9)}. 크기 상위 ${Math.min(ORPHAN_EXAMPLES, orphans.length)}개:\n`)
    for (const o of orphans.slice(0, ORPHAN_EXAMPLES)) write(1, `${rjust(human(o.size_bytes), 9)} ${rjust(pyFixed((now - o.newest_mtime) / 86400, 0), 5)}일 전  ${o.cwd}\n`)
  }
  if (unknownLogs.length) write(1, `확인하지 못함 ${unknownLogs.length}개. 읽지 못한 경로가 있어 후보에서 뺐다:\n${unknownLogs.map((p) => `  ${p}\n`).join("")}`)
  return 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
