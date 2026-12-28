// scripts/run-tests.ts 의 묶음 찾기, 요약 줄, 끝 줄, 종료 코드, 대조와 감시를 임시 폴더의 테스트로 본다.
// 실행기 main 을 직접 부르고 Git, Node 시험 결과와 도구 종료 상태는 메모리 가짜로 받는다.

import type { ChildProcess, spawn, SpawnOptions } from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { MemoryGit } from "../modules/testkit/git-memory.ts"
import { useSpawn } from "./lib/spawn.ts"
import assert from "node:assert/strict"
import { appendFileSync, chmodSync, existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { after, before, describe, test } from "node:test"
import {
  CHANGED_LOAD_PER_CPU,
  CHANGED_TEST_LIMIT,
  changedAction,
  COMPILE_CACHE_MAX_ENTRIES,
  compileCacheDir,
  compileCacheEnv,
  countCompileCacheEntries,
  discover,
  exitCode,
  heavyEnv,
  homeBoardNote,
  installMismatch,
  main,
  notRunLine,
  parseArgs,
  pickShard,
  reconcile,
  remoteLog,
  shouldRecord,
  shouldResetCompileCache,
  startChecks,
  testEnv,
  trimCompileCache,
  wait,
  wrappedArgs,
  writeNothingRun,
} from "./run-tests.ts"
import type { Selection } from "./test-runner/test-select.ts"

// 자식 테스트가 보고한 결과를 파일에 표시한다. 실행 옵션과 전달 환경은 아래 가짜 실행이 받는다.
const PASS = "통과"
const FAIL = "단언 실패"
const PROCESS_ATTEMPT = "자식 프로세스 실행"
const TEST_TIMEOUT = "개별 시간 초과"
const EXIT3 = "종료 코드 3"
const KILLER = "그룹 종료 신호"
const SLOW = "보고 없이 종료"
const STALLED = "진행 없이 대기"
const ENV_CHECK = "환경 검사"

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function tempDir(prefix = "run-tests-spec-") {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function write(root: string, file: string, body: string) {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), body)
}

function fakeTsc(code: number) {
  const dir = tempDir("run-tests-tsc-")
  write(dir, "node_modules/.bin/tsc", String(code))
  chmodSync(join(dir, "node_modules/.bin/tsc"), 0o755)
  return dir
}

const memory = new MemoryGit()
before(() => {
  useSpawn(((command: string, args: string[], opts: { cwd?: string }) => {
    assert.equal(command, "git")
    const result = memory.run(args, opts)
    assert.notEqual(result.code, 129, result.stderr)
    return { status: result.code, stdout: result.stdout, stderr: result.stderr }
  }) as never)
})
after(() => useSpawn(undefined))

function git(cwd: string, ...args: string[]) {
  const result = memory.run(args, { cwd })
  assert.equal(result.code, 0, result.stderr)
}

function gitRepo(files: Record<string, string>) {
  const root = tempDir()
  git(root, "init", "-q")
  for (const [file, body] of Object.entries(files)) write(root, file, body)
  return root
}

type LaunchCall = { command: string; args: string[]; options: SpawnOptions; unref: boolean }

function runnerChild(calls: LaunchCall[], onStall?: () => void) {
  return ((command: string, args: string[], options: SpawnOptions) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      pid: undefined as number | undefined,
      unref: () => {
        call.unref = true
      },
    })
    const call = { command, args, options, unref: false }
    calls.push(call)
    if (command === process.execPath && args[0] !== "--test") {
      child.pid = 123
      return child as unknown as ChildProcess
    }
    queueMicrotask(() => {
      if (command === "npm") {
        child.emit("error", Object.assign(new Error("npm"), { code: "ENOENT" }))
      } else if (basename(command) === "tsc") {
        child.emit("exit", Number(readFileSync(command, "utf8")), null)
      } else {
        assert.equal(command, process.execPath)
        assert.equal(args[0], "--test")
        assert.equal(options.detached, true)
        const files: string[] = JSON.parse(options.env?.RUN_TESTS_FILES ?? "[]")
        assert.equal(args[1], `--import=${new URL("./test-runner/no-process-preload.ts", import.meta.url).href}`)
        // node --test 는 경로를 glob 으로 읽는다. 풀었을 때 고른 파일이 나와야 그 파일이 돈다
        assert.deepEqual(
          args.slice(-files.length).flatMap((arg) => globSync(arg, { cwd: String(options.cwd) })),
          files,
        )
        const fixtures = files.map((file) => readFileSync(resolve(String(options.cwd), file), "utf8"))
        let failed = false
        let signal: string | null = null
        for (const [index, fixture] of fixtures.entries()) {
          if (fixture === SLOW) continue
          if (fixture === STALLED) {
            assert.ok(onStall)
            onStall()
            signal = "SIGKILL"
            continue
          }
          if (fixture === ENV_CHECK) {
            assert.equal(options.env?.ORCA_TERMINAL_HANDLE, undefined)
            assert.equal(options.env?.ORCA_PANE_KEY, undefined)
            assert.equal(options.env?.KEEP_ME, "yes")
          }
          if (fixture === KILLER) signal = "SIGTERM"
          const processAttempt = fixture === PROCESS_ATTEMPT
          if (processAttempt) {
            const report = options.env?.RUN_TESTS_PROCESS_REPORT
            assert.ok(report)
            appendFileSync(report, `${JSON.stringify({ file: files[index], api: "spawn", argv: ["git", "status"] })}\n`)
          }
          const blocked = processAttempt && options.env?.RUN_TESTS_FAIL_ON_PROCESS === "1"
          const passed = !blocked && ![FAIL, TEST_TIMEOUT, EXIT3, KILLER].includes(fixture)
          failed ||= !passed
          child.stdout.write(
            JSON.stringify({
              file: files[index],
              passed,
              ms: 10,
              failureType: fixture === FAIL ? "subtestsFailed" : null,
              exitCode: blocked ? 1 : fixture === EXIT3 ? 3 : null,
              timedOut: fixture === TEST_TIMEOUT,
              signal: fixture === KILLER ? signal : null,
            }) + "\n",
          )
        }
        child.stdout.end()
        child.emit("exit", signal ? null : Number(failed), signal)
      }
    })
    return child as unknown as ChildProcess
  }) as NonNullable<Parameters<typeof main>[1]>["launch"]
}

async function runner(
  cwd: string,
  args: string[],
  env: Record<string, string | undefined> = {},
  isAlive?: (pid: number) => boolean,
  onStall?: () => void,
  launch?: typeof spawn,
  machine: Pick<NonNullable<Parameters<typeof main>[1]>, "parallelism" | "loadPerCpu"> = {},
) {
  const savedEnv = process.env
  const orch: string[][] = []
  const calls: LaunchCall[] = []
  const out: string[] = []
  const err: string[] = []
  const log = console.log
  const error = console.error
  const opts = [...args]
  if (!opts.includes("--out") && !opts.includes("--wait")) opts.push("--out", tempDir("run-tests-output-"))
  process.env = { ...savedEnv, RUN_TESTS_NO_RECORD: "1", ...env }
  const original = useSpawn(((command: string, args: string[], opts: { cwd?: string }) => {
    if (command !== "orch") return original!(command, args, { ...opts, encoding: "utf8" })
    orch.push(args)
    if (args[2] === "--probe") return { status: 0, stdout: '{"open":true,"reason":null,"cpuIdlePct":50,"memFreePct":50}\n' }
    return { status: 1 }
  }) as never)
  console.log = (line: string) => out.push(line)
  console.error = (line: string) => err.push(line)
  try {
    const code = await main(opts, { cwd, launch: launch ?? runnerChild(calls, onStall), isAlive, ...machine })
    return { code, out: out.join("\n"), err: err.join("\n"), calls, orch }
  } finally {
    useSpawn(original)
    console.log = log
    console.error = error
    process.env = savedEnv
  }
}

function summary(out: string) {
  return readFileSync(join(out, "summary.txt"), "utf8")
}

