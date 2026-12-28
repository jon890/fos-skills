#!/usr/bin/env node
// 저장소의 node 테스트와 tsc 타입 검사를 함께 돌고 결과를 파일에 남긴다.
//
// 왜 필요한가:
//   node 테스트와 tsc 를 명령 하나로 돈다. 묶음 목록과 TypeScript 버전의 원본이다. CI 와 로컬 검증은 테스트와 tsc 를
//   이 명령 하나로 돈다(`claude plugin test .` 는 따로 부른다).
//   결과 폴더에 요약을 남기므로 백그라운드로 띄우고 --wait 로 끝 줄을 나눠 기다릴 수 있다.
//
// 묶음 (인자가 없을 때)
//   git 이 추적하거나 무시하지 않는 파일 가운데 *.spec.ts 를 `node --test` 한 번으로 돌고, tsc 도 함께 돈다.
//   테스트는 tests/ 폴더 아래에 두어도, 스크립트 옆에 두어도 모은다. 판정은 test-select.ts 의 TEST_FILE 이 소유한다.
//   node 테스트와 그 자식 프로세스는 실행별 임시 홈을 쓰고, 실행한 세션의 ORCA, ORCA_*, ORCH_* 변수와 에이전트 설정 폴더 변수를 받지 않는다(testEnv).
//   실행 전후 원래 홈 보드의 내용이나 수정 시각이 달라지면 한 줄로 알리되 실패로 세지 않는다. 다른 세션이 고친 경우가 흔하다.
//   인자를 주면 그 파일이나 glob, 폴더만 돈다(tsc 는 돌지 않는다). 폴더는 그 아래 *.spec.ts, 나머지는 node 파일이다.
//   이름에 `[`, `*`, `?` 가 들어도 그 파일이나 폴더가 실제로 있으면 glob 으로 읽지 않는다.
//   --tsc-only 는 반대로 tsc 만 돌고 테스트는 돌지 않는다. 타입만 확인할 때 쓴다. tsc 줄과 종료 코드는 전체 실행의 tsc 단계와 같다.
//   --shard I/N 은 node 파일을 파일별 시간 합이 고르게 N 개로 나눠 I 번째(1부터)만 돈다. tsc 는 돌지 않는다(CI 는 --tsc-only 를 따로 돈다).
//   시간은 test-runner/shard-times.json 에서 읽고, 나누는 규칙과 기록 없는 파일의 처리는 test-runner/shard-times.ts 가 소유한다.
//   인자 없는 실행, --shard, --changed(--list 제외)는 표에 없는 테스트가 많으면 표를 다시 쓰는 명령을 한 줄로 알린다. 종료 코드는 그대로다.
//   이름순으로 번갈아 나누던 때는 2개 갈래의 파일 시간 합이 282초 벌어졌다(2026-12-14 CI 기록).
//   --changed 는 기준(--base, 기본 origin/main)과 갈라진 곳부터 바뀐 파일이 영향을 주는 테스트만 고른다. 고르는 규칙은 test-select.ts 가 소유한다.
//   많이 골랐거나 부하가 높으면 직접 관련 테스트와 타입 검사부터 돈다. --changed-all 은 고른 검사를 모두 돈다.
//   실행 설정이 바뀌었으면 부하와 관계없이 타입 검사, 직접 관련 테스트, 영역마다의 대표 테스트만 돌고 전체는 CI 에 맡긴다(스펙 DECISION4).
//   첫 줄에 `골라 돌리기: ...` 를 쓴다. `.claude-plugin/` 이나 SKILL.md, hooks 모듈이 불러오는 파일이 바뀌었으면
//   `claude plugin test .` 도 같은 결과 폴더에서 `plugin test` 줄로 돈다. 고른 것이 없으면 「CI 에 맡긴다」 를 쓰고 0 이다.
//   전체, 플러그인 테스트, 고른 파일이 많을 때는 HEAVY_SLOT_HELD 가 없으면 `orch slot heavy -- node run-tests.ts --with-tsc ... <고른 파일>` 로
//   스스로 다시 띄운다. 다시 띄운 실행은 고른 목록을 인자로 받아 기준 브랜치 없이 돈다. 대기열이 원격 임시 폴더(커밋 없는 새 git 저장소)로 보내도 같은 것을 돈다.
//   먼저 돌리는 테스트는 한 파일씩 실행한다.
//   플러그인 검사가 들었거나 --local 을 주면 대기열에 HEAVY_LOCAL=1 을 넘겨 원격 인스턴스로 보내지 않고 이 맥에서 돈다.
//   --with-tsc, --with-plugin 은 파일 인자 실행에 tsc 와 플러그인 테스트를 더한다. 이 다시 띄우기가 쓴다.
//   --list 는 돌지 않고 고른 목록만 낸다(대기열도 거치지 않는다).
//
// 시작 검사 (--wait 는 하지 않는다):
//   변경 이력 조각(<스킬 폴더>/changes/*.md)의 형식을 scripts/release/skill_changes.ts 의 checkChanges 로 먼저 보고, 틀리면 테스트를 돌지 않고 1 이다.
//   조각 160자 초과 같은 실수가 긴 테스트 끝의 skill-changes.spec.ts 실패로 늦게 드러나지 않게 하려는 것이다.
//   githooks/ 를 둔 저장소인데 .git/hooks 에 그 훅이 걸려 있지 않으면 githooks/install.ts 를 돌라는 한 줄을 표준 오류에 내고 계속 돈다.
//
// 로컬 기록:
//   인자 없는 전체 실행(--shard, --changed, 파일 인자 없음)을 저장소 루트에서 돌면, 시작할 때 `orch test-times record --probe` 로 맥 상태를 재 두고
//   끝 줄을 쓴 뒤 `orch test-times record --source local --summary <요약> --machine <JSON>` 으로 기록에 더한다(docs/features/repo/test-speed/design.md 「기록 줄」).
//   끝난 뒤에 재면 방금 끝난 테스트 부하가 섞여 시작할 때 잰다. 이 실행기는 orch 를 import 하지 않는다.
//   RUN_TESTS_NO_RECORD=1 이면 기록하지 않는다. orch 가 없거나 실패해도 테스트 결과와 종료 코드는 그대로다
//
// Node 컴파일 캐시:
//   NODE_COMPILE_CACHE 가 없으면 node 단계에 `<실행 폴더>/node_modules/.cache/node-compile-cache` 를 준다(ADR-025).
//   checkout 마다 따로 두어 워크트리와 함께 지워지게 한다. 시작할 때 항목 수가 COMPILE_CACHE_MAX_ENTRIES 를 넘으면 폴더를 비운다.
//
// tsc:
//   node 는 타입을 지우기만 해서 잘못된 속성 접근이 실행 때까지 드러나지 않는다. 루트 package.json 에는 스크립트가 실행할 때 쓰는
//   의존만 두고 검사에만 쓰는 TypeScript 는 넣지 않으므로 TypeScript 는 저장소 밖 사용자 캐시 폴더에 설치한다.
//   버전은 TYPESCRIPT, NODE_TYPES 상수가 소유하고, 폴더는 FOS_TSC_DIR 로 바꾼다.
//   저장소 루트의 의존(zod, 루트 package.json)은 저장소 안 node_modules 에 둔다. tsc 는 moduleResolution 이 bundler 라 그것을 찾는다.
//
// 의존 설치 확인:
//   저장소 루트(지금 폴더)에 package-lock.json 이 있으면 node_modules/.package-lock.json 의 각 패키지 version 이 lock 과 같은지 본다.
//   워크트리는 주 checkout 아래에 만들어져 설치가 없으면 Node 가 주 checkout 의 node_modules 를 찾으므로, 있는지가 아니라
//   lock 과 맞는지를 본다. 다르면 아무것도 돌지 않고 표준 출력에 `결과: 테스트를 돌지 않았다` 줄을 내고 2 다. --wait 는 확인하지 않는다.
//
// 사용법 (cwd: 저장소 루트)
//   node scripts/run-tests.ts                              모든 묶음과 tsc 를 전경으로 돌린다
//   node scripts/run-tests.ts skills/orch/tests/a.spec.ts  주어진 파일이나 glob, 폴더만 돌린다
//   node scripts/run-tests.ts --tsc-only                  tsc 타입 검사만 돌린다(테스트 없음, 파일 인자와 함께 쓰지 않는다)
//   node scripts/run-tests.ts --shard 1/2                  묶음을 시간 합이 고르게 둘로 나눈 첫째 몫을 돌린다
//   node scripts/run-tests.ts --changed                    바뀐 파일이 영향을 주는 테스트만 돌린다(worker 검증)
//   node scripts/run-tests.ts --changed --list             고른 목록만 낸다
//   node scripts/run-tests.ts --background                 띄우고 결과 폴더를 출력한 뒤 바로 끝난다
//   node scripts/run-tests.ts --wait "$DIR"                결과 폴더의 끝 줄을 기다린다
//
// 옵션
//   --concurrency N   node --test 의 동시 파일 수 (기본 CPU 수, 최대 8)
//                     CI 밖에서 CPU 하나당 1분 평균 부하가 1 이상이면 기본 동시 수를 최대 2로 낮춘다
//   --timeout SEC     node 테스트 하나의 제한(--test-timeout), node 단계의 무진행 감시, tsc 의 제한 (기본 600). 넘으면 그 프로세스 그룹을 통째로 끝내고 실패로 센다.
//                     node 단계는 파일 완료 보고가 SEC 초 동안 없을 때 끊고, 보고가 없는 파일을 모두 시간 초과로 센다
//   --tsc-only        tsc 만 돈다. 파일 인자와 함께 줄 수 없다(2)
//   --shard I/N       node 파일의 I 번째 몫만 돈다(1 <= I <= N). tsc 는 돌지 않는다. --tsc-only 와 함께 줄 수 없다(2)
//   --changed         바뀐 파일이 영향을 주는 테스트만 돈다. 파일 인자, --tsc-only, --shard 와 함께 쓰지 않는다(2)
//   --base REF        --changed 의 기준 (기본 origin/main). 찾지 못하면 2
//   --list            --changed 와 함께 고른 목록만 낸다
//   --changed-all     부하와 목록 크기에 관계없이 --changed 로 고른 검사를 모두 돈다
//   --local           --changed 가 대기열을 거쳐도 원격 인스턴스로 보내지 않는다. 이 맥의 시간이나 캐시를 재는 검증에 쓴다
//   --with-tsc        파일 인자 실행에 tsc 를 더한다. --changed, --tsc-only, --shard 와 함께 쓰지 않는다(2). 준 파일이 없으면 2
//   --with-plugin     파일 인자 실행에 `claude plugin test .` 를 더한다. --with-tsc 와 같은 제약이다
//   --record-on-process 허용 목록 밖 테스트의 자식 프로세스 호출을 결과 폴더의 no-process.jsonl 에 기록만 한다. 기본은 호출을 막고 실패시킨다.
//   --fail-on-process   기본 동작인 차단을 명시한다.
//   --out DIR         결과 폴더 (기본: 임시 폴더 아래 새 폴더)
//   --max-wait SEC    --wait 가 기다릴 최대 시간 (기본 540, Bash 도구의 600초 안)
//
// 원격에서 돌 때(HEAVY_SLOT_HELD=remote):
//   결과 폴더는 원격 임시 폴더와 함께 지워지고 맥에서 열 수 없다. 실패가 있으면 끝 줄 앞에 실패한 단계 로그의 실패 부분을
//   `원격 로그 <파일>:` 머리 아래 표준 출력으로 낸다. node.log 는 spec 출력의 `✖ failing tests:` 부터, 없으면 끝부분이다.
//   로그마다 끝 REMOTE_LOG_LINES 줄까지만 낸다.
//
// CI 에서 돌 때(GITHUB_ACTIONS=true):
//   실패가 있으면 끝 줄 앞에 실패한 테스트 이름과 오류를 `실패 로그 <파일>:` 머리 아래 표준 출력으로 낸다. `orch ci log` 가 이것을 읽는다.
//   고르는 부분과 상한은 test-runner/ci-failure-log.ts 가 소유한다. 로컬 실행은 로그 경로만 낸다.
//
// 결과 폴더에는 단계별 로그와 summary.txt 를 쓴다. summary.txt 는 node 파일과 tsc 가 끝날 때마다
// 한 줄씩 늘고(`통과 <이름> <초>s`, `실패 <이름> <초>s (<이유>) 로그: <로그>`), 모두 끝나면
// `결과: 통과 P, 실패 F, 전체 T, 걸린 시간 Ss` 끝 줄을 쓴다. --shard 로 돌았으면 끝 줄 뒤에 `, shard I/N` 을 붙인다.
//
// 종료 코드
//   0  모두 통과했다 (--background 는 띄우는 데 성공했다). --changed 가 고른 것이 없으면 「CI 에 맡긴다」 줄과 함께 0 이다
//   1  실패한 것이 있다. 시작 검사에서 변경 이력 조각 형식이 틀렸다
//   2  실행하지 못했다. 인자 오류, 대상 없음(준 인자 가운데 하나라도 테스트 파일을 찾지 못한 경우 포함), 인자 없이 git 저장소 밖, 결과 폴더 없음, 실행기가 끝 줄 없이 멈췄다,
//      SIGINT·SIGTERM 으로 중단됐다, 하나도 돌지 않았다,
//      의존 설치가 package-lock.json 과 다르다(표준 출력에 `결과: 테스트를 돌지 않았다` 줄을 낸다. 저장소 루트에서 npm ci --ignore-scripts),
//      --changed 의 기준을 찾지 못했다, 대기열을 거쳐야 하는데 orch 가 없다
//   그 밖  --changed 가 대기열로 다시 띄운 실행의 종료 코드를 그대로 낸다
//   3  --wait 가 최대 시간까지 끝 줄을 보지 못했다. 같은 명령으로 다시 기다린다

