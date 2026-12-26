#!/usr/bin/env node
// 고치기 전(기준 커밋)과 뒤(지금 작업 폴더)를 같은 조건에서 번갈아 돌려 시간, CPU 시간, 부하, 통과 수를 표로 낸다.
// 느린 테스트를 가볍게 할 때의 전후 측정에 쓴다(`orch test-times bench`). 저장소의 테스트 도구와 orch 설정에 관계없이 돈다.
// 스펙: docs/features/repo/test-speed/spec.md 의 REQ5, REQ6.
//
// 사용: orch test-times bench [--base REF] [--runs N] [--repo DIR] [--keep] [--no-slot] -- <명령...>
//   --base     고치기 전 기준 커밋. 기본 origin/main
//   --runs     쪽마다 돌릴 횟수. 기본 3. before, after, before, after ... 순서로 번갈아 돈다
//   --repo     고친 뒤 쪽 저장소. 기본은 지금 폴더의 git 최상위
//   --keep     기준 복사본을 지우지 않고 경로를 알린다
//   --no-slot  orch slot heavy 를 거치지 않는다(대기열을 쓰지 않을 때, 테스트)
//
// 기준 복사본: 임시 폴더(os.tmpdir())에 `git clone --shared` 로 만들고 기준 커밋을 detach 로 꺼낸다.
//   git 저장소라 git ls-files 를 쓰는 도구(scripts/test-runner/check-subcommand-tests.ts)가 복사본에서도 같은 목록을 본다.
//   부분 복사(git archive 로 일부 폴더)는 저장소 곳곳을 가리키는 import 가 깨져 쓰지 않는다.
//   워크트리 폴더가 아니라 임시 폴더를 써서 워크트리 자리 훅에 걸리지 않는다.
//   저장소의 package.json 옆 node_modules 는 복사본의 같은 자리에 링크한다.
// 대기열: HEAVY_SLOT_HELD 가 없고 --no-slot 이 아니면 `orch slot heavy -- node bench.ts ...` 로 자신을 다시 띄워
//   모든 실행을 한 자리 안에서 돈다. 실행마다 자리를 다시 잡으면 그 사이 다른 검사가 끼어 부하가 달라진다.
//   인자는 명령 줄 대신 환경 변수 TEST_SPEED_BENCH_ARGV 로 넘긴다. 측정할 명령(run-tests.ts 등)이 명령 줄에 보이면 heavy-slot 이
//   remote.commands 에 맞춰 원격으로 보내는데, 원격 복사본은 커밋 이력이 없어 기준 커밋을 꺼낼 수 없다.
//   기준은 대기열에 넣기 전에 커밋 SHA 로 바꿔 넘긴다. 기다리는 사이 커밋을 만들거나 origin/main 이 바뀌어도 처음 커밋과 비교한다.
//   원격에서 돌게 되면(HEAVY_SLOT_HELD=remote) 측정하지 않고 2 로 끝난다.
// 실행: 명령은 셸 없이 띄우고, 저장소 시간 기록에 섞이지 않게 RUN_TESTS_NO_RECORD=1 을 준다.
//   부하는 실행 직전의 1분 평균 부하(os.loadavg)다. 통과 칸은 테스트 수다. run-tests.ts 의 끝 줄은 파일 수라서
//   `결과 폴더:` 줄이 가리키는 node.log 의 `ℹ pass` 줄을 읽고, 없으면 출력의 마지막 요약 줄에서 읽고, 못 읽으면 `-` 다.
//   Python unittest 는 통과 수를 내지 않아 통과 칸에 `Ran N tests` 와 `skipped=S` 를 읽은 그대로 `실행 N (건너뜀 S)` 로 적는다. 통과 수가 아니다.
// CPU 시간: 명령과 그 자손이 쓴 user 와 sys 의 합이다. 다른 일로 바쁜 맥에서는 걸린 시간이 흔들리므로 CPU 시간으로 비교한다.
//   Node 는 끝난 자식의 CPU 시간을 알려 주지 않아 perl 로 명령을 감싸 띄우고, perl 의 times 가 낸 값을 fd 3 으로 따로 받는다.
//   명령의 출력과 섞이지 않고, 종료 코드도 감싸지 않은 실행과 같다(명령을 띄우지 못하면 127, 시그널로 끝나면 128).
//   셸의 times 는 시그널로 끝나거나 명령이 없을 때 셸의 안내 문장이 로그에 섞이고, /usr/bin/time 은 없는 리눅스가 있어 쓰지 않는다.
//   부모가 끝나기를 기다린 자손만 센다. 부모보다 오래 사는 데몬, detached 로 띄우고 기다리지 않은 프로세스,
//   이미 떠 있던 서버(Gradle 데몬, Docker)가 대신 한 일은 빠진다.
//   perl 이 없거나 미리 한 번 돌려 본 perl 이 다른 출력(로캘 경고 등)을 내면 감싸지 않고 그대로 돌리고 CPU 칸에 `-` 를 낸다.
//
// 출력: 진행은 표준 오류, 결과는 표준 출력에 Markdown 표와
//   쪽마다 `<쪽>: 가장 작은 값 Xs, 가운데 값 Ys, CPU 가장 작은 값 Xs, CPU 가운데 값 Ys` 줄(잴 수 없으면 `CPU -`),
//   그 뒤에 `로그: <폴더>` 줄이고, 마지막 줄은 동작을 바꾸지 않고 줄인 확인을 PR 에 적으라는 `다음:` 안내다. 실행마다 명령의 표준 출력과 오류를 그 폴더의 `<순서>-<쪽>.log` 에 남기고 지우지 않는다.
//   check-subcommand-tests 처럼 출력 내용(ZERO 줄)을 전후로 비교해야 하는 명령은 이 로그를 diff 한다.
// 종료 코드: 0 모든 실행이 0 으로 끝났다, 1 실패한 실행이 있다, 2 사용법 오류나 기준 복사본을 만들지 못했다

