// 전후 측정 명령 `orch test-times bench`(scripts/test-times/bench.ts) 테스트.
// 기준 복사본의 Git 명령과 측정 실행에는 가짜의 결과를 넣는다. 자식 프로세스를 띄우지 않는다(test-speed 스펙 DECISION20).

import assert from "node:assert/strict"
import type { ChildProcess, spawn, SpawnOptions } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { after, describe, test } from "node:test"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { cpuCommand, cpuRunner, heavyCommand, main, makeBaseCopy, bench, order, parseArgs, parseCpu, nodeLogPassCount, passCount, render, testCounts, type RunResult } from "./bench.ts"

const roots: string[] = []
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

function temp(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bench-spec-")))
  roots.push(root)
  return root
}

function repo() {
  const root = temp()
  const base = "a".repeat(40)
  writeFileSync(join(root, "package.json"), "{}\n")
  writeFileSync(join(root, "side.txt"), "after")
  mkdirSync(join(root, "node_modules", "dep"), { recursive: true })
  mkdirSync(join(root, "한글 폴더", "node_modules"), { recursive: true })

  const calls: { args: string[]; cwd: string }[] = []
  function runGit(args: string[], cwd: string) {
    calls.push({ args, cwd })
    const success = (out = "") => ({ ok: true, out, err: "" })
    if (args[0] === "rev-parse") {
      if (args[1] === "--show-toplevel") return success(root)
      if (args[2] === `${base}^{commit}`) return success(base)
      return { ok: false, out: "", err: "기준 커밋이 없다" }
    }
    if (args[0] === "clone") {
      mkdirSync(join(args[5], ".git"), { recursive: true })
      return success()
    }
    if (args[0] === "checkout") {
      assert.equal(args[3], base)
      assert.ok(existsSync(join(cwd, ".git")))
      writeFileSync(join(cwd, "package.json"), "{}\n")
      writeFileSync(join(cwd, "side.txt"), "before")
      return success()
    }
    // 진짜 git 은 -z 가 없으면 한글 경로를 따옴표로 감싸 8진수로 낸다
    if (args[0] === "ls-files")
      return success(args.includes("-z") ? "package.json\0한글 폴더/package.json\0" : 'package.json\n"\\355\\225\\234\\352\\270\\200 \\355\\217\\264\\353\\215\\224/package.json"')
    return assert.fail(`가짜 Git 에 없는 호출 ${args.join(" ")}`)
  }
  return { root, base, runGit, calls }
}