import { spawn, type ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, closeSync, existsSync, globSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { availableParallelism, homedir, loadavg, tmpdir } from "node:os"
import { basename, dirname, join, normalize, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { isMain } from "../modules/kit/is-main.ts"
import { spawnSync } from "./lib/spawn.ts"
import { ciFailureLog, logArtifact } from "./test-runner/ci-failure-log.ts"
import { loadShardTimes, splitByTime, staleNotice, type Times } from "./test-runner/shard-times.ts"
import { headline, needsHeavy, selectInRepo, TEST_FILE, type Selection } from "./test-runner/test-select.ts"
import { workFolderName } from "../skills/orch/scripts/lib/work-folder.ts"

// tsc 단계의 버전. 범위(@24)로 두면 로컬 캐시와 CI 가 어긋난다. 올릴 때는 이 두 값만 고친다.
export const TYPESCRIPT = "typescript@5.9.3"
export const NODE_TYPES = "@types/node@24.19.2"
export const END_PREFIX = "결과: "
const SUMMARY = "summary.txt"
const PROCESS_REPORT = "no-process.jsonl"
export const REMOTE_LOG_LINES = 400
const PID_FILE = "runner.pid"
const PROCESS_GUARD = new URL("./test-runner/no-process-preload.ts", import.meta.url).href
const REPORTER = fileURLToPath(new URL("./test-runner/run-tests-reporter.ts", import.meta.url))
// Node 컴파일 캐시 항목 수의 상한. 항목은 하나에 평균 10KB 쯤이라 상한까지 차도 200MB 안이다.
// 같은 checkout 에서 테스트 30개를 다시 돌릴 때마다 임시 폴더 스크립트의 항목이 554개 늘었다(2026-12-13 실측).
export const COMPILE_CACHE_MAX_ENTRIES = 20000

// 띄운 단계들. 신호나 예외로 끝날 때 그룹을 모두 정리한다.
const running = new Set<ChildProcess>()

export type Shard = { index: number; count: number }
type Options = {
  concurrency: number
  concurrencyGiven?: boolean
  timeout: number
  out?: string
  maxWait: number
  background: boolean
  tscOnly: boolean
  shard?: Shard
  wait?: string
  changed: boolean
  changedAll: boolean
  base: string
  list: boolean
  withTsc: boolean
  withPlugin: boolean
  local: boolean
  failOnProcess: boolean
  patterns: string[]
  // 로컬 기록을 남길 실행인가(머리 주석의 「로컬 기록」). main 이 정한다
  record?: boolean
}
export type Targets = { node: string[]; tsc: boolean; plugin?: boolean }
const DEFAULT_BASE = "origin/main"

export function parseArgs(argv: string[], parallelism = availableParallelism()): Options {
  const opts: Options = {
    concurrency: Math.min(8, parallelism),
    timeout: 600,
    maxWait: 540,
    background: false,
    tscOnly: false,
    changed: false,
    changedAll: false,
    base: DEFAULT_BASE,
    list: false,
    withTsc: false,
    withPlugin: false,
    local: false,
    failOnProcess: true,
    patterns: [],
  }
  let baseGiven = false
  const value = (i: number, name: string) => {
    if (i >= argv.length) throw new Error(`${name} 에 값이 없다`)
    return argv[i]
  }
  const positive = (text: string, name: string) => {
    const n = Number(text)
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} 는 양의 정수여야 한다: ${text}`)
    return n
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--concurrency") {
      opts.concurrency = positive(value(++i, arg), arg)
      opts.concurrencyGiven = true
    } else if (arg === "--timeout") opts.timeout = positive(value(++i, arg), arg)
    else if (arg === "--max-wait") opts.maxWait = positive(value(++i, arg), arg)
    else if (arg === "--out") opts.out = value(++i, arg)
    else if (arg === "--wait") opts.wait = value(++i, arg)
    else if (arg === "--background") opts.background = true
    else if (arg === "--tsc-only") opts.tscOnly = true
    else if (arg === "--shard") opts.shard = parseShard(value(++i, arg))
    else if (arg === "--changed") opts.changed = true
    else if (arg === "--changed-all") opts.changedAll = true
    else if (arg === "--list") opts.list = true
    else if (arg === "--with-tsc") opts.withTsc = true
    else if (arg === "--with-plugin") opts.withPlugin = true
    else if (arg === "--local") opts.local = true
    else if (arg === "--fail-on-process") opts.failOnProcess = true
    else if (arg === "--record-on-process") opts.failOnProcess = false
    else if (arg === "--base") {
      opts.base = value(++i, arg)
      baseGiven = true
    } else if (arg.startsWith("-")) throw new Error(`모르는 옵션: ${arg}`)
    else opts.patterns.push(arg)
  }
  if (opts.tscOnly && opts.patterns.length) throw new Error(`--tsc-only 는 파일 인자와 함께 쓰지 않는다: ${opts.patterns.join(" ")}`)
  if (opts.tscOnly && opts.shard) throw new Error("--tsc-only 는 --shard 와 함께 쓰지 않는다")
  if (!opts.changed && (baseGiven || opts.list || opts.changedAll || opts.local)) throw new Error("--base, --list, --changed-all, --local 은 --changed 와 함께 쓴다")
  if (opts.list && opts.background) throw new Error("--list 는 --background 와 함께 쓰지 않는다")
  if (opts.changed && (opts.patterns.length || opts.tscOnly || opts.shard)) throw new Error("--changed 는 파일 인자, --tsc-only, --shard 와 함께 쓰지 않는다")
  if ((opts.withTsc || opts.withPlugin) && (opts.changed || opts.tscOnly || opts.shard)) throw new Error("--with-tsc 와 --with-plugin 은 --changed, --tsc-only, --shard 와 함께 쓰지 않는다")
  return opts
}

function parseShard(text: string): Shard {
  const m = /^(\d+)\/(\d+)$/.exec(text)
  const index = m ? Number(m[1]) : NaN
  const count = m ? Number(m[2]) : NaN
  if (!(index >= 1 && index <= count)) throw new Error(`--shard 는 I/N 꼴이고 1 <= I <= N 이어야 한다: ${text}`)
  return { index, count }
}

// 파일별 시간 합이 고르게 나눈 I 번째 몫(test-runner/shard-times.ts). tsc 는 어느 shard 도 돌지 않는다
export function pickShard(targets: Targets, shard?: Shard, times: Times = {}): Targets {
  if (!shard) return targets
  return { node: splitByTime(targets.node, times, shard.count)[shard.index - 1], tsc: false }
}

function clean(path: string) {
  const p = normalize(path)
  return p.length > 1 ? p.replace(/\/+$/, "") : p
}

function isDir(path: string) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

// 인자 없이 부르면 git 의 파일 목록에서 묶음을 찾는다. git 저장소 밖이면 null.
export function discover(cwd: string): Targets | null {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd, encoding: "utf8" })
  if (listed.error || listed.status !== 0) return null
  const node = new Set<string>()
  for (const file of listed.stdout.split("\0")) {
    // --cached 는 지웠지만 커밋하지 않은 파일도 낸다.
    if (!file || !existsSync(join(cwd, file))) continue
    if (TEST_FILE.test(file)) node.add(file)
  }
  return { node: [...node].sort(), tsc: true }
}

// 인자를 주면 파일 시스템에서 푼다. git 은 필요 없다.
// 그 이름의 파일이나 폴더가 실제로 있으면(`app/[id]/page.spec.ts`) 그것을 쓰고, 없을 때만 glob 으로 읽는다.
export function expand(patterns: string[], cwd: string): Targets {
  const node = new Set<string>()
  for (const pattern of patterns) {
    const found = existsSync(resolve(cwd, pattern)) ? [pattern] : /[*?[]/.test(pattern) ? globSync(pattern, { cwd }) : []
    for (const raw of found) {
      const item = clean(raw)
      const full = resolve(cwd, item)
      if (isDir(full)) for (const file of globSync("**/*.spec.ts", { cwd: full })) node.add(join(item, file))
      else node.add(item)
    }
  }
  return { node: [...node].sort(), tsc: false }
}

function childEnv(extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env, ...extra }
  // 물려받은 NODE_TEST_CONTEXT 가 있으면 node --test 가 reporter 출력을 내지 않는다. 테스트 안에서 불려도 돌게 지운다.
  delete env.NODE_TEST_CONTEXT
  return env
}

// node --test 에 넘기는 환경. 실행한 세션의 Orca, orch 변수(ORCA, ORCA_*, ORCH_*)와 대기열 지시(HEAVY_LOCAL)를 모두 빼고 등록 저장소 목록을 비운다.
// 이 값이 남으면 orch 의 run-current 조회가 `orca terminal list` 로 핸들을 먼저 확인해 가짜 orca 를 한 번 더 부르거나,
// ORCH_DIR 같은 값이 테스트를 이 맥의 실제 orch 폴더로 보낸다. Orca 터미널, 상주 루프, CI 에서 돈 테스트 환경이 같아진다.
// 에이전트 설정 폴더(CLAUDE_CONFIG_DIR, CODEX_HOME, GROK_HOME)도 뺀다. 남으면 임시 홈을 줘도 테스트가 이 맥의 실제 대화 기록을 읽는다.
// 상주 루프 테스트가 기록 6.7GB 를 읽어 파일 하나에 25분 넘게 걸린 적이 있다(실측 2026-12-25, 빼면 16초).
// 이 값이 필요한 테스트는 스스로 넣는다.
export const SESSION_ENV = /^(ORCA|ORCA_.*|ORCH_.*|HEAVY_LOCAL|CLAUDE_CONFIG_DIR|CODEX_HOME|GROK_HOME)$/

export function testEnv(base: Record<string, string | undefined>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(base)) if (!SESSION_ENV.test(key)) env[key] = value
  env.ORCH_DASHBOARD_REPOS = ""
  return env
}

export function nodeTestEnv(base: Record<string, string | undefined>, home: string, files: string[]): Record<string, string | undefined> {
  return testEnv({ ...base, HOME: home, USERPROFILE: home, RUN_TESTS_FILES: JSON.stringify(files) })
}

function cacheHome() {
  return process.env.XDG_CACHE_HOME || join(homedir(), ".cache")
}

// Node 컴파일 캐시는 checkout 마다 그 안의 node_modules/.cache 에 둔다.
// Node 는 항목 이름을 "파일의 절대 경로" 로 만들고(src/compile_cache.cc 의 GetCacheKey) 항목을 지우지 않는다.
// 머신에 한 폴더를 두면 워크트리 경로마다, 테스트가 임시 폴더에 만든 스크립트마다 항목이 끝없이 쌓인다.
// checkout 안에 두면 워크트리를 지울 때 함께 지워진다. NODE_COMPILE_CACHE 를 받았으면 그 값을 그대로 쓴다.
export function compileCacheDir(cwd: string) {
  return join(cwd, "node_modules", ".cache", "node-compile-cache")
}

export function compileCacheEnv(cwd: string, env: Record<string, string | undefined>): Record<string, string> {
  return env.NODE_COMPILE_CACHE ? {} : { NODE_COMPILE_CACHE: compileCacheDir(cwd) }
}

// 오래 사는 checkout(주 checkout)에서는 테스트가 임시 폴더에 만든 스크립트의 항목이 실행마다 는다.
// 항목 수가 상한을 넘으면 캐시 폴더를 통째로 비운다. 다음 실행 한 번이 캐시를 다시 만든다.
// Node 는 읽기만 한 항목의 수정 시각을 바꾸지 않아 오래된 항목만 골라 지우는 기준을 만들 수 없다.
export function countCompileCacheEntries(dir: string): number {
  let count = 0
  let tags: string[]
  try {
    tags = readdirSync(dir)
  } catch {
    return 0
  }
  for (const tag of tags) {
    try {
      count += readdirSync(join(dir, tag)).length
    } catch {
      // 폴더가 아닌 것은 세지 않는다.
    }
  }
  return count
}

export function shouldResetCompileCache(entries: number, max = COMPILE_CACHE_MAX_ENTRIES) {
  return entries > max
}

export function trimCompileCache(dir: string, max = COMPILE_CACHE_MAX_ENTRIES): { entries: number; reset: boolean } {
  const entries = countCompileCacheEntries(dir)
  const reset = shouldResetCompileCache(entries, max)
  if (reset) rmSync(dir, { recursive: true, force: true })
  return { entries, reset }
}

export function boardSnapshot(file: string): string | undefined {
  try {
    const { mtimeNs } = statSync(file, { bigint: true })
    return `${mtimeNs}:${createHash("sha256").update(readFileSync(file)).digest("hex")}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

function killGroup(child: ChildProcess) {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL")
  } catch {
    // 이미 끝난 그룹이다.
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

type Exit = { code: number | null; signal: NodeJS.Signals | null; error?: NodeJS.ErrnoException; timedOut: boolean }
type Runner = { launch: typeof spawn; cwd: string; out: string; timeout: number; running: Set<ChildProcess>; record: (ok: boolean, name: string, seconds: number, why?: string, log?: string) => void }

// 새 세션으로 띄우고 끝나면 그룹을 정리한다. 남은 손자 프로세스까지 끝낸다.
function runGroup(r: Runner, command: string, args: string[], log: string, env = childEnv()): Promise<Exit> {
  return new Promise((done) => {
    const fd = openSync(log, "a")
    let timedOut = false
    let settled = false
    const child = r.launch(command, args, { cwd: r.cwd, detached: true, stdio: ["ignore", fd, fd], env })
    r.running.add(child)
    const timer = setTimeout(() => {
      timedOut = true
      killGroup(child)
    }, r.timeout * 1000)
    const finish = (exit: Exit) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      r.running.delete(child)
      killGroup(child)
      closeSync(fd)
      done(exit)
    }
    child.on("error", (error: NodeJS.ErrnoException) => finish({ code: null, signal: null, error, timedOut }))
    child.on("exit", (code, signal) => finish({ code, signal, timedOut }))
  })
}

function seconds(started: number) {
  return (Date.now() - started) / 1000
}

function why(exit: Exit) {
  return exit.timedOut ? "시간 초과" : exit.signal ? `신호 ${exit.signal}` : `종료 코드 ${exit.code}`
}

export type Line = { ok: false; name: string; why: string }

// 대조: 보고가 없는 파일은 끊긴 것이다. 끊긴 실행이 끝 줄에서 실패 0 으로 읽히지 않게 한다.
// 감시가 끊었으면 시간 초과, 아니면 보고 없음이다. 종료 코드가 0 이 아닌데 실패가 하나도 없으면 단계 줄을 더한다.
export function reconcile(files: string[], reported: Set<string>, failures: number, exit: { code: number | null; signal: string | null }, stalled: boolean): Line[] {
  const lines: Line[] = files.filter((file) => !reported.has(file)).map((name) => ({ ok: false, name, why: stalled ? "시간 초과" : "보고 없음" }))
  if (exit.code !== 0 && failures + lines.length === 0) {
    lines.push({ ok: false, name: "node 단계", why: exit.signal ? `신호 ${exit.signal}` : `종료 코드 ${exit.code}` })
  }
  return lines
}

// node --test 는 받은 경로를 glob 으로 읽어 `app/[id]/a.spec.ts` 대신 `app/i/a.spec.ts` 를 돈다. 특수 글자를 글자 그대로 읽게 감싼다.
// 역슬래시로는 풀리지 않는다(Node 24.24 실측).
const literalGlob = (file: string) => file.replace(/[*?[]/g, "[$&]")

async function nodePhase(r: Runner, files: string[], concurrency: number, testHome: string, failOnProcess: boolean): Promise<string> {
  const log = join(r.out, "node.log")
  const report = join(r.out, PROCESS_REPORT)
  writeFileSync(log, "")
  writeFileSync(report, "")
  const args = [
    "--test",
    `--import=${PROCESS_GUARD}`,
    `--test-concurrency=${concurrency}`,
    `--test-timeout=${r.timeout * 1000}`,
    `--test-reporter=${REPORTER}`,
    "--test-reporter-destination=stdout",
    "--test-reporter=spec",
    "--test-reporter-destination=stderr",
    ...files.map(literalGlob),
  ]
  const top = process.env.NODE_COMPILE_CACHE ? undefined : spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: r.cwd, encoding: "utf8" })
  const root = top?.status === 0 ? top.stdout.trim() : r.cwd
  const cacheEnv = compileCacheEnv(root, process.env)
  if (cacheEnv.NODE_COMPILE_CACHE) trimCompileCache(cacheEnv.NODE_COMPILE_CACHE)
  const env = nodeTestEnv(childEnv(cacheEnv), testHome, files)
  env.RUN_TESTS_PROCESS_REPORT = report
  env.RUN_TESTS_FAIL_ON_PROCESS = failOnProcess ? "1" : "0"
  // 저장소 전체를 검사할 파일은 실행기가 Git 목록을 넘긴다. 검사 파일이 Git 을 다시 띄우지 않는다.
  const inventoryChecks = [
    { test: "scripts/repo-checks/runtime-policy.spec.ts", envKey: "RUN_TESTS_POLICY_FILES", args: ["--cached", "--others", "--exclude-standard"] },
    { test: "scripts/repo-checks/public-names.spec.ts", envKey: "RUN_TESTS_PUBLIC_FILES", args: ["--cached", "--others", "--exclude-standard"] },
    { test: "export-only-skills/korean-check/tests/check-diff.spec.ts", envKey: "RUN_TESTS_MARKDOWN_FILES", args: ["--", "*.md"], allowArchive: true },
  ]
  for (const { test, envKey, args, allowArchive } of inventoryChecks) {
    delete env[envKey]
    if (!files.some((file) => resolve(r.cwd, file) === resolve(r.cwd, test))) continue
    const listed = spawnSync("git", ["ls-files", "-z", ...args], { cwd: r.cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } })
    if (allowArchive && !listed.error && listed.status !== 0 && listed.stderr.includes("not a git repository")) continue
    if (listed.error || listed.status !== 0) throw new Error(`git ls-files 가 실패했다: ${listed.error?.message ?? listed.stderr}`)
    const inventory = join(testHome, envKey)
    writeFileSync(inventory, listed.stdout)
    env[envKey] = inventory
  }
  const fd = openSync(log, "a")
  const child = r.launch(process.execPath, args, { cwd: r.cwd, detached: true, stdio: ["ignore", "pipe", fd], env })
  r.running.add(child)
  // 파일을 더 열 수 없으면(EMFILE) spawn 은 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤 error 를 낸다.
  // error 를 먼저 받고, 읽을 출력이 없으므로 고른 파일은 모두 아래 대조에서 보고 없음이 된다
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
    child.on("error", () => done({ code: null, signal: null }))
    child.on("exit", (code, signal) => done({ code, signal }))
  })
  const reported = new Set<string>()
  let failures = 0
  let stalled = false
  let exited = false
  let timer: NodeJS.Timeout
  // 무진행 감시: 파일 완료 사건이 --timeout 초 동안 오지 않으면 그룹을 끝낸다.
  // stdio 를 쥔 손자 프로세스가 남으면 --test-timeout 으로도 node --test 가 끝나지 않는다.
  const arm = () => {
    clearTimeout(timer)
    if (exited) return
    timer = setTimeout(() => {
      stalled = true
      killGroup(child)
    }, r.timeout * 1000)
  }
  arm()
  const lines = child.stdout ? createInterface({ input: child.stdout }) : null
  lines?.on("line", (line) => {
    let event: { file: string; passed: boolean; ms: number; failureType: string | null; exitCode: number | null; signal: string | null; timedOut: boolean }
    try {
      event = JSON.parse(line)
    } catch {
      event = null as any
    }
    if (!event || typeof event !== "object") {
      appendFileSync(log, line + "\n")
      return
    }
    if (!files.includes(event.file) || reported.has(event.file)) return
    arm()
    reported.add(event.file)
    const reason = event.signal ? `신호 ${event.signal}` : event.timedOut ? "시간 초과" : event.failureType === "subtestsFailed" ? "테스트 실패" : `종료 코드 ${event.exitCode}`
    if (!event.passed) failures++
    r.record(event.passed, event.file, event.ms / 1000, reason, log)
  })
  const exit = await ended
  exited = true
  clearTimeout(timer!)
  // 손자 프로세스가 stdout 을 쥐고 있으면 끝나지 않으므로 그룹을 정리하고 남은 줄을 읽는다.
  killGroup(child)
  await new Promise<void>((done) => {
    if (!lines || child.stdout!.readableEnded || child.stdout!.destroyed) return done()
    const giveUp = setTimeout(() => {
      child.stdout!.destroy()
      done()
    }, 5000)
    lines.on("close", () => {
      clearTimeout(giveUp)
      done()
    })
  })
  r.running.delete(child)
  closeSync(fd)
  for (const line of reconcile(files, reported, failures, exit, stalled)) r.record(false, line.name, 0, line.why, log)
  const count = readFileSync(report, "utf8").trim().split("\n").filter(Boolean).length
  return `자식 프로세스 검사: ${failOnProcess ? "차단" : "기록"} ${count}건 (${report})`
}