describe("run-tests", () => {
  test("기본 동시 수는 사용 가능한 CPU 이하이고 상한이 있으며 명시 옵션이 우선한다", () => {
    for (const [cpu, expected] of [
      [1, 1],
      [2, 2],
      [6, 6],
      [8, 8],
      [12, 8],
      [64, 8],
    ]) {
      assert.equal(parseArgs([], cpu).concurrency, expected)
    }
    const actual = parseArgs([]).concurrency
    assert.ok(actual >= 1 && actual <= 8 && actual <= availableParallelism())
    assert.equal(parseArgs(["--concurrency", "12"], 2).concurrency, 12)
    assert.equal(parseArgs(["--concurrency", "2"], 12).concurrency, 2)
  })

  for (const { name, loadPerCpu, args, ci, expected } of [
    { name: "부하가 높으면 기본 동시 수를 2로 낮추고 이유를 알린다", loadPerCpu: CHANGED_LOAD_PER_CPU, args: [], ci: "", expected: 2 },
    { name: "부하가 낮으면 기본 동시 수를 유지한다", loadPerCpu: CHANGED_LOAD_PER_CPU / 2, args: [], ci: "", expected: 8 },
    { name: "부하가 높아도 명시한 동시 수를 쓴다", loadPerCpu: CHANGED_LOAD_PER_CPU, args: ["--concurrency", "4"], ci: "", expected: 4 },
    { name: "CI 에서는 부하가 높아도 기본 동시 수를 유지한다", loadPerCpu: CHANGED_LOAD_PER_CPU, args: [], ci: "true", expected: 8 },
  ]) {
    test(name, async () => {
      const root = tempDir()
      write(root, "t/a.spec.mjs", PASS)
      const done = await runner(root, [...args, "t/a.spec.mjs"], { CI: ci }, undefined, undefined, undefined, { parallelism: 8, loadPerCpu })
      assert.equal(done.code, 0, done.out + done.err)
      assert.ok(done.calls[0].args.includes(`--test-concurrency=${expected}`))
      assert.equal(done.out.includes("맥 부하가 높아 동시 2개로 돈다. 바꾸려면 --concurrency 를 준다"), expected === 2)
    })
  }

  test("인자 없이 git 이 추적하거나 무시하지 않는 묶음과 tsc 를 함께 돌고 test_*.py 는 찾지 않는다", async () => {
    const root = gitRepo({
      ".gitignore": "ignored/\n",
      "a/tests/ok.spec.ts": PASS,
      "a/tests/bad.spec.ts": FAIL,
      "b/tests/test_ok.py": "raise SystemExit(1)\n",
      "ignored/tests/x.spec.ts": PASS,
      "c/tests/gone.spec.ts": PASS,
    })
    git(root, "add", "-A")
    git(root, "commit", "-qm", "init")
    rmSync(join(root, "c"), { recursive: true })
    const out = join(root, "..", `${root.split("/").pop()}-out`)
    roots.push(out)
    const done = await runner(root, ["--out", out], { FOS_TSC_DIR: fakeTsc(0) })
    assert.equal(done.code, 1, done.out + done.err)
    const text = summary(out)
    assert.match(text, /^통과 a\/tests\/ok\.spec\.ts [\d.]+s$/m)
    assert.match(text, /^실패 a\/tests\/bad\.spec\.ts [\d.]+s \(테스트 실패\) 로그: .+node\.log$/m)
    assert.match(text, /^통과 tsc [\d.]+s$/m)
    assert.match(text, /^결과: 통과 2, 실패 1, 전체 3, 걸린 시간 [\d.]+s$/m)
    assert.doesNotMatch(text, /ignored|c\/tests|b\/tests/)
    assert.equal(done.out.trim().split("\n").at(-1), text.trim().split("\n").at(-1))
  })

  test("Git 저장소 밖에 복사한 한국어 검사는 추적 목록 없이 실행한다", async () => {
    const root = tempDir()
    const file = "export-only-skills/korean-check/tests/check-diff.spec.ts"
    write(root, file, PASS)
    const done = await runner(root, [file], { RUN_TESTS_MARKDOWN_FILES: "/outdated-list" })
    assert.equal(done.code, 0, done.out + done.err)
    assert.equal(done.calls[0].options.env?.RUN_TESTS_MARKDOWN_FILES, undefined)
  })

  test("--test-timeout 에 걸린 테스트가 든 파일은 시간 초과 실패다", async () => {
    const root = tempDir()
    write(root, "t/slow.spec.mjs", TEST_TIMEOUT)
    write(root, "t/ok.spec.mjs", PASS)
    const done = await runner(root, ["t/*.spec.mjs"])
    assert.equal(done.code, 1, done.out + done.err)
    assert.match(done.out, /^실패 t\/slow\.spec\.mjs [\d.]+s \(시간 초과\) 로그: /m)
    assert.match(done.out, /^통과 t\/ok\.spec\.mjs /m)
    assert.ok(done.calls[0].args.includes("--test-timeout=600000"))
  })

  test("모두 통과면 0 이고 인자로 준 파일만 돌며 tsc 는 돌지 않는다", async () => {
    const root = tempDir()
    write(root, "t/a.spec.mjs", PASS)
    write(root, "t/b.spec.mjs", FAIL)
    const done = await runner(root, ["t/a.spec.mjs"])
    assert.equal(done.code, 0, done.out + done.err)
    assert.match(done.out, /^통과 t\/a\.spec\.mjs [\d.]+s$/m)
    assert.doesNotMatch(done.out, /b\.spec|tsc/)
    assert.match(done.out, /^결과: 통과 1, 실패 0, 전체 1, 걸린 시간 [\d.]+s$/m)
  })

  test("--tsc-only 는 tsc 줄만 내고 테스트는 돌지 않으며 종료 코드는 tsc 를 따른다", async () => {
    const root = gitRepo({ "a/tests/bad.spec.ts": FAIL })
    git(root, "add", "-A")
    git(root, "commit", "-qm", "init")
    const ok = await runner(root, ["--tsc-only"], { FOS_TSC_DIR: fakeTsc(0) })
    assert.equal(ok.code, 0, ok.out + ok.err)
    assert.match(ok.out, /^통과 tsc [\d.]+s$/m)
    assert.doesNotMatch(ok.out, /bad\.spec/)
    assert.match(ok.out, /^결과: 통과 1, 실패 0, 전체 1, 걸린 시간 [\d.]+s$/m)
    const bad = await runner(root, ["--tsc-only"], { FOS_TSC_DIR: fakeTsc(1) })
    assert.equal(bad.code, 1, bad.out + bad.err)
    assert.match(bad.out, /^실패 tsc [\d.]+s \(종료 코드 1\) 로그: .+tsc\.log$/m)
  })

  test("--with-tsc 는 git 저장소가 아니어도 준 파일과 tsc 를 함께 돌고, 준 파일이 없으면 2 다", async () => {
    const root = tempDir()
    write(root, "t/a.spec.mjs", PASS)
    const done = await runner(root, ["--with-tsc", "t/a.spec.mjs"], { FOS_TSC_DIR: fakeTsc(0) })
    assert.equal(done.code, 0, done.out + done.err)
    assert.match(done.out, /^통과 t\/a\.spec\.mjs [\d.]+s$/m)
    assert.match(done.out, /^통과 tsc [\d.]+s$/m)
    const bad = await runner(root, ["--with-tsc", "t/a.spec.mjs"], { FOS_TSC_DIR: fakeTsc(1) })
    assert.equal(bad.code, 1, bad.out + bad.err)
    // 대기열을 기다리는 사이 고른 파일이 사라지면 나머지만 돌고 통과로 끝내지 않는다
    const gone = await runner(root, ["--with-tsc", "t/a.spec.mjs", "t/gone.spec.mjs"], { FOS_TSC_DIR: fakeTsc(0) })
    assert.equal(gone.code, 2, gone.out + gone.err)
    assert.match(gone.err, /고른 테스트 파일이 없다: t\/gone\.spec\.mjs/)
  })

  test("준 인자 가운데 하나라도 테스트를 찾지 못하면 나머지만 돌고 통과로 끝내지 않는다", async () => {
    const root = tempDir()
    write(root, "t/a.spec.mjs", PASS)
    mkdirSync(join(root, "empty"))
    for (const missing of ["t/typo.spec.mjs", "none/*.spec.mjs", "empty"]) {
      const done = await runner(root, ["t/a.spec.mjs", missing])
      assert.equal(done.code, 2, `${missing}: ${done.out}${done.err}`)
      assert.ok(done.err.includes(`고른 테스트 파일이 없다: ${missing}`), done.err)
      assert.doesNotMatch(done.out, /^결과: /m)
    }
  })

  test("이름에 glob 글자가 든 실제 파일과 폴더는 그대로 고르고, 없는 이름만 glob 으로 읽는다", async () => {
    const root = tempDir()
    for (const file of ["app/[id]/page.spec.ts", "app/[id]/sub/deep.spec.ts", "app/i/page.spec.ts", "app/d/page.spec.ts", "t/a*b?.spec.ts", "t/axby.spec.ts"]) write(root, file, PASS)
    const picked = async (...args: string[]) => {
      const done = await runner(root, args)
      assert.equal(done.code, 0, done.out + done.err)
      return JSON.parse(done.calls[0].options.env?.RUN_TESTS_FILES ?? "[]")
    }
    assert.deepEqual(await picked("app/[id]/page.spec.ts"), ["app/[id]/page.spec.ts"])
    for (const folder of ["app/[id]", "app/[id]/"]) assert.deepEqual(await picked(folder), ["app/[id]/page.spec.ts", "app/[id]/sub/deep.spec.ts"])
    assert.deepEqual(await picked("t/a*b?.spec.ts"), ["t/a*b?.spec.ts"])
    assert.deepEqual(await picked("app/[di]/*.spec.ts"), ["app/d/page.spec.ts", "app/i/page.spec.ts"])
    assert.deepEqual(await picked("t/*.spec.ts"), ["t/a*b?.spec.ts", "t/axby.spec.ts"])
  })

  test("--tsc-only 는 테스트 파일이 없어도 돌고 파일 인자와 함께 주면 2 다", async () => {
    const root = tempDir()
    const ok = await runner(root, ["--tsc-only"], { FOS_TSC_DIR: fakeTsc(0) })
    assert.equal(ok.code, 0, ok.out + ok.err)
    const both = await runner(root, ["--tsc-only", "t/a.spec.mjs"], { FOS_TSC_DIR: fakeTsc(0) })
    assert.equal(both.code, 2, both.out + both.err)
    assert.match(both.err, /--tsc-only 는 파일 인자와 함께/)
    assert.equal(parseArgs(["--tsc-only"], 2).tscOnly, true)
    assert.equal(parseArgs([], 2).tscOnly, false)
  })

  test("tests/ 폴더 아래 테스트와 스크립트 옆 테스트를 함께 모으고, shard 로 나눠도 둘 다 빠짐 없이 한 번씩 든다", () => {
    const root = gitRepo({
      "skills/a/tests/a.spec.ts": PASS,
      "skills/a/tests/fixtures/helper.ts": "export {};\n",
      "scripts/release/bump.ts": "export {};\n",
      "scripts/release/bump.spec.ts": PASS,
      "githooks/install.spec.ts": PASS,
      "scripts/release/notes.md": "# 메모\n",
    })
    const all = discover(root)!
    assert.deepEqual(all.node, ["githooks/install.spec.ts", "scripts/release/bump.spec.ts", "skills/a/tests/a.spec.ts"])
    const parts = [1, 2].map((index) => pickShard(all, { index, count: 2 }).node)
    assert.deepEqual(parts.flat().sort(), all.node)
    assert.equal(new Set(parts.flat()).size, all.node.length)
  })

  test("--shard 는 시간 기록이 없으면 개수로 고르게 나누고, 기록이 있으면 시간 합으로 나누며 어느 shard 도 tsc 를 돌지 않는다", () => {
    const all = { node: ["a", "b", "c", "d", "e"], tsc: true }
    const parts = [1, 2].map((index) => pickShard(all, { index, count: 2 }))
    assert.deepEqual(
      parts.map((p) => p.node),
      [
        ["a", "c", "e"],
        ["b", "d"],
      ],
    )
    // tsc 는 CI 의 별도 job 이 --tsc-only 로 돈다. shard 가 돌면 두 번 돈다
    assert.deepEqual(
      parts.map((p) => p.tsc),
      [false, false],
    )
    const timed = [1, 2].map((index) => pickShard(all, { index, count: 2 }, { a: 10, b: 1, c: 1, d: 1, e: 1 }).node)
    assert.deepEqual(timed, [["a"], ["b", "c", "d", "e"]])
    assert.deepEqual(pickShard(all), all)
    assert.deepEqual(parseArgs(["--shard", "2/3"], 2).shard, { index: 2, count: 3 })
    for (const bad of ["0/2", "3/2", "1", "a/b", "1/0"]) assert.throws(() => parseArgs(["--shard", bad], 2), /--shard 는 I\/N 꼴/)
    assert.throws(() => parseArgs(["--tsc-only", "--shard", "1/2"], 2), /--tsc-only 는 --shard 와 함께/)
  })

  test("--shard 로 부르면 저장소의 시간 파일로 나눈 자기 몫의 파일만 돈다", async () => {
    const root = tempDir()
    write(root, "t/a.spec.ts", PASS)
    write(root, "t/b.spec.ts", PASS)
    write(root, "t/c.spec.ts", PASS)
    // a 가 길어 혼자 첫 몫이 되고, b 와 c 가 둘째 몫이 된다
    write(root, "scripts/test-runner/shard-times.json", JSON.stringify({ files: { "t/a.spec.ts": 10, "t/b.spec.ts": 1, "t/c.spec.ts": 1 } }))
    const second = await runner(root, ["--shard", "2/2", "t/"])
    assert.equal(second.code, 0, second.out + second.err)
    assert.match(second.out, /^통과 t\/b\.spec\.ts /m)
    assert.match(second.out, /^통과 t\/c\.spec\.ts /m)
    assert.match(second.out, /^결과: 통과 2, 실패 0, 전체 2, 걸린 시간 [\d.]+s, shard 2\/2$/m)
  })

  test("시간 표가 낡으면 --shard 와 --changed 가 다시 쓰는 명령을 한 줄 알리고 통과는 그대로며, 갓 쓴 표에서는 알리지 않는다", async () => {
    const table = (files: string[]) => JSON.stringify({ files: Object.fromEntries(files.map((file) => [file, 1])) })
    const root = gitRepo({ "t/a.spec.ts": PASS, "t/b.spec.ts": PASS, "scripts/test-runner/shard-times.json": table(["t/a.spec.ts"]) })
    git(root, "add", "-A")
    git(root, "commit", "-qm", "init")
    const notice = /^테스트 시간 표가 낡았다: 테스트 파일 2개 가운데 1개가 표에 없다\. 다시 쓰기: node scripts\/test-runner\/shard-times\.ts$/gm
    for (const args of [
      ["--shard", "1/1"],
      ["--changed", "--base", "HEAD"],
    ]) {
      const stale = await runner(root, args)
      assert.equal(stale.code, 0, stale.out + stale.err)
      assert.equal(stale.out.match(notice)?.length, 1, stale.out)
    }
    write(root, "scripts/test-runner/shard-times.json", table(["t/a.spec.ts", "t/b.spec.ts"]))
    const fresh = await runner(root, ["--shard", "1/1"])
    assert.equal(fresh.code, 0, fresh.out + fresh.err)
    assert.doesNotMatch(fresh.out, /시간 표가 낡았다/)
  })

  test("폴더를 인자로 주면 그 아래 *.spec.ts 다", async () => {
    const root = tempDir()
    write(root, "x/tests/a.spec.ts", PASS)
    write(root, "x/tests/deep/b.spec.ts", PASS)
    write(root, "z/one.spec.mjs", PASS)
    const done = await runner(root, ["x/tests/", join(root, "z/one.spec.mjs")])
    assert.equal(done.code, 0, done.out + done.err)
    assert.match(done.out, /^통과 x\/tests\/a\.spec\.ts /m)
    assert.match(done.out, /^통과 x\/tests\/deep\/b\.spec\.ts /m)
    const absolute = join(root, "z/one.spec.mjs")
    assert.ok(
      done.out.split("\n").some((line) => line.startsWith(`통과 ${absolute} `)),
      done.out,
    )
    assert.match(done.out, /^결과: 통과 3, 실패 0, 전체 3, /m)
  })

  test("process.exit 로 끝나는 파일과 그룹에 신호를 보내 끊긴 실행은 실패 0 이 아니다", async () => {
    const root = tempDir()
    write(root, "t/exit.spec.mjs", EXIT3)
    write(root, "t/kill.spec.mjs", KILLER)
    write(root, "t/slow.spec.mjs", SLOW)
    const done = await runner(root, ["--concurrency", "3", "t/*.spec.mjs"])
    assert.equal(done.code, 1, done.out + done.err)
    // 신호 전달 시점에 따라 Node가 파일 실패를 보고하거나 보고 전에 끝난다. 둘 다 실패여야 한다.
    assert.match(done.out, /^실패 t\/slow\.spec\.mjs [\d.]+s \((?:보고 없음|신호 SIGTERM)\) 로그: /m)
    assert.match(done.out, /^실패 t\/kill\.spec\.mjs .*\(신호 SIGTERM\)/m)
    assert.match(done.out, /^실패 t\/exit\.spec\.mjs .*\(종료 코드 3\)/m)
    assert.doesNotMatch(done.out, /^결과: .* 실패 0,/m)
    assert.match(done.out, /^결과: 통과 0, 실패 3, 전체 3, /m)
  })

  test("파일 완료 보고가 끊기면 무진행 감시가 해당 파일을 시간 초과로 기록한다", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const root = tempDir()
    write(root, "t/leak.spec.mjs", STALLED)
    const done = await runner(root, ["--timeout", "2", "t/leak.spec.mjs"], {}, undefined, () => t.mock.timers.tick(2000))
    assert.equal(done.code, 1, done.out + done.err)
    assert.match(done.out, /^실패 t\/leak\.spec\.mjs [\d.]+s \(시간 초과\) 로그: /m)
  })

  // Node 의 spawn 은 파일을 더 열 수 없으면(EMFILE) 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤, 다음 틱에 error 와 close 를 낸다
  const starved = (() => {
    const child = new EventEmitter()
    process.nextTick(() => {
      child.emit("error", Object.assign(new Error("spawn node EMFILE"), { code: "EMFILE" }))
      child.emit("close", -24, null)
    })
    return child
  }) as unknown as typeof spawn

  test("파일을 더 열 수 없어 node 와 tsc 를 띄우지 못하면(EMFILE) 고른 파일마다 보고 없음, tsc 는 실행 실패로 세고 끝 줄과 1 을 낸다", async () => {
    const root = tempDir()
    for (const name of ["a", "b"]) write(root, `t/${name}.spec.mjs`, PASS)
    const done = await runner(root, ["--with-tsc", "t/a.spec.mjs", "t/b.spec.mjs"], { FOS_TSC_DIR: fakeTsc(0) }, undefined, undefined, starved)
    assert.equal(done.code, 1, done.out + done.err)
    assert.match(done.out, /^실패 t\/a\.spec\.mjs [\d.]+s \(보고 없음\) 로그: /m)
    assert.match(done.out, /^실패 t\/b\.spec\.mjs [\d.]+s \(보고 없음\) 로그: /m)
    assert.match(done.out, /^실패 tsc [\d.]+s \(실행 실패 EMFILE\) 로그: /m)
    assert.match(done.out, /^결과: 통과 0, 실패 3, 전체 3, /m)
  })

  test("tsc 가 실패하면 실패 tsc 와 1 이다", async () => {
    const root = gitRepo({ "a/tests/ok.spec.ts": PASS })
    const done = await runner(root, [], { FOS_TSC_DIR: fakeTsc(1) })
    assert.equal(done.code, 1, done.out + done.err)
    assert.match(done.out, /^실패 tsc [\d.]+s \(종료 코드 1\) 로그: .+tsc\.log$/m)
    assert.match(done.out, /^통과 a\/tests\/ok\.spec\.ts /m)
  })

  test("TypeScript 가 없고 npm 도 없으면 실패 tsc 의 이유가 npm 이 없다는 것이다", async () => {
    const root = gitRepo({ "a/tests/ok.spec.ts": PASS })
    const empty = tempDir("run-tests-empty-")
    const done = await runner(root, [], { FOS_TSC_DIR: empty })
    assert.ok(done.calls.some(({ command }) => command === "npm"))
    assert.equal(done.code, 1, done.out + done.err)
    assert.match(done.out, /^실패 tsc [\d.]+s \(npm 이 없다\)/m)
    assert.deepEqual(
      readdirSync(dirname(empty)).filter((name) => name.startsWith(`${basename(empty)}.tmp-`)),
      [],
    )
  })

  test("--background 는 결과 폴더와 분리 실행 인자를 넘기고 --wait 는 끝 줄을 읽는다", async (t) => {
    const root = tempDir()
    const out = join(root, "out")
    write(root, "t/a.spec.mjs", PASS)
    const files = "t/*.spec.mjs"
    const started = await runner(root, ["--background", "--out", out, files])
    assert.equal(started.code, 0, started.err)
    assert.ok(started.out.includes(`node scripts/run-tests.ts --wait "${out}"`), started.out)
    assert.equal(summary(out), "")
    assert.equal(readFileSync(join(out, "runner.pid"), "utf8"), "123")
    assert.equal(started.calls.length, 1)
    const [child] = started.calls
    assert.equal(child.command, process.execPath)
    assert.match(child.args[0], /scripts\/run-tests\.ts$/)
    assert.deepEqual(child.args.slice(1), [files, "--out", out])
    assert.equal(child.options.detached, true)
    assert.equal(child.unref, true)
    // 끝 줄이 없는 동안의 기다림은 실제로 쉬지 않고 시계만 옮긴다
    let now = Date.now()
    const waits: number[] = []
    t.mock.method(Date, "now", () => now)
    t.mock.method(globalThis, "setTimeout", ((resume: () => void, ms: number) => {
      waits.push(ms)
      now += ms
      setImmediate(resume)
    }) as never)
    const early = await runner(root, ["--wait", out, "--max-wait", "1"], {}, () => true)
    t.mock.restoreAll()
    assert.equal(early.code, 3, early.out + early.err)
    assert.match(early.out, /같은 명령으로 다시 기다린다/)
    // 조회 간격 2초를 한 번 쉰 뒤 기한이 지난 것을 본다
    assert.deepEqual(waits, [2000])
    const finished = await runner(root, ["--out", out, files])
    const done = await runner(root, ["--wait", out, "--max-wait", "60"])
    assert.equal(done.code, 0, done.out + done.err)
    assert.equal(done.out.trim().split("\n").at(-1), finished.out.trim().split("\n").at(-1))
    assert.match(done.out, /^결과: 통과 1, 실패 0, 전체 1, 걸린 시간 [\d.]+s$/m)
  })

  test("실행기가 끝 줄 없이 죽었으면 --wait 는 2 다", async () => {
    const root = tempDir()
    const out = join(root, "out")
    mkdirSync(out)
    writeFileSync(join(out, "summary.txt"), "통과 t/a.spec.mjs 0.1s\n")
    writeFileSync(join(out, "runner.pid"), "123")
    const done = await runner(root, ["--wait", out, "--max-wait", "5"], {}, (pid) => {
      assert.equal(pid, 123)
      return false
    })
    assert.equal(done.code, 2, done.out + done.err)
    assert.match(done.err, /끝 줄 없이 멈췄다/)
  })

  test("사용법 오류와 대상 없음, git 밖에서 인자 없이 부르면 2 다", async () => {
    const root = tempDir()
    const cases = [["--bogus"], ["--out"], ["--concurrency", "0"], ["--wait", join(root, "missing")], ["t/none.spec.mjs"]]
    for (const args of cases) {
      const done = await runner(root, args)
      assert.equal(done.code, 2, `${args.join(" ")}: ${done.out}${done.err}`)
    }
    const outside = await runner(root, [], { GIT_CEILING_DIRECTORIES: dirname(root) })
    assert.equal(outside.code, 2, outside.out + outside.err)
    assert.match(outside.err, /git 저장소가 아니다/)
  })

  test("--changed 는 파일 인자, --tsc-only, --shard 와 함께 쓸 수 없고 --base, --list 는 --changed 없이 쓸 수 없다", () => {
    for (const args of [["--changed", "a.spec.ts"], ["--changed", "--tsc-only"], ["--changed", "--shard", "1/2"], ["--base", "main"], ["--list"], ["--changed", "--list", "--background"]]) {
      assert.throws(() => parseArgs(args, 4), Error, args.join(" "))
    }
    const opts = parseArgs(["--changed", "--list", "--base", "HEAD~1"], 4)
    assert.deepEqual([opts.changed, opts.list, opts.base], [true, true, "HEAD~1"])
    assert.equal(parseArgs(["--changed"], 4).base, "origin/main")
  })

  test("--changed --list 는 스크립트를 참조한 테스트와 폴더의 실행 정책 검사와 tsc 를 함께 보여 준다", async () => {
    const root = gitRepo({
      "skills/a/scripts/lib.ts": "export const x = 1;\n",
      "skills/a/tests/lib.spec.ts": 'import "../scripts/lib.ts";\n',
      "scripts/repo-checks/runtime-policy.spec.ts": PASS,
      "b/tests/other.spec.ts": PASS,
    })
    git(root, "add", "-A")
    git(root, "commit", "-qm", "init")
    write(root, "skills/a/scripts/lib.ts", "export const x = 2;\n")
    const done = await runner(root, ["--changed", "--list", "--base", "HEAD"])
    assert.equal(done.code, 0, done.out + done.err)
    assert.deepEqual(done.out.trim().split("\n"), ["골라 돌리기: 바뀐 파일 1개, 고른 테스트 2개", "scripts/repo-checks/runtime-policy.spec.ts", "skills/a/tests/lib.spec.ts", "tsc"])
  })

  // 시간 기록이 대표 선택까지 전달되지 않으면 이름순으로 앞선 느린 테스트가 대표가 된다
  test("실행 설정을 바꾼 --changed --list 는 저장소의 시간 기록으로 고른 영역 대표와 tsc 를 보여 준다", async () => {
    const root = gitRepo({
      "tsconfig.json": "{}\n",
      "skills/a/tests/a-slow.spec.ts": PASS,
      "skills/a/tests/b-quick.spec.ts": PASS,
      "scripts/test-runner/shard-times.json": JSON.stringify({ files: { "skills/a/tests/a-slow.spec.ts": 30, "skills/a/tests/b-quick.spec.ts": 0.5 } }),
    })
    git(root, "add", "-A")
    git(root, "commit", "-qm", "init")
    write(root, "tsconfig.json", '{"x":1}\n')
    const done = await runner(root, ["--changed", "--list", "--base", "HEAD"])
    assert.equal(done.code, 0, done.out + done.err)
    assert.deepEqual(done.out.trim().split("\n").slice(1), ["skills/a/tests/b-quick.spec.ts", "tsc"])
  })

  test("테스트 도중 부모가 등록한 대시보드 저장소를 읽지 않는다", async () => {
    const root = tempDir()
    write(root, "t/a.spec.mjs", PASS)
    const done = await runner(root, ["t/a.spec.mjs"], { ORCH_DASHBOARD_REPOS: "/registered-repo" })
    assert.equal(done.calls[0].options.env?.ORCH_DASHBOARD_REPOS, "")
    assert.equal(done.code, 0, done.out + done.err)
  })

  test("부모 환경에 NODE_TEST_CONTEXT 가 있어도 요약 줄이 나온다", async () => {
    const root = tempDir()
    write(root, "t/a.spec.mjs", PASS)
    const done = await runner(root, ["t/a.spec.mjs"], { NODE_TEST_CONTEXT: "child-v8" })
    assert.equal(done.code, 0, done.out + done.err)
    assert.match(done.out, /^통과 t\/a\.spec\.mjs [\d.]+s$/m)
    assert.equal(done.calls[0].options.env?.NODE_TEST_CONTEXT, undefined)
  })
})