describe("순서와 표", () => {
  test("쪽마다 N 번을 before 부터 번갈아 돈다", () => {
    assert.deepEqual(order(2), ["before", "after", "before", "after"])
    assert.equal(order(3).length, 6)
  })

  test("통과 수는 run-tests, node --test, Playwright 요약 가운데 마지막 줄에서 읽고 없으면 null 이다", () => {
    assert.equal(passCount("통과 a.spec.ts 1.0s\n결과: 통과 12, 실패 0, 전체 12, 걸린 시간 3.0s\n"), 12)
    assert.equal(passCount("ℹ tests 5\nℹ pass 4\nℹ fail 1\n"), 4)
    assert.equal(passCount("# pass 7\n"), 7)
    assert.equal(passCount("  9 passed (3.2s)\n"), 9)
    assert.equal(passCount("결과: 통과 1, 실패 0\n결과: 통과 3, 실패 0\n"), 3)
    assert.equal(passCount("nothing here"), null)
  })

  const ran = (n: number, tail: string) => `..s\n----------------------------------------------------------------------\nRan ${n} tests in 0.003s\n\n${tail}\n`

  test("Python unittest 요약은 통과 수를 계산하지 않고 Ran 수와 건너뜀 수를 그대로 읽는다", () => {
    assert.deepEqual(testCounts(ran(5, "OK")), { ran: 5, skipped: 0 })
    assert.deepEqual(testCounts(ran(10, "FAILED (failures=2, errors=1, skipped=3)")), { ran: 10, skipped: 3 })
    assert.deepEqual(testCounts("Ran 1 test in 0.000s\n\nOK\n"), { ran: 1, skipped: 0 })
    assert.equal(passCount(ran(5, "OK (skipped=2)")), null)
    assert.equal(testCounts("Ran 5 tests in 0.003s\n"), null)
  })

  test("Python 의 클래스 건너뜀과 subTest 결과는 Ran 수에서 빼지 않는다", () => {
    // 통과 3개와 setUpClass 에서 건너뛴 클래스 하나
    assert.deepEqual(testCounts(ran(3, "OK (skipped=1)")), { ran: 3, skipped: 1 })
    // 테스트 하나의 subTest 가 두 번 건너뛰거나 세 번 실패
    assert.deepEqual(testCounts(ran(1, "OK (skipped=2)")), { ran: 1, skipped: 2 })
    assert.deepEqual(testCounts(ran(1, "FAILED (failures=3)")), { ran: 1, skipped: 0 })
  })

  test("Python 실행은 전후 모두 통과 칸에 실행 수와 건너뜀 수를 같은 꼴로 적는다", async () => {
    const { root, base, runGit } = repo()
    for (const [tail, cell] of [
      ["OK (skipped=1)", "실행 3 (건너뜀 1)"],
      ["OK", "실행 3"],
    ]) {
      const done = await bench(
        { base, runs: 1, repo: root, keep: false, slot: false, command: ["python3"] },
        () => {},
        runGit,
        async () => ({ seconds: 1, cpu: null, code: 0, output: ran(3, tail) }),
      )
      rmSync(done.lines.at(-1)!.replace("로그: ", ""), { recursive: true, force: true })
      for (const line of done.lines.slice(2, 4)) assert.ok(line.endsWith(`| ${cell} | 0 |`), line)
    }
  })

  test("run-tests 처럼 끝 줄이 파일 수여도 결과 폴더 node.log 의 테스트 수를 통과 칸으로 읽는다", () => {
    const dir = temp()
    writeFileSync(join(dir, "node.log"), "ℹ tests 100\nℹ pass 100\nℹ fail 0\n")
    const text = `결과 폴더: ${dir} (node 파일 6개, 동시 4개)\n결과: 통과 6, 실패 0, 전체 6, 걸린 시간 3.0s\n`
    assert.equal(nodeLogPassCount(text), 100)
    assert.equal(nodeLogPassCount("결과: 통과 6, 실패 0\n"), null)
    assert.equal(nodeLogPassCount(`결과 폴더: ${join(dir, "none")} (node 파일 1개)\n`), null)
  })

  test("한쪽에 실패한 실행이 있으면 그쪽 요약 줄에 실패한 순서와 비교 무의미 경고를 붙인다", () => {
    const lines = render([
      { index: 1, side: "before", seconds: 12, cpu: null, load: 1, passed: null, code: 1 },
      { index: 2, side: "after", seconds: 4, cpu: null, load: 1, passed: 5, code: 0 },
    ])
    assert.equal(lines[4], "before: 가장 작은 값 12.0s, 가운데 값 12.0s, CPU -, 실패한 실행 1회(1번)라 비교 무의미")
    assert.equal(lines[5], "after: 가장 작은 값 4.0s, 가운데 값 4.0s, CPU -")
  })

  test("표는 실행마다 순서, 쪽, 시간, CPU 시간, 부하, 통과, 종료 코드 칸을 내고 쪽마다 가장 작은 값과 가운데 값 줄을 붙인다", () => {
    const results: RunResult[] = [
      { index: 1, side: "before", seconds: 10, cpu: 20.5, load: 2, passed: 5, code: 0 },
      { index: 2, side: "after", seconds: 4, cpu: 8, load: 2.5, passed: 5, code: 0 },
      { index: 3, side: "before", seconds: 12, cpu: 30.25, load: 3, passed: null, code: 1 },
      { index: 4, side: "after", seconds: 6, cpu: 9, load: 1, passed: 5, code: 0 },
    ]
    assert.deepEqual(render(results), [
      "| 순서 | 쪽 | 시간(초) | CPU(초) | 부하(1분) | 통과 | 종료 코드 |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      "| 1 | before | 10.0 | 20.50 | 2.0 | 5 | 0 |",
      "| 2 | after | 4.0 | 8.00 | 2.5 | 5 | 0 |",
      "| 3 | before | 12.0 | 30.25 | 3.0 | - | 1 |",
      "| 4 | after | 6.0 | 9.00 | 1.0 | 5 | 0 |",
      "before: 가장 작은 값 10.0s, 가운데 값 11.0s, CPU 가장 작은 값 20.50s, CPU 가운데 값 25.38s, 실패한 실행 1회(3번)라 비교 무의미",
      "after: 가장 작은 값 4.0s, 가운데 값 5.0s, CPU 가장 작은 값 8.00s, CPU 가운데 값 8.50s",
    ])
  })

  test("CPU 시간을 재지 못한 실행은 칸에 - 를 내고, 요약 줄은 잰 실행의 값만 쓴다", () => {
    const lines = render([
      { index: 1, side: "before", seconds: 3, cpu: 2, load: 1, passed: 5, code: 0 },
      { index: 2, side: "before", seconds: 3, cpu: null, load: 1, passed: 5, code: 0 },
    ])
    assert.equal(lines[2], "| 1 | before | 3.0 | 2.00 | 1.0 | 5 | 0 |")
    assert.equal(lines[3], "| 2 | before | 3.0 | - | 1.0 | 5 | 0 |")
    assert.equal(lines[4], "before: 가장 작은 값 3.0s, 가운데 값 3.0s, CPU 가장 작은 값 2.00s, CPU 가운데 값 2.00s")
  })

  test("명령이 없거나 --runs 가 1 미만이면 인자 오류 문자열을 낸다", () => {
    assert.equal(typeof parseArgs(["--runs", "2"]), "string")
    assert.equal(typeof parseArgs(["--runs", "0", "--", "true"]), "string")
    assert.equal(typeof parseArgs(["--repo", "", "--", "true"]), "string")
    assert.deepEqual(parseArgs(["--base", "HEAD~1", "--runs", "2", "--no-slot", "--", "node", "-v"]), {
      base: "HEAD~1",
      runs: 2,
      repo: null,
      keep: false,
      slot: false,
      command: ["node", "-v"],
    })
  })
})

