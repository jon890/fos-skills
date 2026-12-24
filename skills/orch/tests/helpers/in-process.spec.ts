// in-process.ts 가 lib/proc 밖의 실행도 막는지 본다. 프로세스를 띄우지 않는다.
// child_process 감싸기는 실제 실행 앞에서 예외를 던지고, git-exec 는 runner 로 가므로 어느 테스트도 자식을 만들지 않는다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { promisify } from "node:util"

import { gitExec, withGitExec } from "../../../../modules/kit/git-exec.ts"
import { boardRoot } from "../../../../modules/work-board/path.ts"
import { testEnv } from "../../../../scripts/run-tests.ts"
import { clearSessionEnv, inProcess } from "./in-process.ts"

// 제품 코드처럼 child_process 를 직접 부르는 자리다. 이 파일의 호출은 감싸기가 막는다
const { execFile, spawnSync } = process.getBuiltinModule("node:child_process")

test("시계를 고정하면 Date.now 와 인자 없는 생성자가 같은 시각을 반환한다", async () => {
  const originalDate = Date
  const now = Date.UTC(2026, 11, 17)
  const result = await inProcess(
    () => {
      assert.equal(Date.now(), now)
      const date = new Date()
      assert.equal(date.getTime(), now)
      assert.ok(date instanceof Date)
      assert.ok(date instanceof originalDate)
      assert.equal(new Date(0).getTime(), 0)
      assert.equal(new Date(undefined as unknown as number).getTime(), NaN)
      assert.equal(Date.UTC(2026, 11, 17), now)
      assert.equal(Date.parse("2026-12-17T00:00:00Z"), now)
      return 0
    },
    { now },
  )
  assert.equal(result.code, 0, result.stderr)
  assert.equal(Date, originalDate)
})

test("시계를 고정한 호출이 예외로 끝나도 원래 Date 를 복원한다", async () => {
  const originalDate = Date
  const result = await inProcess(
    () => {
      throw new Error("시계 복원 확인")
    },
    { now: 0 },
  )
  assert.equal(result.code, 1)
  assert.equal(Date, originalDate)
})

test("같은 프로세스 호출 안에서 child_process 를 직접 부르면 띄우지 않고 inProcess 가 실패한다", async () => {
  await assert.rejects(
    inProcess(() => {
      try {
        // 제품 코드가 예외를 삼켜도 호출이 끝난 뒤 실패로 알린다
        spawnSync("git", ["status"])
      } catch {}
      return 0
    }),
    (error: Error) => error.message.includes("lib/proc 밖에서") && error.message.includes("git status"),
  )
})

test("promisify 한 execFile 도 호출 안에서는 띄우지 않고 실패한다", async () => {
  const run = promisify(execFile)
  await assert.rejects(
    inProcess(async () => {
      await run("perl", ["-e", "1"]).catch(() => undefined)
      return 0
    }),
    /perl -e 1/,
  )
})

test("보드 위치를 찾는 git 은 runner 로 가고, 답하면 그 작업 트리를 보드 자리로 쓴다", async () => {
  const seen: string[][] = []
  const result = await inProcess(
    () => {
      process.stdout.write(boardRoot("/work/sub", "/home/me"))
      return 0
    },
    {
      runner: (argv, opts, refuse) => {
        seen.push(argv)
        if (argv.join(" ") === "git rev-parse --show-toplevel" && opts.cwd === "/work/sub") return { code: 0, stdout: "/work\n", stderr: "", timedOut: false }
        return refuse(argv)
      },
    },
  )
  assert.equal(result.stdout, "/work")
  assert.deepEqual(seen, [["git", "rev-parse", "--show-toplevel"]])
  assert.deepEqual(result.spawned, [])
})

test("runner 가 답하지 않은 git 은 거절로 spawned 에 남고 실제 git 을 띄우지 않는다", async () => {
  const result = await inProcess(() => {
    const done = gitExec(["rev-parse", "--show-toplevel"], { cwd: "/nowhere" })
    process.stdout.write(String(done.code))
    return 0
  })
  assert.equal(result.stdout, "127")
  assert.deepEqual(result.spawned, [["git", "rev-parse", "--show-toplevel"]])
})

test("테스트가 withGitExec 로 먼저 준 git 실행은 inProcess 가 덮지 않는다", async () => {
  const result = await withGitExec(
    () => ({ code: 0, stdout: "/given\n", stderr: "" }),
    () =>
      inProcess(() => {
        process.stdout.write(boardRoot("/any", "/home/me"))
        return 0
      }),
  )
  assert.equal(result.stdout, "/given")
  assert.deepEqual(result.spawned, [])
})

test("직접 실행을 막은 뒤 다음 호출은 새 기록으로 시작한다", async () => {
  await assert.rejects(
    inProcess(() => {
      spawnSync("git", ["status"])
      return 0
    }),
    /git status/,
  )
  const next = await inProcess(() => 0)
  assert.deepEqual(next.spawned, [])
  assert.equal(next.code, 0)
})

test("도우미를 불러오면 실행한 셸의 세션 변수가 지워진다", async () => {
  process.env.ORCA_TERMINAL_HANDLE = "term_shell"
  process.env.ORCH_DIR = "/shell/orch"
  // 이미 불러온 모듈이라 다른 주소로 새로 불러온다
  await import(`${new URL("./in-process.ts", import.meta.url).href}?session-env`)
  assert.equal(process.env.ORCA_TERMINAL_HANDLE, undefined)
  assert.equal(process.env.ORCH_DIR, undefined)
})

test("지우는 변수는 테스트 실행기와 같다", () => {
  const shell = { PATH: "/bin", ORCA: "/bin/orca", ORCA_PANE_KEY: "p", ORCH_OUTPUT: "short", ORCH_DASHBOARD_REPOS: "/repo", HEAVY_LOCAL: "1", ORCAX: "x", MY_ORCH_DIR: "y" }
  const env: NodeJS.ProcessEnv = { ...shell }
  clearSessionEnv(env)
  assert.deepEqual(env, testEnv(shell))
})