describe("테스트 환경", () => {
  test("실행한 세션의 ORCA, ORCA_*, ORCH_* 변수, HEAVY_LOCAL, 에이전트 설정 폴더 변수를 모두 빼고 등록 저장소 목록만 빈 값으로 둔다", () => {
    const base = {
      ORCA: "/usr/local/bin/orca",
      ORCA_TERMINAL_HANDLE: "term_a",
      ORCA_PANE_KEY: "tab:leaf",
      ORCA_WORKTREE_ID: "w",
      ORCH_SESSION_CWD: "/repo",
      ORCH_DIR: "/home/.orch",
      ORCH_DASHBOARD_REPOS: "/registered-repo",
      HEAVY_LOCAL: "1",
      CLAUDE_CONFIG_DIR: "/home/.claude",
      CODEX_HOME: "/home/.codex",
      GROK_HOME: "/home/.grok",
      HEAVY_SLOT_HELD: "123",
      ORCAX: "keep",
      PATH: "/bin",
    }
    assert.deepEqual(testEnv(base), { HEAVY_SLOT_HELD: "123", ORCAX: "keep", PATH: "/bin", ORCH_DASHBOARD_REPOS: "" })
    assert.equal(base.ORCA_TERMINAL_HANDLE, "term_a")
  })

  test("Orca 터미널에서 띄워도 테스트 파일은 셸 핸들과 pane 을 받지 않는다", async () => {
    const root = gitRepo({ "tests/env.spec.ts": ENV_CHECK })
    const out = join(root, "..", `${root.split("/").pop()}-out`)
    roots.push(out)
    const done = await runner(root, ["--out", out, "tests/env.spec.ts"], { ORCA_TERMINAL_HANDLE: "term_a", ORCA_PANE_KEY: "tab:leaf", KEEP_ME: "yes" })
    assert.equal(done.code, 0, done.out + done.err)
    assert.match(summary(out), /^통과 tests\/env\.spec\.ts [\d.]+s$/m)
  })

  test("자식 프로세스 호출은 기본으로 막고 진단 옵션을 주면 기록만 한다", async () => {
    const file = "tests/process.spec.ts"
    const root = gitRepo({ [file]: PROCESS_ATTEMPT })
    const out = join(root, "out")
    const flags = ["--out", out, file]
    const report = join(out, "no-process.jsonl")
    const blocked = await runner(root, flags, { RUN_TESTS_FAIL_ON_PROCESS: "0" })
    assert.equal(blocked.code, 1)
    assert.match(summary(out), /^자식 프로세스 검사: 차단 1건 /m)
    assert.deepEqual(JSON.parse(readFileSync(report, "utf8")), { file, api: "spawn", argv: ["git", "status"] })

    const recorded = await runner(root, ["--record-on-process", ...flags], { RUN_TESTS_FAIL_ON_PROCESS: "1" })
    assert.equal(recorded.code, 0)
    assert.match(summary(out), /^자식 프로세스 검사: 기록 1건 /m)
    assert.deepEqual(JSON.parse(readFileSync(report, "utf8")), { file, api: "spawn", argv: ["git", "status"] })
  })
})