describe("기준 복사본", () => {
  test("복사본은 기준 커밋을 꺼낸 git 저장소이고 저장소의 node_modules 를 링크한다", () => {
    const { root, base, runGit, calls } = repo()
    const dir = join(temp(), "before")
    assert.deepEqual(makeBaseCopy(root, base, dir, runGit), { sha: base, linked: ["node_modules", "한글 폴더/node_modules"] })
    assert.deepEqual(calls, [
      { args: ["rev-parse", "--verify", `${base}^{commit}`], cwd: root },
      { args: ["clone", "-q", "--shared", "--no-checkout", root, dir], cwd: root },
      { args: ["checkout", "-q", "--detach", base], cwd: dir },
      { args: ["ls-files", "-z", "--", "package.json", "**/package.json"], cwd: root },
    ])
    assert.equal(readFileSync(join(dir, "side.txt"), "utf8"), "before")
    assert.equal(readFileSync(join(dir, "package.json"), "utf8"), "{}\n")
    assert.ok(lstatSync(join(dir, "node_modules")).isSymbolicLink())
    assert.ok(existsSync(join(dir, "node_modules", "dep")))
  })

  test("기준 커밋을 찾지 못하면 이유 문자열을 낸다", () => {
    const { root, runGit } = repo()
    const copy = makeBaseCopy(root, "no-such-ref", join(temp(), "before"), runGit)
    assert.match(String(copy), /기준 커밋을 찾지 못했다: no-such-ref/)
  })
})