import { type ChildProcess, spawn, type SpawnOptions, spawnSync, type StdioOptions } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { loadavg, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isMain } from "../../../../modules/kit/is-main.ts"
import "../lib/bundle.ts"

export type Side = "before" | "after"
export type RunResult = { index: number; side: Side; seconds: number; cpu: number | null; load: number; passed: number | null; code: number; ran?: number; skipped?: number }
export type Measured = Pick<RunResult, "seconds" | "cpu" | "code"> & { output: string }
export type Options = { base: string; runs: number; repo: string | null; keep: boolean; slot: boolean; command: string[] }

const ARGV_ENV = "TEST_SPEED_BENCH_ARGV"
const USAGE = "사용: orch test-times bench [--base REF] [--runs N] [--repo DIR] [--keep] [--no-slot] -- <명령...>"
const GUIDE = "다음: 동작을 바꾸지 않고, 빼거나 줄인 확인 항목을 PR 본문에 적는다(없으면 없다고 적는다)"

export function parseArgs(argv: string[]): Options | string {
  const opts: Options = { base: "origin/main", runs: 3, repo: null, keep: false, slot: true, command: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--") {
      opts.command = argv.slice(i + 1)
      break
    }
    if (arg === "--keep") opts.keep = true
    else if (arg === "--no-slot") opts.slot = false
    else if ((arg === "--base" || arg === "--repo" || arg === "--runs") && argv[i + 1] !== undefined) {
      const value = argv[++i]
      if (arg === "--repo" && !value) return "--repo 의 값이 비었다"
      if (arg === "--base") opts.base = value
      else if (arg === "--repo") opts.repo = resolve(value)
      else {
        const runs = Number(value)
        if (!Number.isInteger(runs) || runs < 1) return `--runs 는 1 이상의 정수다: ${value}`
        opts.runs = runs
      }
    } else return `모르는 인자: ${arg}`
  }
  if (opts.command.length === 0) return "측정할 명령을 -- 뒤에 준다"
  return opts
}