describe("changedAction", () => {
  const sel = (over: Partial<Selection>): Selection => ({ full: false, changed: 1, tests: [], tsc: false, plugin: false, ...over })
  const many = Array.from({ length: 20 }, (_, i) => `t/${i}.spec.ts`)

  test("고른 것도 tsc 도 플러그인 테스트도 없으면 돌지 않고 CI 에 맡긴다는 줄만 낸다", () => {
    const action = changedAction(sel({}), { list: false }, {})
    assert.equal(action.kind, "none")
    assert.deepEqual(action.lines, ["골라 돌리기: 고른 테스트 0개, CI 에 맡긴다"])
  })

  test("고른 수가 적으면 대기열 없이 고른 테스트와 tsc 를 돈다", () => {
    const action = changedAction(sel({ tests: ["t/a.spec.ts"], tsc: true }), { list: false }, {})
    assert.equal(action.kind, "run")
    assert.deepEqual(action.targets, { node: ["t/a.spec.ts"], tsc: true, plugin: false })
  })

  test("전체, 플러그인 테스트, 많이 고른 경우는 대기열로 다시 띄우고, 이미 자리를 쥐었으면(HEAVY_SLOT_HELD) 바로 돈다", () => {
    for (const s of [sel({ full: true, reason: "실행 설정이 바뀌었다(package.json)", tests: many, tsc: true }), sel({ plugin: true }), sel({ tests: many })]) {
      const wrapped = changedAction(s, { list: false }, {})
      assert.equal(wrapped.kind, "wrap")
      assert.ok(
        wrapped.lines.some((line) => /orch slot heavy/.test(line)),
        wrapped.lines.join("\n"),
      )
      assert.equal(changedAction(s, { list: false }, { HEAVY_SLOT_HELD: "123" }).kind, "run")
    }
  })

  test("선택 수가 기준을 넘으면 직접 관련 테스트와 타입 검사를 먼저 돌린다", () => {
    const tests = Array.from({ length: CHANGED_TEST_LIMIT + 1 }, (_, i) => `t/${i}.spec.ts`)
    const selection = sel({ tests, directTests: tests.slice(0, 1), full: true, plugin: true })
    const staged = changedAction(selection, { list: false }, {})
    assert.equal(staged.kind, "staged")
    assert.deepEqual(staged.targets, { node: tests.slice(0, 1), tsc: true, plugin: false })
    assert.match(staged.lines[0], /CI 에 맡긴다/)
    const atLimit = changedAction(sel({ ...selection, tests: tests.slice(1), full: false, plugin: false }), { list: false }, {})
    assert.equal(atLimit.targets.node.length, CHANGED_TEST_LIMIT)
  })

  test("CPU 부하가 높으면 작은 목록도 줄이고 전체 선택 옵션을 주면 모두 돌린다", () => {
    const opts = parseArgs(["--changed"])
    const selection = sel({ tests: ["t/a.spec.ts"], directTests: [] })
    const staged = changedAction(selection, opts, {}, CHANGED_LOAD_PER_CPU)
    assert.deepEqual(staged.targets, { node: [], tsc: true, plugin: false })
    const all = parseArgs(["--changed", "--changed-all"])
    assert.deepEqual(changedAction(selection, all, {}, CHANGED_LOAD_PER_CPU).targets.node, selection.tests)
    assert.deepEqual(wrappedArgs(["--changed", "--changed-all"], { node: selection.tests, tsc: false }), selection.tests)
    assert.throws(() => parseArgs(["--changed-all"]), /--changed 와 함께/)
  })

  test("실행 설정이 바뀌면 부하와 고른 수에 관계없이 대기열 없이 직접 관련 테스트와 영역 대표와 타입 검사를 돌고, 맡긴 것을 적는다", () => {
    const reason = "실행 설정이 바뀌었다(package.json)"
    const tests = Array.from({ length: CHANGED_TEST_LIMIT + 1 }, (_, i) => `t/${i}.spec.ts`)
    for (const count of [5, tests.length]) {
      const selection = sel({ full: true, reason, tests: tests.slice(0, count), directTests: ["t/1.spec.ts", "t/2.spec.ts"], quickTests: ["t/0.spec.ts", "t/2.spec.ts"], tsc: true })
      const rest = count - 3
      for (const load of [0, CHANGED_LOAD_PER_CPU]) {
        const action = changedAction(selection, { list: false }, {}, load)
        assert.equal(action.kind, "staged")
        assert.deepEqual(action.targets, { node: ["t/0.spec.ts", "t/1.spec.ts", "t/2.spec.ts"], tsc: true, plugin: false })
        assert.deepEqual(action.lines, [`골라 돌리기: ${reason}. 타입 검사, 직접 관련 테스트 2개, 그 밖의 영역 대표 테스트 1개를 돌린다. 나머지 테스트 ${rest}개는 CI 에 맡긴다`])
      }
      const plugin = changedAction({ ...selection, plugin: true }, { list: false }, {})
      assert.equal(plugin.targets.plugin, false)
      assert.match(plugin.lines[0], new RegExp(`나머지 테스트 ${rest}개와 플러그인 검사는 CI 에 맡긴다$`))
      // --list 는 돌 것과 같은 목록이다
      assert.deepEqual(changedAction(selection, { list: true }, {}).lines.slice(1), ["t/0.spec.ts", "t/1.spec.ts", "t/2.spec.ts", "tsc"])
      // --changed-all 은 전처럼 전체를 대기열로 돈다
      const all = changedAction(selection, { list: false, changedAll: true }, {}, CHANGED_LOAD_PER_CPU)
      assert.equal(all.kind, "wrap")
      assert.deepEqual(all.targets.node, selection.tests)
      assert.match(all.lines[0], /전체를 돈다/)
    }
  })

  test("플러그인 검사가 들었거나 --local 을 주면 대기열을 거쳐도 원격 인스턴스로 보내지 않고 이 맥에서 돈다고 알린다", () => {
    const plugin = changedAction(sel({ plugin: true }), { list: false }, {})
    assert.equal(plugin.local, true)
    assert.equal(plugin.lines.at(-1), "골라 돌리기: 플러그인 검사가 있어 원격 인스턴스로 보내지 않고 이 맥에서 돈다")
    const local = changedAction(sel({ tests: many }), parseArgs(["--changed", "--local"]), {})
    assert.equal(local.local, true)
    assert.match(local.lines.at(-1)!, /--local 이라/)
    assert.equal(changedAction(sel({ tests: many }), { list: false }, {}).local, false)
    assert.throws(() => parseArgs(["--local"]), /--changed 와 함께/)
  })

  test("대기열에 넘기는 환경은 이 맥에서 돌 때만 HEAVY_LOCAL=1 이고, 다시 띄울 인자에는 --local 을 넘기지 않는다", () => {
    assert.equal(heavyEnv({ PATH: "/bin", NODE_TEST_CONTEXT: "child" }, true).HEAVY_LOCAL, "1")
    assert.deepEqual(heavyEnv({ PATH: "/bin", NODE_TEST_CONTEXT: "child", HEAVY_LOCAL: "1" }, false), { PATH: "/bin" })
    assert.deepEqual(wrappedArgs(["--changed", "--local"], { node: ["t/a.spec.ts"], tsc: false }), ["t/a.spec.ts"])
  })

  test("대기열로 다시 띄울 때 --changed 와 --base 를 빼고 고른 목록과 tsc, 플러그인 테스트를 명시해 git 없이도 같은 것을 돈다", () => {
    const targets = { node: ["t/a.spec.ts", "t/b.spec.ts"], tsc: true, plugin: true }
    assert.deepEqual(wrappedArgs(["--changed", "--base", "HEAD~1", "--concurrency", "4", "--out", "/o", "--record-on-process"], targets), [
      "--concurrency",
      "4",
      "--out",
      "/o",
      "--record-on-process",
      "--with-tsc",
      "--with-plugin",
      "t/a.spec.ts",
      "t/b.spec.ts",
    ])
    assert.deepEqual(wrappedArgs(["--changed"], { node: ["t/a.spec.ts"], tsc: false, plugin: false }), ["t/a.spec.ts"])
    const back = parseArgs(wrappedArgs(["--changed"], targets))
    assert.equal(back.changed, false)
    assert.equal(back.withTsc, true)
    assert.equal(back.withPlugin, true)
    assert.deepEqual(back.patterns, targets.node)
  })

  test("--with-tsc 는 --changed, --tsc-only, --shard 와 함께 쓰면 인자 오류다", () => {
    for (const args of [
      ["--changed", "--with-tsc"],
      ["--tsc-only", "--with-tsc"],
      ["--shard", "1/2", "--with-plugin"],
    ]) {
      assert.throws(() => parseArgs(args), /--with-tsc 와 --with-plugin/, args.join(" "))
    }
  })

  test("--background 로 띄운 실행이 고른 것 없이 끝나면 끝 줄을 남겨 --wait 가 0 으로 끝난다", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "summary.txt"), "")
    writeNothingRun(dir, "골라 돌리기: 고른 테스트 0개, CI 에 맡긴다")
    assert.match(summary(dir), /^결과: 통과 0, 실패 0, 전체 0, 걸린 시간 [\d.]+s$/m)
    assert.equal(await wait(dir, 1, 10), 0)
  })

  test("--list 는 전체로 바뀌어도 대기열을 거치지 않고 목록과 tsc, plugin test 줄을 낸다", () => {
    const action = changedAction(sel({ full: true, reason: "실행 설정이 바뀌었다(package.json)", tests: ["t/a.spec.ts"], tsc: true, plugin: true }), { list: true }, {})
    assert.equal(action.kind, "list")
    assert.deepEqual(action.lines.slice(1), ["t/a.spec.ts", "tsc", "plugin test"])
    assert.match(action.lines[0], /전체를 돈다/)
  })
})