// 다른 실행기가 남긴 임시 설치 폴더는 그 pid 가 죽었을 때만 지운다. worker 여럿이 함께 돌기 때문이다.
function sweepStaleInstalls(dir: string) {
  const parent = dirname(dir)
  const prefix = `${basename(dir)}.tmp-`
  let names: string[] = []
  try {
    names = readdirSync(parent)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue
    const pid = Number(name.slice(prefix.length))
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !alive(pid)) rmSync(join(parent, name), { recursive: true, force: true })
  }
}

export function tscDir() {
  if (process.env.FOS_TSC_DIR) return resolve(process.env.FOS_TSC_DIR)
  const hash = createHash("sha256").update(`${TYPESCRIPT} ${NODE_TYPES}`).digest("hex").slice(0, 12)
  return join(cacheHome(), "fos-skills", "tsc", hash)
}

async function tscPhase(r: Runner) {
  const log = join(r.out, "tsc.log")
  writeFileSync(log, "")
  const started = Date.now()
  const dir = tscDir()
  const bin = (root: string) => join(root, "node_modules", ".bin", "tsc")
  sweepStaleInstalls(dir)
  if (!existsSync(bin(dir))) {
    const tmp = `${dir}.tmp-${process.pid}`
    rmSync(tmp, { recursive: true, force: true })
    mkdirSync(tmp, { recursive: true })
    const install = await runGroup(r, "npm", ["install", "--no-save", "--no-audit", "--no-fund", "--prefix", tmp, TYPESCRIPT, NODE_TYPES], log)
    if (install.error || install.code !== 0 || !existsSync(bin(tmp))) {
      rmSync(tmp, { recursive: true, force: true })
      const reason = install.error?.code === "ENOENT" ? "npm 이 없다" : `TypeScript 설치 실패: ${install.error ? install.error.code : why(install)}`
      return r.record(false, "tsc", seconds(started), reason, log)
    }
    try {
      // 같은 파일 시스템의 rename 은 원자적이다. 다른 실행기가 먼저 옮겼으면 그쪽을 쓰고 내 것을 지운다.
      renameSync(tmp, dir)
    } catch {
      rmSync(tmp, { recursive: true, force: true })
      if (!existsSync(bin(dir))) return r.record(false, "tsc", seconds(started), `TypeScript 설치 폴더를 옮기지 못했다. ${dir} 를 지우고 다시 돌린다`, log)
    }
  }
  const exit = await runGroup(r, bin(dir), ["-p", "tsconfig.json", "--typeRoots", join(dir, "node_modules", "@types")], log)
  const ok = exit.code === 0 && !exit.timedOut && !exit.error
  r.record(ok, "tsc", seconds(started), exit.error ? `실행 실패 ${exit.error.code}` : why(exit), log)
}