// 프로세스를 띄우지 않는 가짜 실행. 띄운 명령과 연 파이프 수를 남기고, 정해 둔 결과를 순서대로 낸다
type Ending = { out?: string; err?: string; report?: string; code?: number | null; signal?: string; error?: boolean }

function fakeStart(endings: Ending[]) {
  const calls: { argv: string[]; pipes: number }[] = []
  function start(file: string, args: string[], options: SpawnOptions): ChildProcess {
    const ending = endings[calls.length] ?? assert.fail(`정해 두지 않은 실행 ${file}`)
    const pipes = options.stdio?.length ?? 0
    calls.push({ argv: [file, ...args], pipes })
    const streams = Array.from({ length: pipes }, () => Object.assign(new EventEmitter(), { setEncoding: () => {} }))
    const child = Object.assign(new EventEmitter(), { stdout: streams[1], stderr: streams[2], stdio: streams })
    setImmediate(() => {
      if (ending.error) return child.emit("error", new Error("ENOENT"))
      if (ending.out) streams[1].emit("data", ending.out)
      if (ending.err) streams[2].emit("data", ending.err)
      if (ending.report) streams[3].emit("data", ending.report)
      return child.emit("close", ending.code === undefined ? 0 : ending.code, ending.signal ?? null)
    })
    return child as unknown as ChildProcess
  }
  return { calls, start }
}

describe("CPU 시간", () => {
  const command = ["node", "-v"]
  const probed: Ending = { report: "0 0.01" }

  test("fd 3 의 user 와 sys 를 더하고, 비었거나 꼴이 다르면 null 이다", () => {
    assert.equal(parseCpu("1.5 0.25"), 1.75)
    assert.equal(parseCpu("0 0"), 0)
    assert.equal(parseCpu(""), null)
    assert.equal(parseCpu("x0 0"), null)
    assert.equal(parseCpu("1.5"), null)
  })

  test("잴 수 있으면 미리 한 번만 확인하고, 실행마다 감싼 명령의 CPU 시간을 낸다", async () => {
    const { calls, start } = fakeStart([probed, { report: "2 0.5" }, { report: "3 0.5" }])
    const run = cpuRunner(start)
    assert.equal((await run(command, "/")).cpu, 2.5)
    assert.equal((await run(command, "/")).cpu, 3.5)
    assert.deepEqual(calls.slice(1), [
      { argv: cpuCommand(command), pipes: 4 },
      { argv: cpuCommand(command), pipes: 4 },
    ])
    assert.deepEqual(cpuCommand(command).slice(-3), ["--", "node", "-v"])
  })

  test("감싸도 명령의 표준 출력, 표준 오류, 종료 코드를 그대로 내고 CPU 시간 값을 출력에 섞지 않는다", async () => {
    const { start } = fakeStart([probed, { out: "out\n", err: "err\n", report: "2 0.5", code: 7 }])
    const { output, code, cpu } = await cpuRunner(start)(command, "/")
    assert.deepEqual({ output, code, cpu }, { output: "out\nerr\n", code: 7, cpu: 2.5 })
  })

  test("명령을 찾지 못하면 종료 코드 127 이고 CPU 시간은 비운다", async () => {
    const { start } = fakeStart([probed, { report: "x0 0", code: 127 }])
    const { output, code, cpu } = await cpuRunner(start)(command, "/")
    assert.deepEqual({ output, code, cpu }, { output: "", code: 127, cpu: null })
  })

  for (const [name, probe] of [
    ["perl 이 없으면", { error: true }],
    ["perl 이 로캘 경고를 내면", { ...probed, err: "perl: warning: Setting locale failed.\n" }],
    ["perl 이 실패하면", { ...probed, code: 2 }],
    ["perl 이 CPU 시간을 내지 않으면", {}],
  ] as [string, Ending][]) {
    test(`${name} 명령을 감싸지 않고 돌려 CPU 시간만 비운다`, async () => {
      const { calls, start } = fakeStart([probe, { out: "v24\n", code: 3 }, { code: null, signal: "SIGTERM" }, { error: true }])
      const run = cpuRunner(start)
      const { output, code, cpu } = await run(command, "/")
      assert.deepEqual({ output, code, cpu }, { output: "v24\n", code: 3, cpu: null })
      assert.equal((await run(command, "/")).code, 128)
      assert.equal((await run(command, "/")).code, 127)
      assert.deepEqual(calls[1], { argv: command, pipes: 3 })
    })
  }
})