describe("돌지 않은 실행과 홈 보드", () => {
  test("하나도 돌지 않았으면 2, 실패가 있으면 1, 모두 통과면 0 이다", () => {
    assert.equal(exitCode(0, 0), 2)
    assert.equal(exitCode(3, 1), 1)
    assert.equal(exitCode(3, 0), 0)
  })

  test("돌기 전에 멈춘 실행은 표준 출력의 결과 줄로 돌지 않았다고 알린다", () => {
    assert.equal(notRunLine("이유"), "결과: 테스트를 돌지 않았다(종료 코드 2). 이유")
  })

  test("실행 중에 홈 보드가 바뀌면 실패로 세지 않고 다른 세션일 수 있다는 줄만 내고, 그대로면 아무것도 내지 않는다", () => {
    assert.equal(homeBoardNote("/h/.orch/board.json", "a", "a"), null)
    assert.equal(homeBoardNote("/h/.orch/board.json", undefined, undefined), null)
    assert.match(homeBoardNote("/h/.orch/board.json", "a", "b")!, /^홈 보드 검사: .*다른 세션이 고쳤을 수 있어 실패로 세지 않는다/)
  })
})

describe("의존 설치 확인", () => {
  const lock = (version: string) => JSON.stringify({ packages: { "": {}, "node_modules/zod": { version } } })

  test("package-lock.json 이 없으면 확인하지 않고 돈다", async () => {
    const root = tempDir()
    write(root, "t/a.spec.mjs", PASS)
    const done = await runner(root, ["t/a.spec.mjs"])
    assert.equal(done.code, 0, done.out + done.err)
  })

  test("lock 만 있고 node_modules 가 없으면 2 와 안내가 나오고 테스트는 돌지 않는다", async () => {
    const root = tempDir()
    write(root, "package-lock.json", lock("4.6.7"))
    write(root, "t/a.spec.mjs", PASS)
    const done = await runner(root, ["t/a.spec.mjs"])
    assert.equal(done.code, 2, done.out + done.err)
    assert.match(done.out, /^결과: 테스트를 돌지 않았다\(종료 코드 2\)\. 의존 설치가 lock 과 다르다\(zod\)\. 저장소 루트에서 npm ci --ignore-scripts 를 돌린 뒤 다시 실행한다$/m)
    assert.doesNotMatch(done.out, /통과/)
  })

  test("설치된 버전이 lock 과 다르면 2 다", async () => {
    const root = tempDir()
    write(root, "package-lock.json", lock("4.6.7"))
    write(root, "node_modules/.package-lock.json", lock("4.6.6"))
    write(root, "t/a.spec.mjs", PASS)
    const done = await runner(root, ["t/a.spec.mjs"])
    assert.equal(done.code, 2, done.out + done.err)
    assert.match(done.out, /다르다\(zod\)/)
  })

  test("버전이 같으면 다음 단계로 간다", async () => {
    const root = tempDir()
    write(root, "package-lock.json", lock("4.6.7"))
    write(root, "node_modules/.package-lock.json", lock("4.6.7"))
    write(root, "t/a.spec.mjs", PASS)
    const done = await runner(root, ["t/a.spec.mjs"])
    assert.equal(done.code, 0, done.out + done.err)
    assert.match(done.out, /^통과 t\/a\.spec\.mjs/m)
  })

  test("--wait 는 확인하지 않는다", async () => {
    const root = tempDir()
    write(root, "package-lock.json", lock("4.6.7"))
    const done = await runner(root, ["--wait", join(root, "missing")])
    assert.equal(done.code, 2)
    assert.doesNotMatch(done.err, /의존 설치/)
  })

  test("installMismatch 는 중첩 패키지의 이름도 낸다", () => {
    const root = tempDir()
    write(root, "package-lock.json", JSON.stringify({ packages: { "node_modules/a/node_modules/b": { version: "1.0.0" } } }))
    assert.equal(installMismatch(root), "b")
  })
})

