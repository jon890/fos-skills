// lib/pr/conflicts.ts 의 충돌 찾기. git 은 부른 명령에 맞춰 답하는 가짜, GitHub 는 메모리 모델이 답한다

import assert from "node:assert/strict"
import { test } from "node:test"
import { baseHead, fetchPrHead, findConflicts } from "./conflicts.ts"
import { withGitHub } from "../github/port.ts"
import type { PrFacts } from "../github/types.ts"
import { withRun } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"

const oid = (number: number) => number.toString(16).padStart(40, "0")

// 목록의 맨 끝 PR(번호 count)만 충돌한다. 메모리 모델은 번호가 작은 순으로 목록을 준다
function find(count: number) {
  const prs: Record<string, PrFacts> = {}
  for (let number = 1; number <= count; number++) {
    prs[number] = {
      state: "OPEN",
      title: `PR ${number}`,
      headRefName: `b${number}`,
      headRefOid: oid(number),
      baseRefName: "main",
      isCrossRepository: false,
      isDraft: false,
      author: { login: "dev" },
      url: `https://github.com/o/r/pull/${number}`,
    }
  }
  const runner = (argv: string[]): RunResult => {
    if (argv[0] !== "git") throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
    const done = (code: number, stdout = "") => ({ code, stdout, stderr: "", timedOut: false })
    if (argv.includes("rev-parse")) return done(0, `${"f".repeat(40)}\n`)
    if (argv.includes("merge-tree")) return argv.includes(oid(count)) ? done(1, `${"e".repeat(40)}\nshared.ts\n\nCONFLICT\n`) : done(0, `${"e".repeat(40)}\n`)
    return done(0)
  }
  return withGitHub(new MemoryGitHub({ prs }), () => withRun(runner, () => findConflicts("/repo", "main")))
}

test("열린 PR 이 200개를 넘어도 목록 뒤쪽 PR 의 충돌을 찾는다", () => {
  const got = find(201)
  assert.ok(got.ok)
  assert.deepEqual(
    got.found.map((one) => one.pr.number),
    [201],
  )
  assert.equal(got.clean.length, 200)
})

test("열린 PR 목록이 조회 상한에서 잘리면 전체를 본 것으로 치지 않는다", () => {
  const got = find(1000)
  assert.equal(got.ok, false)
})

test("원격에 PR 브랜치와 같은 이름의 태그가 있어도 브랜치의 HEAD 를 받는다", () => {
  const head = oid(7)
  const remote: Record<string, string> = { "refs/tags/feat": oid(1), "refs/heads/feat": head }
  const local = new Set<string>()
  const runner = (argv: string[]): RunResult => {
    const done = (code: number) => ({ code, stdout: "", stderr: "", timedOut: false })
    if (argv.includes("cat-file")) return done(local.has(argv.at(-1)!.replace("^{commit}", "")) ? 0 : 1)
    if (!argv.includes("fetch")) throw new Error(`테스트가 모르는 명령이다: ${argv.join(" ")}`)
    // git 은 짧은 이름을 태그에서 먼저 찾는다(gitrevisions 의 refname 규칙)
    const ref = argv.at(-1)!
    const got = [ref, `refs/tags/${ref}`, `refs/heads/${ref}`].find((name) => Object.hasOwn(remote, name))
    if (got) local.add(remote[got])
    return done(got ? 0 : 128)
  }
  const pr = { number: 7, headRefName: "feat", headRefOid: head, isCrossRepository: false }
  assert.deepEqual(
    withRun(runner, () => fetchPrHead("/repo", pr)),
    { ok: true },
  )
})

test("기준 브랜치만 받고, 다른 프로세스와 ref 잠금이 부딪히면 다시 받는다", () => {
  const sha = oid(9)
  const lost = `error: cannot lock ref 'refs/remotes/origin/main': is at ${oid(1)} but expected ${oid(2)}`
  for (const [stderr, failures, fetches, ok] of [
    [lost, 2, 3, true],
    [lost, 9, 4, false],
    ["fatal: unable to access", 1, 1, false],
  ] as const) {
    const calls: string[] = []
    const runner = (argv: string[]): RunResult => {
      const at = argv.indexOf("fetch")
      if (at < 0) return { code: 0, stdout: `${sha}\n`, stderr: "", timedOut: false }
      calls.push(argv.slice(at).join(" "))
      return calls.length <= failures ? { code: 1, stdout: "", stderr, timedOut: false } : { code: 0, stdout: "", stderr: "", timedOut: false }
    }
    const got = withRun(runner, () => baseHead("/repo", "main"))
    assert.deepEqual(calls, Array(fetches).fill("fetch -q origin +refs/heads/main:refs/remotes/origin/main"))
    assert.deepEqual(got, ok ? { ok: true, sha } : { ok: false, error: `git fetch origin main 실패: ${stderr}` })
  }
})

test("묶음 머지의 임시 브랜치에서 연 PR 은 충돌해도 내지 않고, 이름이 같은 fork 의 PR 은 낸다", () => {
  const pull = (number: number, isCrossRepository: boolean): PrFacts => ({
    state: "OPEN",
    title: `PR ${number}`,
    headRefName: `orch/batch/b1-${number}`,
    headRefOid: oid(number),
    baseRefName: "main",
    isCrossRepository,
    isDraft: false,
    author: { login: "dev" },
    url: `https://github.com/o/r/pull/${number}`,
  })
  const done = (code: number, stdout = ""): RunResult => ({ code, stdout, stderr: "", timedOut: false })
  const runner = (argv: string[]): RunResult => {
    if (argv.includes("rev-parse")) return done(0, `${"f".repeat(40)}\n`)
    return argv.includes("merge-tree") ? done(1, `${"e".repeat(40)}\nshared.ts\n\nCONFLICT\n`) : done(0)
  }
  const got = withGitHub(new MemoryGitHub({ prs: { 1: pull(1, false), 2: pull(2, true) } }), () => withRun(runner, () => findConflicts("/repo", "main")))
  assert.ok(got.ok)
  assert.deepEqual([got.found.map((one) => one.pr.number), got.clean], [[2], []])
})
