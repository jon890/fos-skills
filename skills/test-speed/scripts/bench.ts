#!/usr/bin/env node
// 고치기 전(기준 커밋)과 뒤(지금 작업 폴더)를 같은 조건에서 번갈아 돌려 시간, 부하, 통과 수를 표로 낸다.
// test-speed 3단계(고치기)의 전후 측정에 쓴다. 내보내는 스킬의 스크립트라 Node 내장 모듈만 쓴다.
//
// 사용: node bench.ts [--base REF] [--runs N] [--repo DIR] [--keep] [--no-slot] -- <명령...>
//   --base     고치기 전 기준 커밋. 기본 origin/main
//   --runs     쪽마다 돌릴 횟수. 기본 3. before, after, before, after ... 순서로 번갈아 돈다
//   --repo     고친 뒤 쪽 저장소. 기본은 지금 폴더의 git 최상위
//   --keep     기준 복사본을 지우지 않고 경로를 알린다
//   --no-slot  orch slot heavy 를 거치지 않는다(orch 가 없는 저장소, 테스트)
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
//
// 출력: 진행은 표준 오류, 결과는 표준 출력에 Markdown 표와 쪽마다 `<쪽>: 가장 작은 값 Xs, 가운데 값 Ys` 줄,
//   마지막에 `로그: <폴더>` 줄이다. 실행마다 명령의 표준 출력과 오류를 그 폴더의 `<순서>-<쪽>.log` 에 남기고 지우지 않는다.
//   check-subcommand-tests 처럼 출력 내용(ZERO 줄)을 전후로 비교해야 하는 명령은 이 로그를 diff 한다.
// 종료 코드: 0 모든 실행이 0 으로 끝났다, 1 실패한 실행이 있다, 2 사용법 오류나 기준 복사본을 만들지 못했다

import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { loadavg, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isMain } from "../../../modules/kit/is-main.ts"

export type Side = "before" | "after"
export type RunResult = { index: number; side: Side; seconds: number; load: number; passed: number | null; code: number }
export type Options = { base: string; runs: number; repo: string | null; keep: boolean; slot: boolean; command: string[] }

const ARGV_ENV = "TEST_SPEED_BENCH_ARGV"
const USAGE = "사용: node bench.ts [--base REF] [--runs N] [--repo DIR] [--keep] [--no-slot] -- <명령...>"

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

// 출력에서 마지막 요약 줄의 통과 수를 읽는다.
// scripts/run-tests.ts(`결과: 통과 P,`), node --test(`ℹ pass P`, TAP `# pass P`), Playwright(`P passed`)
export function passCount(text: string): number | null {
  const patterns = [/결과: 통과 (\d+),/g, /^(?:ℹ|#) pass (\d+)$/gm, /^\s*(\d+) passed\b/gm]
  let found: { at: number; value: number } | null = null
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (!found || match.index >= found.at) found = { at: match.index, value: Number(match[1]) }
    }
  }
  return found ? found.value : null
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

// 통과 칸의 값: 테스트 수를 우선하고, 없으면 요약 줄의 수
export function testPassCount(text: string): number | null {
  return nodeLogPassCount(text) ?? passCount(text)
}

function stats(values: number[]): { min: number; median: number } {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  return { min: sorted[0], median }
}

export function render(results: RunResult[]): string[] {
  const lines = ["| 순서 | 쪽 | 시간(초) | 부하(1분) | 통과 | 종료 코드 |", "| --- | --- | --- | --- | --- | --- |"]
  for (const r of results) {
    lines.push(`| ${r.index} | ${r.side} | ${r.seconds.toFixed(1)} | ${r.load.toFixed(1)} | ${r.passed ?? "-"} | ${r.code} |`)
  }
  for (const side of ["before", "after"] as const) {
    const times = results.filter((r) => r.side === side).map((r) => r.seconds)
    if (times.length === 0) continue
    const { min, median } = stats(times)
    const failed = results.filter((r) => r.side === side && r.code !== 0)
    const warning = failed.length > 0 ? `, 실패한 실행 ${failed.length}회(${failed.map((r) => r.index).join(", ")}번)라 비교 무의미` : ""
    lines.push(`${side}: 가장 작은 값 ${min.toFixed(1)}s, 가운데 값 ${median.toFixed(1)}s${warning}`)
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
  const manifests = runGit(["ls-files", "--", "package.json", "**/package.json"], repo)
  for (const manifest of manifests.ok ? manifests.out.split("\n").filter(Boolean) : []) {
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

function runOnce(command: string[], cwd: string): Promise<{ seconds: number; code: number; output: string }> {
  return new Promise((done) => {
    const started = performance.now()
    const child = spawn(command[0], command.slice(1), { cwd, env: { ...process.env, RUN_TESTS_NO_RECORD: "1" } })
    let output = ""
    child.stdout.on("data", (chunk) => (output += chunk))
    child.stderr.on("data", (chunk) => (output += chunk))
    const finish = (code: number) => done({ seconds: (performance.now() - started) / 1000, code, output })
    child.on("error", () => finish(127))
    child.on("close", (code, signal) => finish(code ?? (signal ? 128 : 1)))
  })
}

export async function bench(opts: Options, log: (line: string) => void, runGit = git, run = runOnce): Promise<{ lines: string[]; code: number }> {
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
      const result = { index: i + 1, side, seconds: measured.seconds, load, passed: testPassCount(measured.output), code: measured.code }
      results.push(result)
      writeFileSync(join(logs, `${result.index}-${side}.log`), measured.output)
      log(`${result.index}/${sides.length} ${side} ${result.seconds.toFixed(1)}s 부하 ${load.toFixed(1)} 종료 코드 ${measured.code}`)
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
  if (lines.length > 0) stdout(`${lines.join("\n")}\n`)
  return code
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = await main(process.argv.slice(2))