describe("시작 검사", () => {
  const LONG = `- ${"가".repeat(161)}\n`

  function skillRepo(fragment: string) {
    const root = tempDir()
    write(root, "skills/a/CHANGELOG.md", "# a\n")
    write(root, "skills/a/changes/fix.patch.md", fragment)
    write(root, "t/a.spec.mjs", PASS)
    return root
  }

  test("160자를 넘는 변경 이력 조각이 있으면 테스트를 돌지 않고 1 과 조각 경로를 낸다", async () => {
    const done = await runner(skillRepo(LONG), ["t/a.spec.mjs"])
    assert.equal(done.code, 1, done.out + done.err)
    assert.match(done.err, /^run-tests: skills\/a\/changes\/fix\.patch\.md: 160자를 넘는 항목이 있다/m)
    assert.match(done.err, /조각 형식이 맞지 않아 테스트를 돌지 않았다/)
    assert.doesNotMatch(done.out, /결과 폴더|통과/)
  })

  test("--background 로 띄울 때도 조각 형식이 틀리면 띄우지 않고 1 이다", async () => {
    const done = await runner(skillRepo(LONG), ["--background", "t/a.spec.mjs"])
    assert.equal(done.code, 1, done.out + done.err)
    assert.doesNotMatch(done.out, /결과 폴더/)
  })

  test("변경 이력 조각 형식이 맞으면 그대로 테스트를 돈다", async () => {
    const done = await runner(skillRepo("- 고쳤다\n"), ["t/a.spec.mjs"])
    assert.equal(done.code, 0, done.out + done.err)
    assert.match(done.out, /^통과 t\/a\.spec\.mjs/m)
  })

  test("githooks/ 를 둔 저장소에 훅이 안 걸려 있으면 githooks/install.ts 를 돌라는 한 줄을 내고 테스트는 그대로 돈다", async () => {
    const root = gitRepo({ "githooks/pre-commit": "#!/bin/sh\n", "githooks/pre-commit.ts": "", "t/a.spec.mjs": PASS })
    const done = await runner(root, ["t/a.spec.mjs"], { CI: "", HEAVY_SLOT_HELD: "" })
    assert.equal(done.code, 0, done.out + done.err)
    assert.match(done.err, /^run-tests: 커밋 훅이 걸려 있지 않다\(pre-commit\)\. node githooks\/install\.ts 로 건다$/m)
    assert.match(done.out, /^통과 t\/a\.spec\.mjs/m)
  })

  test("훅이 githooks/ 로 걸려 있거나 CI, 대기열로 다시 띄운 실행이면 훅 경고를 내지 않는다", async () => {
    const root = gitRepo({ "githooks/pre-commit": "#!/bin/sh\n" })
    assert.match((await startChecks(root, {})).warning ?? "", /pre-commit/)
    assert.equal((await startChecks(root, { CI: "true" })).warning, null)
    assert.equal((await startChecks(root, { HEAVY_SLOT_HELD: "1" })).warning, null)
    mkdirSync(join(root, ".git/hooks"), { recursive: true })
    symlinkSync(join(root, "githooks/pre-commit"), join(root, ".git/hooks/pre-commit"))
    assert.deepEqual(await startChecks(root, {}), { problems: [], warning: null })
  })
})