// 쪽마다 runs 번, before 부터 번갈아 돈다
export function order(runs: number): Side[] {
  return Array.from({ length: runs * 2 }, (_, i) => (i % 2 === 0 ? "before" : "after"))
}

// Python unittest 요약(`Ran N tests in ...`, 빈 줄, `OK` 나 `FAILED (...)`).
// 통과 수는 계산하지 않는다. setUpClass 의 SkipTest 와 subTest 의 건너뜀, 실패는 `Ran N` 과 세는 단위가 달라 빼면 틀린다
const UNITTEST = /^Ran (\d+) tests? in [\d.]+s\s+(?:OK|FAILED|NO TESTS RAN)(?: \(([^)\n]*)\))?\r?$/gm

// 통과 수를 알 수 있는 요약은 passed, unittest 는 실행 수(ran)와 건너뜀 수(skipped)다
export type Counts = { passed: number } | { ran: number; skipped: number }

// 출력에서 마지막 요약 줄의 수를 읽는다.
// scripts/run-tests.ts(`결과: 통과 P,`), node --test(`ℹ pass P`, TAP `# pass P`), Playwright(`P passed`), unittest
export function testCounts(text: string): Counts | null {
  const patterns = [/결과: 통과 (\d+),/g, /^(?:ℹ|#) pass (\d+)$/gm, /^\s*(\d+) passed\b/gm]
  let found: { at: number; counts: Counts } | null = null
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (!found || match.index >= found.at) found = { at: match.index, counts: { passed: Number(match[1]) } }
    }
  }
  for (const match of text.matchAll(UNITTEST)) {
    if (found && match.index < found.at) continue
    const skipped = Number(/(?:^|, )skipped=(\d+)/.exec(match[2] ?? "")?.[1] ?? 0)
    found = { at: match.index, counts: { ran: Number(match[1]), skipped } }
  }
  return found?.counts ?? null
}

export function passCount(text: string): number | null {
  const counts = testCounts(text)
  return counts && "passed" in counts ? counts.passed : null
}