describe("자식의 파이프", () => {
  // 표준 입력, 출력, 오류를 진짜 스트림으로 준 가짜 자식
  function child() {
    const [stdin, stdout, stderr] = Array.from({ length: 3 }, () => new PassThrough())
    return Object.assign(new EventEmitter(), { stdin, stdout, stderr, stdio: [stdin, stdout, stderr] })
  }

  // 첫 실행(perl 확인)은 정한 결과로 끝내고, 그 뒤 실행에는 받은 옵션으로 만든 자식을 준다
  function runner(probe: Ending, make: (options: SpawnOptions) => EventEmitter) {
    const { calls, start } = fakeStart([probe])
    return cpuRunner((file, args, options) => (calls.length === 0 ? start(file, args, options) : (make(options) as unknown as ChildProcess)))
  }

  for (const [name, probe] of [
    ["CPU 시간을 잴 때", { report: "0 0.01" }],
    ["CPU 시간을 재지 못할 때", { error: true }],
  ] as [string, Ending][]) {
    test(`${name} 입력을 기다리는 명령도 빈 표준 입력을 받아 끝난다`, async () => {
      const run = runner(probe, (options) => {
        const fake = child()
        // cat 처럼 표준 입력이 비어 있거나 닫혀야 끝난다
        const close = () => fake.emit("close", 0, null)
        if (Array.isArray(options.stdio) && options.stdio[0] === "ignore") setImmediate(close)
        else fake.stdin.on("finish", close)
        return fake
      })
      const late = new Promise<"멈춤">((done) => setTimeout(() => done("멈춤"), 500))
      assert.notEqual(await Promise.race([run(["cat"], "/"), late]), "멈춤")
    })
  }

  for (const name of ["stdout", "stderr"] as const) {
    test(`글자 가운데에서 나뉘어 온 ${name} 의 한글을 깨뜨리지 않고 읽는다`, async () => {
      const run = runner({ error: true }, () => {
        const fake = child()
        const bytes = Buffer.from("결과: 통과 12, 실패 0")
        setImmediate(() => {
          fake[name].write(bytes.subarray(0, 1))
          setImmediate(() => {
            fake[name].end(bytes.subarray(1))
            fake[name].on("end", () => fake.emit("close", 0, null))
          })
        })
        return fake
      })
      const { output } = await run(["node"], "/")
      assert.equal(output, "결과: 통과 12, 실패 0")
      assert.equal(passCount(output), 12)
    })
  }
})

// Node 의 spawn 은 파일을 더 열 수 없으면(EMFILE) 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤, 다음 틱에 error 와 close 를 낸다
const starved = (() => {
  const child = new EventEmitter()
  process.nextTick(() => {
    child.emit("error", Object.assign(new Error("spawn perl EMFILE"), { code: "EMFILE" }))
    child.emit("close", -24, null)
  })
  return child
}) as unknown as typeof spawn

test("파일을 더 열 수 없어 명령을 띄우지 못하면(EMFILE) 띄우지 못한 다른 명령처럼 종료 코드 127 을 낸다", async () => {
  // CPU 시간을 재는 실행(perl 확인)과 재지 않는 실행이 모두 파이프 없는 자식을 받는다
  const { output, code, cpu } = await cpuRunner(starved)(["node", "-v"], "/")
  assert.deepEqual({ output, code, cpu }, { output: "", code: 127, cpu: null })
})