// .claude-plugin/ 이나 SKILL.md, hooks 모듈이 불러오는 파일을 바꾼 --changed 실행만 돈다(스펙 DECISION21, 고르기는 test-select.ts). 인자 없는 전체 실행은 예전처럼 따로 부른다.
async function pluginPhase(r: Runner) {
  const log = join(r.out, "plugin.log")
  writeFileSync(log, "")
  const started = Date.now()
  const exit = await runGroup(r, "claude", ["plugin", "test", "."], log)
  const ok = exit.code === 0 && !exit.timedOut && !exit.error
  const reason = exit.error ? (exit.error.code === "ENOENT" ? "claude 가 없다" : `실행 실패 ${exit.error.code}`) : why(exit)
  r.record(ok, "plugin test", seconds(started), reason, log)
}

// 머리 주석의 --shard 절. 알리기만 하고 결과에 더하지 않는다
function printStaleNotice(cwd: string, files: string[]) {
  const notice = staleNotice(cwd, files)
  if (notice) console.log(notice)
}

async function run(opts: Options, cwd: string, launch: typeof spawn, loadPerCpu: number, preset?: Targets): Promise<number> {
  const started = Date.now()
  let targets: Targets
  if (preset) targets = preset
  else if (opts.tscOnly) targets = { node: [], tsc: true }
  else if (opts.withTsc || opts.withPlugin || opts.patterns.length) {
    // 이름이 틀렸거나 대기열을 기다리는 사이 사라진 파일을 조용히 빼고 나머지만으로 통과로 끝내지 않는다
    const missing = opts.patterns.filter((p) => !expand([p], cwd).node.length)
    if (missing.length) {
      console.error(`고른 테스트 파일이 없다: ${missing.join(" ")}. 경로를 확인하거나 --changed 로 다시 고른다`)
      return 2
    }
    targets = { node: expand(opts.patterns, cwd).node, tsc: opts.withTsc, plugin: opts.withPlugin }
  } else {
    const found = discover(cwd)
    if (!found) {
      console.error(`git 저장소가 아니다: ${cwd}. 인자 없이 부르면 git 의 파일 목록에서 묶음을 찾는다`)
      return 2
    }
    targets = found
    printStaleNotice(cwd, found.node)
  }
  targets = pickShard(targets, opts.shard, opts.shard ? loadShardTimes(cwd) : {})
  if (!targets.node.length && !targets.tsc && !targets.plugin) {
    console.error(`돌릴 테스트 파일이 없다: ${opts.patterns.length ? opts.patterns.join(" ") : "*.spec.ts"}`)
    return 2
  }
  let concurrency = opts.concurrency
  if (targets.node.length && !opts.concurrencyGiven && !process.env.CI && loadPerCpu >= CHANGED_LOAD_PER_CPU && concurrency > 2) {
    concurrency = 2
    console.log("맥 부하가 높아 동시 2개로 돈다. 바꾸려면 --concurrency 를 준다")
  }
  const out = opts.out ? resolve(opts.out) : mkdtempSync(join(tmpdir(), "run-tests-"))
  mkdirSync(out, { recursive: true })
  const summary = join(out, SUMMARY)
  writeFileSync(summary, "")
  writeFileSync(join(out, PID_FILE), String(process.pid))
  console.log(
    `결과 폴더: ${out} (node 파일 ${targets.node.length}개${targets.tsc ? ", tsc" : ""}${targets.plugin ? ", plugin test" : ""}, 동시 ${concurrency}개${opts.shard ? `, shard ${opts.shard.index}/${opts.shard.count}` : ""})`,
  )

  const stop = () => {
    for (const child of running) killGroup(child)
    process.exit(2)
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)

  let passed = 0
  let failed = 0
  const failedLogs = new Set<string>()
  const record = (ok: boolean, name: string, secs: number, reason?: string, log?: string) => {
    if (ok) passed++
    else failed++
    if (!ok && log) failedLogs.add(log)
    const line = ok ? `통과 ${name} ${secs.toFixed(1)}s` : `실패 ${name} ${secs.toFixed(1)}s (${reason})${log ? ` 로그: ${log}` : ""}`
    appendFileSync(summary, line + "\n")
    console.log(line)
  }
  const machine = opts.record ? probeMachine(cwd) : null
  const r: Runner = { launch, cwd, out, timeout: opts.timeout, running, record }
  const homeBoard = join(homedir(), workFolderName(), "board.json")
  const before = boardSnapshot(homeBoard)
  // 테스트의 자식 프로세스도 같은 임시 홈을 상속한다.
  const testHome = targets.node.length ? mkdtempSync(join(tmpdir(), "run-tests-home-")) : undefined
  try {
    const [processNote] = await Promise.all([
      testHome ? nodePhase(r, targets.node, concurrency, testHome, opts.failOnProcess) : undefined,
      targets.tsc ? tscPhase(r) : undefined,
      targets.plugin ? pluginPhase(r) : undefined,
    ])
    if (processNote) {
      appendFileSync(summary, processNote + "\n")
      console.log(processNote)
    }
  } finally {
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
    if (testHome) rmSync(testHome, { recursive: true, force: true })
  }
  const boardNote = homeBoardNote(homeBoard, before, boardSnapshot(homeBoard))
  if (boardNote) console.log(boardNote)
  if (process.env.HEAVY_SLOT_HELD === "remote") for (const log of failedLogs) console.log(remoteLog(log).join("\n"))
  else if (process.env.GITHUB_ACTIONS === "true") for (const log of failedLogs) console.log(ciFailureLog(log, logArtifact(log, opts.shard)).join("\n"))
  // shard 로 돌았으면 끝 줄에 몫을 붙인다. 상주 루프가 모든 shard 의 요약을 받았는지 센다(skills/orch/scripts/lib/records/test-times.ts)
  const end = `${END_PREFIX}통과 ${passed}, 실패 ${failed}, 전체 ${passed + failed}, 걸린 시간 ${seconds(started).toFixed(1)}s${opts.shard ? `, shard ${opts.shard.index}/${opts.shard.count}` : ""}`
  appendFileSync(summary, end + "\n")
  console.log(end)
  if (opts.record) recordLocal(cwd, summary, machine)
  return exitCode(passed, failed)
}

