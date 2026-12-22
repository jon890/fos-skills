// 짧은 스크립트를 함수로 부르는 경계(lib/coordinator/captured-call.ts)와, 그 경계로 부르는 orch-request, board-approval 이
// 명령줄로 불렀을 때와 같은 결과를 내는지 본다. 프로세스를 띄우지 않는다.
// 명령줄 쪽은 스크립트의 main 을 같은 프로세스 실행(tests/helpers/in-process.ts)으로 부른다. git 은 저장소 위치만 답하는 가짜(repo-git.ts)다.
// 경계는 stdout 과 stderr 를 처음 부를 때 한 번 감싼다. 같은 프로세스 실행 안에서 처음 감싸면 끝난 뒤 그 감싸기가 사라지므로, 경계를 밖에서 먼저 한 번 부른다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { boardApproval, main as boardApprovalMain } from "../../board/board-approval.ts"
import { orchRequest, main as orchRequestMain } from "../../request/orch-request.ts"
import { callCaptured, callCapturedAsync } from "./captured-call.ts"
import { RECEIPT_ENV } from "./main-guard-context.ts"
import { run, withRun } from "../proc.ts"
import type { RunOptions, Runner } from "../proc.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import type { InProcessResult } from "../../../tests/helpers/in-process.ts"
import { repoGit, repoRunner } from "../../../tests/helpers/repo-git.ts"

callCaptured(() => 0, { timeoutMs: 1_000 })
const saved = { ORCH_DIR: process.env.ORCH_DIR, ORCA_TERMINAL_HANDLE: process.env.ORCA_TERMINAL_HANDLE }
let sandbox: string
let repo: string

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "captured-call-")))
  repo = join(sandbox, "repo")
  mkdirSync(repo)
  // git init 대신 .git 폴더 하나로 저장소로 읽게 한다(repo-git.ts)
  mkdirSync(join(repo, ".git"))
  mkdirSync(join(repo, ".orch"))
  process.env.ORCH_DIR = join(repo, ".orch")
  delete process.env.ORCA_TERMINAL_HANDLE
})
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(sandbox, { recursive: true, force: true })
})