// run-tests.ts 가 낸 `결과 폴더: <폴더> (` 줄의 node.log 에서 테스트 수(`ℹ pass N`)를 읽는다. 못 읽으면 null
export function nodeLogPassCount(text: string): number | null {
  const dir = /^결과 폴더: (.+?) \(/m.exec(text)?.[1]
  if (!dir) return null
  let log: string
  try {
    log = readFileSync(join(dir, "node.log"), "utf8")
  } catch {
    return null
  }
  const counts = [...log.matchAll(/^(?:ℹ|#) pass (\d+)$/gm)]
  return counts.length > 0 ? Number(counts[counts.length - 1][1]) : null
}

// 통과 칸의 값: run-tests 의 node.log 테스트 수를 우선하고, 없으면 요약 줄의 수
export function resultCounts(text: string): Pick<RunResult, "passed" | "ran" | "skipped"> {
  const node = nodeLogPassCount(text)
  if (node !== null) return { passed: node }
  const counts = testCounts(text)
  if (!counts) return { passed: null }
  return "passed" in counts ? counts : { passed: null, ...counts }
}

function stats(values: number[]): { min: number; median: number } {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  return { min: sorted[0], median }
}

export function render(results: RunResult[]): string[] {
  const lines = ["| 순서 | 쪽 | 시간(초) | CPU(초) | 부하(1분) | 통과 | 종료 코드 |", "| --- | --- | --- | --- | --- | --- | --- |"]
  for (const r of results) {
    const passed = r.ran === undefined ? (r.passed ?? "-") : `실행 ${r.ran}${r.skipped ? ` (건너뜀 ${r.skipped})` : ""}`
    lines.push(`| ${r.index} | ${r.side} | ${r.seconds.toFixed(1)} | ${r.cpu?.toFixed(2) ?? "-"} | ${r.load.toFixed(1)} | ${passed} | ${r.code} |`)
  }
  for (const side of ["before", "after"] as const) {
    const times = results.filter((r) => r.side === side).map((r) => r.seconds)
    if (times.length === 0) continue
    const { min, median } = stats(times)
    const cpus = results.filter((r) => r.side === side).flatMap((r) => r.cpu ?? [])
    const cpu = cpus.length > 0 ? stats(cpus) : null
    const cpuText = cpu ? `CPU 가장 작은 값 ${cpu.min.toFixed(2)}s, CPU 가운데 값 ${cpu.median.toFixed(2)}s` : "CPU -"
    const failed = results.filter((r) => r.side === side && r.code !== 0)
    const warning = failed.length > 0 ? `, 실패한 실행 ${failed.length}회(${failed.map((r) => r.index).join(", ")}번)라 비교 무의미` : ""
    lines.push(`${side}: 가장 작은 값 ${min.toFixed(1)}s, 가운데 값 ${median.toFixed(1)}s, ${cpuText}${warning}`)
  }
  return lines
}

function git(args: string[], cwd: string): { ok: boolean; out: string; err: string } {
  const done = spawnSync("git", args, { cwd, encoding: "utf8" })
  return { ok: !done.error && done.status === 0, out: (done.stdout ?? "").trim(), err: (done.stderr ?? "").trim() }
}

// 기준 ref 를 커밋 SHA 로 바꾼다. 찾지 못하면 이유 문자열을 낸다
function resolveBase(repo: string, base: string, runGit = git): { sha: string } | string {
  const resolved = runGit(["rev-parse", "--verify", `${base}^{commit}`], repo)
  return resolved.ok ? { sha: resolved.out } : `기준 커밋을 찾지 못했다: ${base} (${resolved.err})`
}

// 기준 커밋의 전체 복사본을 dir 에 git 저장소로 만들고 node_modules 를 링크한다. 실패하면 이유 문자열을 낸다
export function makeBaseCopy(repo: string, base: string, dir: string, runGit = git): { sha: string; linked: string[] } | string {
  const resolved = resolveBase(repo, base, runGit)
  if (typeof resolved === "string") return resolved
  const { sha } = resolved
  const cloned = runGit(["clone", "-q", "--shared", "--no-checkout", repo, dir], repo)
  if (!cloned.ok) return `기준 복사본을 만들지 못했다: ${cloned.err}`
  const checked = runGit(["checkout", "-q", "--detach", sha], dir)
  if (!checked.ok) return `기준 커밋을 꺼내지 못했다: ${checked.err}`
  const linked: string[] = []
  const manifests = runGit(["ls-files", "-z", "--", "package.json", "**/package.json"], repo)
  for (const manifest of manifests.ok ? manifests.out.split("\0").filter(Boolean) : []) {
    const rel = join(dirname(manifest), "node_modules")
    const source = join(repo, rel)
    const target = join(dir, rel)
    if (!existsSync(source) || existsSync(target)) continue
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(source, target, "dir")
    linked.push(rel)
  }
  return { sha, linked }
}

// 명령을 자식으로 띄워 기다린 뒤, 기다린 자손의 user 와 sys 를 fd 3 에 쓰고 명령의 종료 코드로 끝난다.
// fd 3 은 perl 이 close-on-exec 로 열어 명령에 넘어가지 않는다. fork 하지 못하면 perl 자리에서 명령을 바로 실행해 CPU 시간만 비운다.
// 명령을 띄우지 못하면 자식이 fd 3 에 `x` 를 써서 CPU 시간으로 읽히지 않게 한다.
const CPU_WRAPPER = `
open(my $report, ">&=", 3);
my $pid = fork;
if (!$pid) { exec { $ARGV[0] } @ARGV; syswrite($report, "x"); exit 127 }
waitpid($pid, 0);
my $status = $?;
my @spent = times;
syswrite($report, "$spent[2] $spent[3]");
exit($status & 127 ? 128 : $status >> 8);
`

export function cpuCommand(command: string[]): string[] {
  return ["perl", "-e", CPU_WRAPPER, "--", ...command]
}

// 감싼 perl 이 fd 3 에 쓴 `<user> <sys>` 의 합. 꼴이 다르면 null
export function parseCpu(text: string): number | null {
  const found = /^(\d+(?:\.\d+)?) (\d+(?:\.\d+)?)$/.exec(text)
  return found ? Number(found[1]) + Number(found[2]) : null
}

type Start = (file: string, args: string[], options: SpawnOptions) => ChildProcess

function runOnce(command: string[], cwd: string, start: Start, withCpu: boolean): Promise<Measured> {
  return new Promise((done) => {
    const started = performance.now()
    const [file, ...args] = withCpu ? cpuCommand(command) : command
    // 표준 입력은 비운다. 파이프로 열어 두면 입력을 기다리는 명령이 끝나지 않는다
    const stdio: StdioOptions = withCpu ? ["ignore", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"]
    const child = start(file, args, { cwd, env: { ...process.env, RUN_TESTS_NO_RECORD: "1" }, stdio })
    let output = ""
    let report = ""
    const finish = (code: number) => done({ seconds: (performance.now() - started) / 1000, cpu: parseCpu(report), code, output })
    child.on("error", () => finish(127))
    child.on("close", (code, signal) => finish(code ?? (signal ? 128 : 1)))
    // 파일을 더 열 수 없으면(EMFILE) spawn 은 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤 error 를 낸다. 그때는 stdio 도 없다
    // 한 글자가 두 조각으로 나뉘어 와도 깨지지 않게 글자로 풀어 받는다
    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk) => (output += chunk))
    child.stderr?.on("data", (chunk) => (output += chunk))
    child.stdio?.[3]?.on("data", (chunk) => (report += chunk))
  })
}

// 첫 측정 전에 아무 일도 하지 않는 명령을 감싸 돌려 보고, CPU 시간만 깨끗하게 나올 때만 측정할 명령을 감싼다
export function cpuRunner(start: Start = spawn): (command: string[], cwd: string) => Promise<Measured> {
  let usable: boolean | null = null
  return async (command, cwd) => {
    if (usable === null) {
      const probe = await runOnce(["perl", "-e", "1"], cwd, start, true)
      usable = probe.code === 0 && probe.output === "" && probe.cpu !== null
    }
    return runOnce(command, cwd, start, usable)
  }
}

export async function bench(opts: Options, log: (line: string) => void, runGit = git, run = cpuRunner()): Promise<{ lines: string[]; code: number }> {
  const top = runGit(["rev-parse", "--show-toplevel"], opts.repo ?? process.cwd())
  if (!top.ok) {
    log(`git 저장소가 아니다: ${opts.repo ?? process.cwd()}`)
    return { lines: [], code: 2 }
  }
  const repo = top.out
  const root = realpathSync(mkdtempSync(join(tmpdir(), "test-speed-bench-")))
  const before = join(root, "before")
  const logs = realpathSync(mkdtempSync(join(tmpdir(), "test-speed-bench-logs-")))
  try {
    const copy = makeBaseCopy(repo, opts.base, before, runGit)
    if (typeof copy === "string") {
      log(copy)
      return { lines: [], code: 2 }
    }
    log(`기준 복사본: ${before} (${opts.base} = ${copy.sha.slice(0, 12)}, 링크한 node_modules ${copy.linked.length}개)`)
    const results: RunResult[] = []
    const sides = order(opts.runs)
    for (const [i, side] of sides.entries()) {
      const load = loadavg()[0]
      const measured = await run(opts.command, side === "before" ? before : repo)
      const result = { index: i + 1, side, seconds: measured.seconds, cpu: measured.cpu, load, ...resultCounts(measured.output), code: measured.code }
      results.push(result)
      writeFileSync(join(logs, `${result.index}-${side}.log`), measured.output)
      log(`${result.index}/${sides.length} ${side} ${result.seconds.toFixed(1)}s CPU ${result.cpu === null ? "-" : `${result.cpu.toFixed(2)}s`} 부하 ${load.toFixed(1)} 종료 코드 ${measured.code}`)
    }
    return { lines: [...render(results), `로그: ${logs}`], code: results.every((r) => r.code === 0) ? 0 : 1 }
  } finally {
    if (opts.keep) log(`기준 복사본을 남겼다: ${before}`)
    else rmSync(root, { recursive: true, force: true })
  }
}

// orch slot heavy 아래에서 자신을 다시 띄운다
export function heavyCommand(argv: string[]) {
  return {
    args: ["slot", "heavy", "--", process.execPath, fileURLToPath(import.meta.url)],
    env: { ...process.env, [ARGV_ENV]: JSON.stringify(argv) },
  }
}

function wrapHeavy(argv: string[]): Promise<number> {
  return new Promise((done) => {
    const { args, env } = heavyCommand(argv)
    const child = spawn("orch", args, { stdio: "inherit", env })
    const forward = (signal: NodeJS.Signals) => child.kill(signal)
    process.on("SIGINT", forward)
    process.on("SIGTERM", forward)
    child.on("error", (error: NodeJS.ErrnoException) => {
      process.stderr.write(error.code === "ENOENT" ? "bench: orch 가 없어 대기열을 거치지 못했다. --no-slot 으로 돌린다\n" : `bench: orch 를 띄우지 못했다(${error.code})\n`)
      done(2)
    })
    child.on("exit", (code) => done(code ?? 2))
  })
}

type MainDeps = {
  env?: NodeJS.ProcessEnv
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  wrap?: typeof wrapHeavy
  measure?: typeof bench
  runGit?: typeof git
}

export async function main(given: string[], deps: MainDeps = {}): Promise<number> {
  const { env = process.env, stdout = (text) => process.stdout.write(text), stderr = (text) => process.stderr.write(text), wrap = wrapHeavy, measure = bench, runGit = git } = deps
  const passed = env[ARGV_ENV]
  const argv = given.length === 0 && passed ? (JSON.parse(passed) as string[]) : given
  if (env.HEAVY_SLOT_HELD === "remote") {
    stderr("bench: 원격 복사본에는 기준 커밋 이력이 없어 측정하지 않는다. heavy.local_only 에 bench.ts 를 더하거나 --no-slot 으로 돌린다\n")
    return 2
  }
  const opts = parseArgs(argv)
  if (typeof opts === "string") {
    stderr(`${opts}\n${USAGE}\n`)
    return 2
  }
  if (opts.slot && !env.HEAVY_SLOT_HELD) {
    const resolved = resolveBase(opts.repo ?? process.cwd(), opts.base, runGit)
    if (typeof resolved === "string") {
      stderr(`bench: ${resolved}\n`)
      return 2
    }
    stderr(`bench: 비교 기준: ${opts.base} = ${resolved.sha.slice(0, 12)}\n`)
    // 측정할 명령 앞의 `--` 자리에 넣는다. 뒤에 온 --base 가 앞의 것보다 우선한다
    const at = argv.length - opts.command.length - 1
    return wrap([...argv.slice(0, at), "--base", resolved.sha, ...argv.slice(at)])
  }
  const { lines, code } = await measure(opts, (line) => stderr(`bench: ${line}\n`))
  if (lines.length > 0) stdout(`${[...lines, GUIDE].join("\n")}\n`)
  return code
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = await main(process.argv.slice(2))