async function invoke(args: string[], options: Parameters<typeof main>[1] = {}) {
  let stdout = ""
  let stderr = ""
  const code = await main(args, {
    env: {},
    stdout: (text) => {
      stdout += text
    },
    stderr: (text) => {
      stderr += text
    },
    wrap: () => assert.fail("대기열을 부르면 안 된다"),
    measure: () => assert.fail("측정을 부르면 안 된다"),
    ...options,
  })
  const logs = /^로그: (.+)$/m.exec(stdout)?.[1]
  if (logs) roots.push(logs)
  return { code, stdout, stderr, logs }
}

describe("명령 경계", () => {
  test("before 와 after 를 번갈아 돌려 표를 내고, 실행마다 출력을 로그로 남기며, 측정이 끝나면 기준 복사본을 지운다", async () => {
    const { root, base, runGit } = repo()
    const sides: string[] = []
    const done = await invoke(["--repo", root, "--base", base, "--runs", "2", "--no-slot", "--", "node", "-v"], {
      measure: (opts, log) =>
        bench(opts, log, runGit, async (command, cwd) => {
          assert.deepEqual(command, ["node", "-v"])
          sides.push(readFileSync(join(cwd, "side.txt"), "utf8"))
          return { seconds: 0.1, cpu: 0.5, code: 0, output: "ℹ pass 3\n" }
        }),
    })
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(sides, ["before", "after", "before", "after"])
    const rows = done.stdout.trim().split("\n")
    assert.equal(rows[0], "| 순서 | 쪽 | 시간(초) | CPU(초) | 부하(1분) | 통과 | 종료 코드 |")
    assert.deepEqual(
      rows.slice(2, 6).map((row) => row.split(" | ").slice(1, 2).concat(row.split(" | ").slice(5))),
      [
        ["before", "3", "0 |"],
        ["after", "3", "0 |"],
        ["before", "3", "0 |"],
        ["after", "3", "0 |"],
      ],
    )
    assert.match(rows[6], /^before: 가장 작은 값 \d+\.\ds, 가운데 값 \d+\.\ds, CPU 가장 작은 값 0\.50s, CPU 가운데 값 0\.50s$/)
    assert.equal(rows.at(-2), `로그: ${done.logs}`)
    assert.equal(rows.at(-1), "다음: 동작을 바꾸지 않고, 빼거나 줄인 확인 항목을 PR 본문에 적는다(없으면 없다고 적는다)")
    assert.ok(done.logs, done.stdout)
    assert.equal(readFileSync(join(done.logs, "1-before.log"), "utf8"), "ℹ pass 3\n")
    assert.ok(existsSync(join(done.logs, "4-after.log")))
    const kept = /기준 복사본: (.+?) \(/.exec(done.stderr)?.[1]
    assert.ok(kept && !existsSync(kept), done.stderr)
  })

  test("실패한 실행이 있으면 종료 코드 1 이다", async () => {
    const { root, base, runGit } = repo()
    const done = await invoke(["--repo", root, "--base", base, "--runs", "1", "--no-slot", "--", "node"], {
      measure: (opts, log) => bench(opts, log, runGit, async (_command, cwd) => ({ seconds: 0.1, cpu: null, code: cwd === root ? 1 : 0, output: "" })),
    })
    assert.equal(done.code, 1, done.stderr)
    assert.match(done.stdout, /\| 2 \| after \| [\d.]+ \| - \| [\d.]+ \| - \| 1 \|/)
  })

  test("대기열은 측정할 명령을 환경으로 넘기고 자리를 받은 뒤 그 명령을 측정한다", async () => {
    const argv = ["--runs", "1", "--", "node", "run-tests.ts-marker.js"]
    const done = await invoke(argv, {
      runGit: () => ({ ok: true, out: "a".repeat(40), err: "" }),
      wrap: async (forwarded) => {
        const { args, env } = heavyCommand(forwarded)
        assert.deepEqual(args.slice(0, 3), ["slot", "heavy", "--"])
        assert.ok(!args.some((arg) => arg.includes("run-tests")), JSON.stringify(args))
        const wrapped = await invoke([], {
          env: { ...env, HEAVY_SLOT_HELD: "1" },
          measure: async (opts) => {
            assert.deepEqual(opts.command, ["node", "run-tests.ts-marker.js"])
            assert.equal(opts.runs, 1)
            return { lines: ["| 1 | before |"], code: 0 }
          },
        })
        assert.match(wrapped.stdout, /\| 1 \| before \|/, wrapped.stderr)
        return wrapped.code
      },
    })
    assert.equal(done.code, 0, done.stderr)
  })

  for (const [name, given, ref] of [
    ["지정한 HEAD", ["--base", "HEAD"], "HEAD"],
    ["기본값 origin/main", [], "origin/main"],
  ] as const) {
    test(`대기열에 넣은 뒤 ${name} 이 다른 커밋을 가리켜도 넣을 때의 커밋을 기준으로 비교한다`, async () => {
      const { root, base, runGit } = repo()
      let tip = base
      const moving: typeof runGit = (args, cwd) => (args[2] === `${ref}^{commit}` ? { ok: true, out: tip, err: "" } : runGit(args, cwd))
      const sides: string[] = []
      // 측정할 명령에 든 --base 와 -- 는 건드리지 않는다
      const command = ["node", "x.ts", "--base", "other", "--", "y"]
      const done = await invoke(["--repo", root, ...given, "--runs", "1", "--", ...command], {
        runGit: moving,
        wrap: async (forwarded) => {
          tip = "b".repeat(40)
          const wrapped = await invoke([], {
            env: { ...heavyCommand(forwarded).env, HEAVY_SLOT_HELD: "1" },
            measure: (opts, log) =>
              bench(opts, log, moving, async (got, cwd) => {
                assert.deepEqual(got, command)
                sides.push(readFileSync(join(cwd, "side.txt"), "utf8"))
                return { seconds: 0.1, cpu: null, code: 0, output: "" }
              }),
          })
          assert.match(wrapped.stderr, new RegExp(`= ${base.slice(0, 12)},`))
          return wrapped.code
        },
      })
      assert.equal(done.code, 0, done.stderr)
      assert.deepEqual(sides, ["before", "after"])
      assert.ok(done.stderr.includes(`비교 기준: ${ref} = ${base.slice(0, 12)}`), done.stderr)
    })
  }

  test("기준 커밋을 찾지 못하면 대기열에 넣지 않고 이유와 함께 종료 코드 2 다", async () => {
    const { root, runGit } = repo()
    const done = await invoke(["--repo", root, "--base", "no-such-ref", "--", "true"], { runGit })
    assert.equal(done.code, 2)
    assert.match(done.stderr, /기준 커밋을 찾지 못했다: no-such-ref/)
  })

  test("원격에서 돌게 되면 측정하지 않고 이유와 함께 종료 코드 2 다", async () => {
    const done = await invoke(["--", "true"], { env: { HEAVY_SLOT_HELD: "remote" } })
    assert.equal(done.code, 2)
    assert.match(done.stderr, /기준 커밋 이력이 없어/)
  })

  test("진입점은 orch test-times bench 를 bench.ts 로 넘기고 -- 뒤의 --full 까지 인자를 그대로 둔다", async () => {
    const args = ["--base", "HEAD", "--no-slot", "--", "node", "x.ts", "--full"]
    const done = await throughEntry((start) => orch(["test-times", "bench", ...args], start), temp())
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(
      done.started.map((s) => [s.script, s.args, s.env.ORCH_OUTPUT, s.env.ORCH_CONTEXT]),
      [["test-times/bench.ts", args, undefined, undefined]],
    )
  })

  test("명령 없이 부르면 사용법을 내고 종료 코드 2 다", async () => {
    const done = await invoke(["--no-slot"])
    assert.equal(done.code, 2)
    assert.match(done.stderr, /사용: orch test-times bench/)
  })
})