// 실패가 있으면 1, 하나도 돌지 않았으면 2 다. 돌린 것 없이 0 으로 끝나 통과로 읽히지 않게 한다
export function exitCode(passed: number, failed: number): number {
  return failed ? 1 : passed ? 0 : 2
}

// 홈 보드 검사. 테스트는 실행별 임시 홈을 쓰고 세션 변수(ORCH_DIR 등)도 받지 않아 실제 홈 보드에 닿지 않는다.
// 그래도 실행 중에 보드가 바뀌었으면 코디네이터 같은 다른 세션이 고친 경우가 흔해 실패로 세지 않고 한 줄로 알린다
export function homeBoardNote(file: string, before: string | undefined, after: string | undefined): string | null {
  if (before === after) return null
  return `홈 보드 검사: 실행 중에 ${file} 가 바뀌었다. 다른 세션이 고쳤을 수 있어 실패로 세지 않는다. 테스트가 썼는지 의심되면 그 파일을 혼자 다시 돌려 본다`
}

// 머리 주석의 「원격에서 돌 때」. 머리 줄과 로그의 실패 부분이다
export function remoteLog(log: string, max = REMOTE_LOG_LINES): string[] {
  let text: string
  try {
    text = readFileSync(log, "utf8")
  } catch (e) {
    return [`원격 로그 ${basename(log)}: 읽지 못했다(${(e as Error).message})`]
  }
  const lines = text.replace(/\n$/, "").split("\n")
  const at = lines.findLastIndex((line) => line.startsWith("✖ failing tests:"))
  const part = (at >= 0 ? lines.slice(at) : lines).slice(-max)
  return [`원격 로그 ${basename(log)}: 원격 결과 폴더는 끝나면 지워져 실패 부분을 여기 낸다`, ...part]
}

