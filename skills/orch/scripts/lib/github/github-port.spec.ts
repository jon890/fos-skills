// GitHub 포트를 고르는 자리(github(), withGitHub)와 옛 글을 만드는 함수(failureText, renderShape)를 본다.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { GhOffline, GhRateLimit, withGhRateLimitErrors, withGhRetryableErrors } from "./gh-call.ts"
import { withRunAsync } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { ghPort } from "./gh-port.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { failureText, github, renderShape, withGitHub } from "./port.ts"

const SCRIPTS = dirname(fileURLToPath(import.meta.url))

// 스레드 명령(bash -c)을 띄우지 않고 그 명령이 낸 결과로 답한다. 받은 argv 를 calls 에 남긴다
function bashAnswer(result: Partial<RunResult>, calls: string[][] = []) {
  return async (argv: string[]): Promise<RunResult> => {
    calls.push(argv)
    return { code: 0, stdout: "", stderr: "", timedOut: false, ...result }
  }
}

describe("포트 고르기", () => {
  test("withGitHub 밖이면 gh 구현, 안이면 준 포트를 쓴다", async () => {
    assert.equal(github(), ghPort)
    const memory = new MemoryGitHub()
    assert.equal(
      withGitHub(memory, () => github()),
      memory,
    )
    assert.equal(
      await withGitHub(memory, async () => {
        await Promise.resolve()
        return github()
      }),
      memory,
      "await 뒤에도 준 포트가 남아야 한다",
    )
    assert.equal(github(), ghPort)
  })

  // 새 프로세스에서 port.ts 만 읽어도 기본값이 gh 구현인지는, port.ts 가 gh 구현을 값으로 직접 import 하는지로 본다.
  // 모듈을 읽는 순서와 순환 import 의 live binding 은 Node 의 ESM 동작으로 본다
  test("port.ts 는 gh 구현을 값으로 직접 import 해 gh 구현을 따로 읽지 않아도 github() 의 기본값이 된다", () => {
    const source = readFileSync(join(SCRIPTS, "port.ts"), "utf8")
    assert.match(source, /^import \{ ghPort \} from ["']\.\/gh-port\.ts["']$/m)
    assert.match(source, /return ports\.getStore\(\) \?\? ghPort/)
  })
})

describe("옛 글", () => {
  const failure = { code: 1, stdout: "out", stderr: " HTTP 404 \n", command: "gh pr view 5" }

  test("failureText 는 ghJson 이 내던 종료 코드 글과 JSON 아님 글을 그대로 만든다", () => {
    assert.equal(failureText({ kind: "exit", ...failure }), "gh pr view 5 가 종료 코드 1 로 끝났다: HTTP 404")
    assert.equal(failureText({ kind: "skipped", ...failure, stderr: "" }), "gh pr view 5 가 종료 코드 1 로 끝났다: out")
    assert.equal(failureText({ kind: "parse", ...failure, code: 0 }), "gh pr view 5 의 출력이 JSON 이 아니다")
  })

  test("renderShape 는 pr view --jq 꼴마다 끝 줄바꿈을 뗀 옛 출력과 같은 글을 만든다", () => {
    assert.equal(renderShape(".mergeable", { mergeable: "MERGEABLE" }), "MERGEABLE")
    assert.equal(renderShape(".isDraft", { isDraft: false }), "false")
    assert.equal(renderShape(".url", {}), "null")
    assert.equal(renderShape('.mergeCommit.oid // ""', { mergeCommit: null }), "")
    assert.equal(renderShape('.mergeCommit.oid // ""', { mergeCommit: { oid: "abc" } }), "abc")
    assert.equal(renderShape("{title, author: .author.login, isDraft} | tojson", { title: "t", author: { login: "octo" }, isDraft: true }), '{"title":"t","author":"octo","isDraft":true}')
    assert.equal(renderShape(".", { state: "OPEN" }), '{"state":"OPEN"}')
    assert.throws(() => renderShape(".a.b", {}), /알 수 없는 PR 필드 꼴/)
  })
})

describe("한도만 던지는 방식", () => {
  const view = (memory: MemoryGitHub) => memory.pulls.view("7", "state")

  test("머지 큐의 방식은 한도만 던지고 연결 실패는 실패 값으로 돌려준다", () => {
    const memory = new MemoryGitHub().failNext("pulls.view", { kind: "rateLimit" }).failNext("pulls.view", { kind: "offline" })
    assert.throws(() => withGhRateLimitErrors(() => view(memory)), GhRateLimit)
    assert.equal(withGhRateLimitErrors(() => view(memory)).ok, false)
  })

  test("머지 전 검사의 방식은 지금처럼 둘 다 던지고, 그 밖의 호출은 둘 다 실패 값으로 돌려준다", () => {
    const memory = new MemoryGitHub()
    for (let i = 0; i < 2; i++) memory.failNext("pulls.view", { kind: "rateLimit" }).failNext("pulls.view", { kind: "offline" })
    assert.throws(() => withGhRetryableErrors(() => view(memory)), GhRateLimit)
    assert.throws(() => withGhRetryableErrors(() => view(memory)), GhOffline)
    assert.equal(view(memory).ok, false)
    assert.equal(view(memory).ok, false)
  })
})

describe("미해결 스레드 명령의 실패", () => {
  const ref = { host: "github.com", slug: "o/r" }
  const pr = { number: "7", branch: "feat" }
  const limited = "gh: API rate limit already exceeded"

  test("재시도 모드에서 한도 오류면 gh 구현과 메모리 모델 모두 GhRateLimit 을 던진다", async () => {
    const calls: string[][] = []
    const command = `echo "${limited}" >&2; exit 1`
    await assert.rejects(
      withRunAsync(bashAnswer({ code: 1, stderr: `${limited}\n` }, calls), () => withGhRetryableErrors(() => ghPort.pulls.unresolvedThreads(ref, pr, command))),
      GhRateLimit,
    )
    assert.deepEqual(calls, [["bash", "-c", command]])
    const memory = new MemoryGitHub().failNext("pulls.unresolvedThreads", { kind: "exit", stderr: `${limited}\n` })
    await assert.rejects(
      withGhRetryableErrors(() => memory.pulls.unresolvedThreads(ref, pr, "echo 0")),
      GhRateLimit,
    )
  })

  test("한도가 아닌 실패는 두 구현 모두 bash -c 명령 이름의 exit 실패다", async () => {
    const command = 'echo "gh: Resource not accessible (HTTP 403)" >&2; exit 1'
    const memory = new MemoryGitHub().failNext("pulls.unresolvedThreads", { kind: "exit", stderr: "gh: Resource not accessible (HTTP 403)\n" })
    const fromGh = await withRunAsync(bashAnswer({ code: 1, stderr: "gh: Resource not accessible (HTTP 403)\n" }), () => ghPort.pulls.unresolvedThreads(ref, pr, command))
    for (const got of [fromGh, await memory.pulls.unresolvedThreads(ref, pr, command)]) {
      assert.equal(got.ok, false)
      assert.equal(!got.ok && got.failure.kind, "exit")
      assert.equal(!got.ok && got.failure.command, `bash -c ${command}`)
    }
  })
})