describe("remoteLog", () => {
  test("원격 실패 로그는 spec 출력의 failing tests 부분부터 내고, 그 부분이 없으면 끝 줄들을 상한까지 내며, 못 읽으면 이유를 낸다", () => {
    const dir = mkdtempSync(join(tmpdir(), "remote-log-"))
    try {
      const spec = join(dir, "node.log")
      writeFileSync(spec, "▶ 앞부분\n✔ ok\n✖ failing tests:\n\ntest at a.spec.ts:1:1\n✖ no\n")
      const got = remoteLog(spec)
      assert.match(got[0], /^원격 로그 node\.log: /)
      assert.deepEqual(got.slice(1), ["✖ failing tests:", "", "test at a.spec.ts:1:1", "✖ no"])
      const tsc = join(dir, "tsc.log")
      writeFileSync(tsc, "a\nb\nc\n")
      assert.deepEqual(remoteLog(tsc, 2).slice(1), ["b", "c"])
      assert.match(remoteLog(join(dir, "none.log"))[0], /^원격 로그 none\.log: 읽지 못했다/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("reconcile", () => {
  const files = ["a.spec.ts", "b.spec.ts"]

  test("보고가 없는 파일은 보고 없음, 감시가 끊었으면 시간 초과다", () => {
    assert.deepEqual(reconcile(files, new Set(["a.spec.ts"]), 0, { code: 1, signal: null }, false), [{ ok: false, name: "b.spec.ts", why: "보고 없음" }])
    assert.deepEqual(reconcile(files, new Set(), 0, { code: null, signal: "SIGKILL" }, true), [
      { ok: false, name: "a.spec.ts", why: "시간 초과" },
      { ok: false, name: "b.spec.ts", why: "시간 초과" },
    ])
  })

  test("모두 보고됐는데 종료 코드가 0 이 아니고 실패가 없으면 node 단계 줄을 더한다", () => {
    const all = new Set(files)
    assert.deepEqual(reconcile(files, all, 0, { code: 7, signal: null }, false), [{ ok: false, name: "node 단계", why: "종료 코드 7" }])
    assert.deepEqual(reconcile(files, all, 0, { code: null, signal: "SIGTERM" }, false), [{ ok: false, name: "node 단계", why: "신호 SIGTERM" }])
    assert.deepEqual(reconcile(files, all, 1, { code: 1, signal: null }, false), [])
    assert.deepEqual(reconcile(files, all, 0, { code: 0, signal: null }, false), [])
  })

  test("인자 없는 전체 실행만 저장소 루트에서 로컬 기록을 남기고, 파일 인자나 shard, 골라 돌리기, RUN_TESTS_NO_RECORD 는 남기지 않는다", () => {
    const root = gitRepo({ "t/a.spec.mjs": PASS })
    const full = parseArgs([])
    assert.equal(shouldRecord(full, root, {}), true)
    assert.equal(shouldRecord(full, root, { RUN_TESTS_NO_RECORD: "1" }), false)
    assert.equal(shouldRecord(parseArgs(["--shard", "1/2"]), root, {}), false)
    assert.equal(shouldRecord(parseArgs(["t/a.spec.mjs"]), root, {}), false)
    assert.equal(shouldRecord(parseArgs(["--changed"]), root, {}), false)
    assert.equal(shouldRecord(full, join(root, "t"), {}), false)
  })

  test("전체 실행은 시작할 때 orch 로 맥 상태를 재고 끝에 요약과 그 맥 상태로 로컬 기록을 남기며, orch 가 실패해도 종료 코드는 그대로다", async () => {
    const root = gitRepo({ "tests/ok.spec.ts": PASS })
    git(root, "add", "-A")
    git(root, "commit", "-qm", "init")
    const out = join(root, "out")
    const done = await runner(root, ["--out", out], { FOS_TSC_DIR: fakeTsc(0), RUN_TESTS_NO_RECORD: undefined })
    assert.equal(done.code, 0, done.out + done.err)
    assert.deepEqual(done.orch, [
      ["test-times", "record", "--probe"],
      ["test-times", "record", "--source", "local", "--summary", join(out, "summary.txt"), "--machine", '{"open":true,"reason":null,"cpuIdlePct":50,"memFreePct":50}'],
    ])
    assert.match(done.out, /로컬 기록: 남기지 못했다/)
  })

  test("--background 로 띄운 전체 실행은 부모가 기록하지 않고 넘겨받은 인자로 실행한 쪽이 기록한다", async () => {
    const root = gitRepo({ "tests/ok.spec.ts": PASS })
    const out = join(root, "out")
    const env = { FOS_TSC_DIR: fakeTsc(0), RUN_TESTS_NO_RECORD: undefined }
    const started = await runner(root, ["--background", "--out", out], env)
    assert.equal(started.code, 0, started.out + started.err)
    assert.deepEqual(started.orch, [])
    const run = await runner(root, started.calls[0].args.slice(1), env)
    assert.equal(run.code, 0, run.out + run.err)
    const done = await runner(root, ["--wait", out, "--max-wait", "60"])
    assert.equal(done.code, 0, done.out + done.err)
    assert.deepEqual(run.orch, [
      ["test-times", "record", "--probe"],
      ["test-times", "record", "--source", "local", "--summary", join(out, "summary.txt"), "--machine", '{"open":true,"reason":null,"cpuIdlePct":50,"memFreePct":50}'],
    ])
  })
})

describe("Node 컴파일 캐시", () => {
  function cacheWith(counts: Record<string, number>) {
    const dir = join(tempDir("run-tests-cache-"), "node-compile-cache")
    for (const [tag, count] of Object.entries(counts)) {
      mkdirSync(join(dir, tag), { recursive: true })
      for (let i = 0; i < count; i++) writeFileSync(join(dir, tag, i.toString(16).padStart(8, "0")), "x")
    }
    return dir
  }

  test("캐시 폴더는 checkout 안의 node_modules/.cache 이고 NODE_COMPILE_CACHE 를 받았으면 바꾸지 않는다", () => {
    assert.equal(compileCacheDir("/repo/wt"), "/repo/wt/node_modules/.cache/node-compile-cache")
    assert.deepEqual(compileCacheEnv("/repo/wt", {}), { NODE_COMPILE_CACHE: "/repo/wt/node_modules/.cache/node-compile-cache" })
    assert.deepEqual(compileCacheEnv("/repo/wt", { NODE_COMPILE_CACHE: "/elsewhere" }), {})
  })

  test("항목 수가 상한과 같으면 남기고 하나라도 넘으면 비운다", () => {
    assert.equal(shouldResetCompileCache(COMPILE_CACHE_MAX_ENTRIES), false)
    assert.equal(shouldResetCompileCache(COMPILE_CACHE_MAX_ENTRIES + 1), true)
    assert.equal(shouldResetCompileCache(0, 0), false)
    assert.equal(shouldResetCompileCache(3, 2), true)
  })

  test("항목 수는 node 버전 폴더마다 센 것을 더하고, 캐시 폴더가 없으면 0 이다", () => {
    const dir = cacheWith({ "v24.22.1-arm64-aaaa-501": 3, "v24.21.0-arm64-bbbb-501": 2 })
    writeFileSync(join(dir, "stray-file"), "x")
    assert.equal(countCompileCacheEntries(dir), 5)
    assert.equal(countCompileCacheEntries(join(dir, "missing")), 0)
  })

  test("상한을 넘은 캐시 폴더는 통째로 지우고, 상한 안이면 항목을 하나도 지우지 않는다", () => {
    const over = cacheWith({ "v24.22.1-arm64-aaaa-501": 4 })
    assert.deepEqual(trimCompileCache(over, 3), { entries: 4, reset: true })
    assert.equal(existsSync(over), false)
    const under = cacheWith({ "v24.22.1-arm64-aaaa-501": 3 })
    assert.deepEqual(trimCompileCache(under, 3), { entries: 3, reset: false })
    assert.equal(countCompileCacheEntries(under), 3)
    assert.deepEqual(trimCompileCache(join(under, "missing"), 3), { entries: 0, reset: false })
  })

  test("하위 폴더에서 실행하면 저장소 루트의 node_modules/.cache 에 캐시를 쓴다", async () => {
    const root = gitRepo({ "t/a.spec.mjs": PASS })
    const done = await runner(join(root, "t"), ["a.spec.mjs"], { NODE_COMPILE_CACHE: undefined })
    assert.equal(done.code, 0, done.out + done.err)
    assert.equal(done.calls[0].options.env?.NODE_COMPILE_CACHE, compileCacheDir(realpathSync(root)))
  })
})