const ORCH_TIMEOUT_MS = 30_000

// 머리 주석의 「로컬 기록」. orch 가 없거나 실패하면 null 이다
export function probeMachine(cwd: string): string | null {
  const got = spawnSync("orch", ["test-times", "record", "--probe"], { cwd, encoding: "utf8", timeout: ORCH_TIMEOUT_MS, env: childEnv() })
  if (got.error || got.status !== 0) return null
  const line = got.stdout.trim().split("\n").at(-1) ?? ""
  try {
    JSON.parse(line)
    return line
  } catch {
    return null
  }
}

function recordLocal(cwd: string, summary: string, machine: string | null) {
  const args = ["test-times", "record", "--source", "local", "--summary", summary, ...(machine ? ["--machine", machine] : [])]
  const got = spawnSync("orch", args, { cwd, encoding: "utf8", timeout: ORCH_TIMEOUT_MS, env: childEnv() })
  if (got.error || got.status !== 0) console.log(`로컬 기록: 남기지 못했다(${got.error ? got.error.message : `종료 코드 ${got.status}`}). 테스트 결과는 그대로다`)
}

// 인자 없는 전체 실행을 저장소 루트에서 돌 때만 기록한다(머리 주석의 「로컬 기록」)
// --background 로 띄운 부모는 여기 오기 전에 끝나고, 띄운 자식은 --background 없이 돌아 같은 조건으로 기록한다.
// 아래 opts.background 조건은 main 밖에서 직접 부를 때를 막는 방어용이다.
export function shouldRecord(opts: Options, cwd: string, env: Record<string, string | undefined>): boolean {
  if (env.RUN_TESTS_NO_RECORD === "1" || opts.changed || opts.tscOnly || opts.shard || opts.patterns.length || opts.background || opts.list) return false
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" })
  if (top.error || top.status !== 0) return false
  try {
    return realpathSync(top.stdout.trim()) === realpathSync(cwd)
  } catch {
    return false
  }
}