// 함수 호출 쪽. 같은 프로세스 실행 밖에서 git 과 다른 명령을 가짜로 답한다. 가짜가 모르는 명령은 refused 에 남는다
function direct<T>(action: () => T): { value: T; refused: string[][] } {
  const refused: string[][] = []
  const refuse: Runner = (argv) => {
    refused.push(argv)
    return { code: 127, stdout: "", stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`, timedOut: false }
  }
  const git = repoGit(refuse)
  const value = withRun(git, () => withGitExec((args, opts) => git(["git", ...args], { cwd: opts.cwd } as RunOptions), action))
  return { value, refused }
}

// 명령줄 쪽의 결과를 경계의 결과 꼴로 바꾼다. 가짜가 모르는 명령(orca repo list 같은 것)은 양쪽 모두 거절(127)로 받는다
const asCli = (r: InProcessResult) => ({ code: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: false })

describe("함수로 부른 결과가 명령줄로 부른 결과와 같다", () => {
  test("orch-request: 사용법 오류, 받는 저장소 없음, 본문 파일 없음에서 종료 코드와 stdout, stderr 가 CLI 와 같다", async () => {
    const missing = join(sandbox, "missing-docs")
    const cases = [
      ["get", "--json"],
      ["get", "--to", missing, "--repo", repo, "--run", "r1", "--delivery-id", "d1", "--json"],
      ["send", "--to", missing, "--repo", repo, "--run", "r1", "--title", "제목", "--body-file", join(sandbox, "none.md"), "--delivery-id", "d1", "--json"],
    ]
    for (const args of cases) {
      const got = direct(() => orchRequest(args, { timeoutMs: 60_000 }))
      const cli = await inProcess(() => orchRequestMain(args), { runner: repoRunner })
      assert.deepEqual(got.value, asCli(cli), args.join(" "))
      assert.deepEqual(got.refused, cli.spawned, args.join(" "))
    }
  })

  test("board-approval: 기록 없는 카드 확인과 사용법 오류에서 종료 코드와 stdout, stderr 가 CLI 와 같다", async () => {
    for (const args of [["check", "knowledge-2026-12-12", "--version", "1", "--repo", repo], ["check"]]) {
      const got = direct(() => boardApproval(args, { timeoutMs: 60_000 }))
      const value = await got.value
      const cli = await inProcess(() => boardApprovalMain(args), { runner: repoRunner })
      assert.deepEqual(value, asCli(cli), args.join(" "))
      assert.deepEqual(got.refused, cli.spawned, args.join(" "))
    }
  })
})

describe("경계", () => {
  test("호출 안에서 쓴 stdout, stderr 는 결과로만 모이고, 예외는 그대로 던진다", () => {
    const got = callCaptured(
      () => {
        process.stdout.write("나감\n")
        process.stderr.write("오류\n")
        return 3
      },
      { timeoutMs: 10_000 },
    )
    assert.deepEqual(got, { code: 3, stdout: "나감\n", stderr: "오류\n", timedOut: false })
    assert.throws(
      () =>
        callCaptured(
          () => {
            throw new Error("깨짐")
          },
          { timeoutMs: 10_000 },
        ),
      /깨짐/,
    )
  })

  test("시간 한도를 넘긴 명령 실행은 자식을 끊었을 때처럼 124 와 timedOut 이다. 스크립트가 한도 오류를 잡아 1 로 끝나도 같다", async (t) => {
    // 명령 실행은 남은 시간을 제한으로 받는다. 가짜는 받은 제한을 남기고, 실제 실행이 그 제한을 다 쓰고 끊겼을 때처럼 시계를 넘기고 시간 초과로 답한다
    let clock = 1_000
    t.mock.method(performance, "now", () => clock)
    const limits: (number | undefined)[] = []
    const slow: Runner = (_argv, opts = {}) => {
      limits.push(opts.timeoutMs)
      clock += opts.timeoutMs ?? 0
      return { code: 124, stdout: "", stderr: "", timedOut: true }
    }
    assert.deepEqual(
      withRun(slow, () => callCaptured(() => run(["sleep", "5"]).code, { timeoutMs: 200 })),
      { code: 124, stdout: "", stderr: "", timedOut: true },
    )
    const caught = await withRun(slow, () =>
      callCapturedAsync(
        async () => {
          try {
            run(["sleep", "5"])
            return 0
          } catch {
            process.stderr.write("잡음\n")
            return 1
          }
        },
        { timeoutMs: 200 },
      ),
    )
    assert.equal(caught.code, 124)
    assert.equal(caught.timedOut, true)
    assert.equal(limits.length, 2)
    for (const limit of limits) assert.ok(limit !== undefined && limit > 0 && limit <= 200, `남은 시간이 아닌 제한을 받았다: ${limit}`)
  })

  test("호출이 남긴 메인 가드 우회 영수증 환경 변수는 끝나면 원래 값으로 돌아간다", () => {
    const before = process.env[RECEIPT_ENV]
    try {
      delete process.env[RECEIPT_ENV]
      callCaptured(
        () => {
          process.env[RECEIPT_ENV] = '{"남김":1}'
          return 0
        },
        { timeoutMs: 10_000 },
      )
      assert.equal(process.env[RECEIPT_ENV], undefined)
      process.env[RECEIPT_ENV] = "원래"
      callCaptured(
        () => {
          process.env[RECEIPT_ENV] = '{"남김":1}'
          return 0
        },
        { timeoutMs: 10_000 },
      )
      assert.equal(process.env[RECEIPT_ENV], "원래")
    } finally {
      if (before === undefined) delete process.env[RECEIPT_ENV]
      else process.env[RECEIPT_ENV] = before
    }
  })
})