export async function wait(dir: string, maxWait: number, pollMs = 2000, isAlive = alive): Promise<number> {
  const summary = join(dir, SUMMARY)
  if (!existsSync(summary)) {
    console.error(`결과 폴더에 ${SUMMARY} 가 없다: ${dir}`)
    return 2
  }
  const deadline = Date.now() + maxWait * 1000
  for (;;) {
    const lines = readFileSync(summary, "utf8").split("\n").filter(Boolean)
    const end = lines.find((line) => line.startsWith(END_PREFIX))
    if (end) {
      console.log(lines.join("\n"))
      return / 실패 0,/.test(end) ? 0 : 1
    }
    const pid = Number(existsSync(join(dir, PID_FILE)) ? readFileSync(join(dir, PID_FILE), "utf8") : NaN)
    if (Number.isInteger(pid) && !isAlive(pid)) {
      // 요약을 읽은 뒤 실행기가 끝 줄을 쓰고 끝났을 수 있다. 한 번 더 읽는다.
      const again = readFileSync(summary, "utf8").split("\n").filter(Boolean)
      const late = again.find((line) => line.startsWith(END_PREFIX))
      if (late) {
        console.log(again.join("\n"))
        return / 실패 0,/.test(late) ? 0 : 1
      }
      console.log(lines.join("\n"))
      console.error(`실행기(pid ${pid})가 끝 줄 없이 멈췄다. 로그: ${join(dir, "runner.log")}`)
      return 2
    }
    if (Date.now() >= deadline) {
      console.log(`아직 끝나지 않았다: 끝난 항목 ${lines.length}개. 같은 명령으로 다시 기다린다`)
      return 3
    }
    await new Promise((r) => setTimeout(r, pollMs))
  }
}

function background(argv: string[], opts: Options, cwd: string, launch: typeof spawn): number {
  const out = opts.out ? resolve(opts.out) : mkdtempSync(join(tmpdir(), "run-tests-"))
  mkdirSync(out, { recursive: true })
  // 요약 파일을 먼저 만들어 둔다. 띄운 직후 --wait 가 「요약 없음」 으로 끝나지 않게 한다.
  writeFileSync(join(out, SUMMARY), "")
  const fd = openSync(join(out, "runner.log"), "w")
  const rest = argv.filter((arg) => arg !== "--background")
  const outIndex = rest.indexOf("--out")
  if (outIndex >= 0) rest.splice(outIndex, 2)
  const child = launch(process.execPath, [fileURLToPath(import.meta.url), ...rest, "--out", out], {
    cwd,
    detached: true,
    stdio: ["ignore", fd, fd],
  })
  closeSync(fd)
  writeFileSync(join(out, PID_FILE), String(child.pid))
  child.unref()
  console.log(`결과 폴더: ${out}`)
  console.log(`기다리기: node scripts/run-tests.ts --wait "${out}"`)
  return 0
}

type LockPackages = Record<string, { version?: string }>

function readLockPackages(file: string): LockPackages | null {
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as { packages?: LockPackages }
    return data.packages && typeof data.packages === "object" ? data.packages : null
  } catch {
    return null
  }
}

// 저장소 루트에 package-lock.json 이 있으면 설치(node_modules/.package-lock.json)가 그것과 같은지 본다.
// 어긋난 첫 패키지 이름을 낸다. lock 이 없거나 같으면 null 이다.
export function installMismatch(root: string): string | null {
  const wanted = readLockPackages(join(root, "package-lock.json"))
  if (!wanted) return null
  const installed = readLockPackages(join(root, "node_modules", ".package-lock.json")) ?? {}
  for (const [key, entry] of Object.entries(wanted)) {
    if (!key.startsWith("node_modules/")) continue
    if (installed[key]?.version !== entry.version) return key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length)
  }
  return null
}

// 테스트를 돌기 전에 멈춘 실행의 끝 줄. 표준 출력에 쓴다. `| tail` 로 받아 종료 코드를 잃어도 통과로 읽히지 않게 한다
export function notRunLine(reason: string): string {
  return `${END_PREFIX}테스트를 돌지 않았다(종료 코드 2). ${reason}`
}

// 고른 것이 없는 --changed 실행의 결과 폴더. 첫 줄과 끝 줄만 남긴다.
export function writeNothingRun(dir: string, line: string) {
  const out = resolve(dir)
  mkdirSync(out, { recursive: true })
  appendFileSync(join(out, SUMMARY), `${line}\n${END_PREFIX}통과 0, 실패 0, 전체 0, 걸린 시간 0.0s\n`)
}

// 조각 검사기와 훅 설치기는 이 저장소에만 있다. 실행기만 복사한 임시 저장소(원격 대기열 테스트)에서는 그 검사를 건너뛴다
const FRAGMENT_CHECKER = new URL("./release/skill_changes.ts", import.meta.url)
const HOOK_INSTALLER = new URL("../githooks/install.ts", import.meta.url)

export type StartChecks = { problems: string[]; warning: string | null }

// 테스트를 돌기 전의 검사. 변경 이력 조각 형식 문제(problems)는 실행을 막고, 커밋 훅이 안 걸린 상태(warning)는 한 줄만 알린다.
// 훅 경고는 CI 와 대기열로 다시 띄운 실행(HEAVY_SLOT_HELD)에서는 내지 않는다. CI 는 훅을 걸지 않고, 다시 띄운 실행은 바깥 실행이 이미 알렸다.
export async function startChecks(cwd: string, env: Record<string, string | undefined>): Promise<StartChecks> {
  let problems: string[] = []
  if (existsSync(FRAGMENT_CHECKER)) {
    const { checkChanges } = (await import(FRAGMENT_CHECKER.href)) as typeof import("./release/skill_changes.ts")
    problems = checkChanges(cwd)
  }
  let warning: string | null = null
  if (!env.CI && !env.HEAVY_SLOT_HELD && existsSync(HOOK_INSTALLER)) {
    const { missingHooks } = (await import(HOOK_INSTALLER.href)) as typeof import("../githooks/install.ts")
    const missing = missingHooks(cwd, spawnSync)
    if (missing.length) warning = `run-tests: 커밋 훅이 걸려 있지 않다(${missing.join(", ")}). node githooks/install.ts 로 건다`
  }
  return { problems, warning }
}

export type ChangedAction = { kind: "list" | "none" | "wrap" | "run" | "staged"; lines: string[]; targets: Targets; local?: boolean }

export const CHANGED_TEST_LIMIT = 60
export const CHANGED_LOAD_PER_CPU = 1

// 골라 놓고 돌리지 않은 검사를 적는 문장. 없으면 빈 글이다
function deferredNote(selection: Selection, count: number): string {
  const rest = selection.tests.length - count
  return rest || selection.plugin ? `. 나머지 테스트 ${rest}개${selection.plugin ? "와 플러그인 검사" : ""}는 CI 에 맡긴다` : ""
}

// --changed 의 다음 할 일. 결과 폴더를 만들기 전에 정한다. --list 는 대기열을 거치지 않는다.
export function changedAction(selection: Selection, opts: { list: boolean; changedAll?: boolean; local?: boolean }, env: Record<string, string | undefined>, loadPerCpu = 0): ChangedAction {
  const targets: Targets = { node: selection.tests, tsc: selection.tsc, plugin: selection.plugin }
  const lines = [headline(selection)]
  const direct = selection.directTests ?? []
  // 실행 설정이 바뀌었으면 부하와 목록 크기를 보지 않고 늘 같은 묶음을 돈다
  const quick = !opts.changedAll && selection.quickTests
  if (quick) {
    targets.node = [...new Set([...direct, ...quick])].sort()
    targets.tsc = true
    targets.plugin = false
    lines[0] = `골라 돌리기: ${selection.reason}. 타입 검사, 직접 관련 테스트 ${direct.length}개, 그 밖의 영역 대표 테스트 ${targets.node.length - direct.length}개를 돌린다${deferredNote(selection, targets.node.length)}`
  }
  if (opts.list) {
    lines.push(...targets.node)
    if (targets.tsc) lines.push("tsc")
    if (targets.plugin) lines.push("plugin test")
    return { kind: "list", lines, targets }
  }
  if (quick) return { kind: "staged", lines, targets }
  if (!selection.full && !selection.tests.length && !selection.tsc && !selection.plugin) return { kind: "none", lines, targets }
  const staged = !opts.changedAll && (selection.tests.length > CHANGED_TEST_LIMIT || loadPerCpu >= CHANGED_LOAD_PER_CPU) && (selection.tests.length > 0 || selection.plugin)
  if (staged) {
    targets.node = direct
    targets.tsc = true
    targets.plugin = false
    lines[0] = `골라 돌리기: 직접 관련 테스트 ${direct.length}개와 타입 검사를 돌린다${deferredNote(selection, direct.length)}`
    return { kind: "staged", lines, targets }
  }
  if (needsHeavy(selection) && !env.HEAVY_SLOT_HELD) {
    lines.push("골라 돌리기: 무거운 검사 대기열(orch slot heavy)을 거친다")
    // 플러그인 검사는 claude 실행 파일이 있는 이 맥에서 돈다. 원격 인스턴스에는 claude 가 없을 수 있다.
    // --local 은 시간 측정처럼 이 맥에서 돌아야 하는 검증에 쓴다. 대기열에 HEAVY_LOCAL=1 로 알린다
    const local = targets.plugin ? "플러그인 검사가 있어" : opts.local ? "--local 이라" : ""
    if (local) lines.push(`골라 돌리기: ${local} 원격 인스턴스로 보내지 않고 이 맥에서 돈다`)
    return { kind: "wrap", lines, targets, local: Boolean(local) }
  }
  return { kind: "run", lines, targets }
}

// 대기열로 다시 띄울 인자. --changed 와 --base 를 빼고 고른 목록을 명시한다. 대기열이 원격(git 없음)으로 보내도 같은 것을 돈다.
export function wrappedArgs(argv: string[], targets: Targets): string[] {
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--changed" || argv[i] === "--changed-all" || argv[i] === "--local") continue
    if (argv[i] === "--base") {
      i++
      continue
    }
    rest.push(argv[i])
  }
  if (targets.tsc) rest.push("--with-tsc")
  if (targets.plugin) rest.push("--with-plugin")
  return [...rest, ...targets.node]
}

// 대기열에 넘기는 환경. local 이면 HEAVY_LOCAL=1 로 원격 인스턴스로 보내지 말라고 알린다(heavy-slot.ts 머리 주석)
export function heavyEnv(base: Record<string, string | undefined>, local: boolean): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base }
  delete env.NODE_TEST_CONTEXT
  if (local) env.HEAVY_LOCAL = "1"
  else delete env.HEAVY_LOCAL
  return env
}

// 고른 목록을 명시한 인자로 orch slot heavy 아래에서 다시 띄우고 그 종료 코드를 낸다.
function wrapHeavy(argv: string[], targets: Targets, local: boolean, launch: typeof spawn): Promise<number> {
  const self = fileURLToPath(import.meta.url)
  const inner = wrappedArgs(argv, targets)
  return new Promise((done) => {
    const child = launch("orch", ["slot", "heavy", "--", process.execPath, self, ...inner], { stdio: "inherit", env: heavyEnv(process.env, local) })
    // 바깥 실행기만 신호를 받아도(runner.pid 로 끄는 경우) 대기열 자리를 쥔 안쪽 실행이 남지 않게 넘긴다.
    const forward = (signal: NodeJS.Signals) => child.kill(signal)
    process.on("SIGINT", forward)
    process.on("SIGTERM", forward)
    child.on("error", (error: NodeJS.ErrnoException) => {
      console.error(
        error.code === "ENOENT"
          ? `run-tests: orch 가 없어 대기열을 거치지 못했다. orch slot heavy -- node scripts/run-tests.ts ${argv.join(" ")} 로 감싸 돈다`
          : `run-tests: orch 를 띄우지 못했다(${error.code})`,
      )
      done(2)
    })
    child.on("exit", (code) => {
      process.off("SIGINT", forward)
      process.off("SIGTERM", forward)
      done(code ?? 2)
    })
  })
}

async function runChanged(argv: string[], opts: Options, cwd: string, launch: typeof spawn, loadPerCpu: number): Promise<number> {
  const all = discover(cwd)
  if (!all) {
    console.error(`git 저장소가 아니다: ${cwd}. --changed 는 git 으로 바뀐 파일을 찾는다`)
    return 2
  }
  let selection: Selection
  try {
    selection = selectInRepo(cwd, opts.base, all.node, loadShardTimes(cwd))
  } catch (error) {
    console.error(`골라 돌리기: 바뀐 파일을 구하지 못했다(${(error as Error).message}). git fetch origin 으로 기준을 받거나 --base 로 기준을 준다`)
    return 2
  }
  const action = changedAction(selection, opts, process.env, loadPerCpu)
  for (const line of action.lines) console.log(line)
  if (action.kind === "list") return 0
  // 대기열로 다시 띄운 실행은 파일 인자를 받아 알리지 않는다. 여기서 한 번만 낸다
  printStaleNotice(cwd, all.node)
  if (action.kind === "none") {
    // --background 로 띄웠으면 --wait 가 기다리는 끝 줄을 남긴다. 없으면 「끝 줄 없이 멈췄다」 로 2 가 된다.
    if (opts.out) writeNothingRun(opts.out, action.lines[0])
    return 0
  }
  if (action.kind === "wrap") return wrapHeavy(argv, action.targets, Boolean(action.local), launch)
  return run(action.kind === "staged" && !opts.concurrencyGiven ? { ...opts, concurrency: 1 } : opts, cwd, launch, loadPerCpu, action.targets)
}

export async function main(
  argv: string[],
  { cwd = process.cwd(), launch = spawn, isAlive = alive, parallelism = availableParallelism(), loadPerCpu = loadavg()[0] / parallelism } = {},
): Promise<number> {
  let opts: Options
  try {
    opts = parseArgs(argv, parallelism)
  } catch (error) {
    console.error((error as Error).message)
    return 2
  }
  if (opts.wait) return wait(opts.wait, opts.maxWait, 2000, isAlive)
  const mismatch = installMismatch(cwd)
  if (mismatch) {
    console.log(notRunLine(`의존 설치가 lock 과 다르다(${mismatch}). 저장소 루트에서 npm ci --ignore-scripts 를 돌린 뒤 다시 실행한다`))
    return 2
  }
  const start = await startChecks(cwd, process.env)
  if (start.warning) console.error(start.warning)
  if (start.problems.length) {
    for (const problem of start.problems) console.error(`run-tests: ${problem}`)
    console.error("run-tests: 변경 이력 조각 형식이 맞지 않아 테스트를 돌지 않았다. 조각을 고친 뒤 다시 돈다")
    return 1
  }
  if (opts.background) return background(argv, opts, cwd, launch)
  if (opts.changed) return runChanged(argv, opts, cwd, launch, loadPerCpu)
  opts.record = shouldRecord(opts, cwd, process.env)
  return run(opts, cwd, launch, loadPerCpu)
}

if (isMain(import.meta.url, import.meta.main)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      for (const child of running) killGroup(child)
      console.error(`실행기가 멈췄다: ${(error as Error).stack ?? error}`)
      process.exit(2)
    },
  )
}
