// PR head 를 받아 전체 파일 목록을 구하는 readDiffNameStatus 의 fetch 를 본다. git 의 답은 실제 git 이 낸 문구를 옮겨 적었다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { withRun, type RunResult } from "../proc.ts"
import { fakeWaits } from "../../../tests/helpers/fake-waits.ts"
import { retryRefLock as readinessRetry } from "./merge-readiness.ts"
import { GITHUB_PR_FILES_MAX, readDiffNameStatus, retryRefLock, type DiffRef } from "./pr-files.ts"

const HEAD = "a".repeat(40)
const LOCK_LOST = `error: cannot lock ref 'refs/remotes/origin/feat': is at ${"1".repeat(40)} but expected ${"2".repeat(40)}\n`
const answer = (code = 0, stdout = "", stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })
const DIFF = Array.from({ length: GITHUB_PR_FILES_MAX }, (_, at) => `A\tgen/${at}.ts`).join("\n")

// 이름이 같은 태그가 있는 원격. 이름만 적은 fetch 는 태그를 받고 0 으로 끝나 PR 의 HEAD 가 오지 않는다. fail 은 fetch 의 실패를 정한다
function read(cross: boolean | undefined, fail: (ref: string, nth: number) => RunResult | null = () => null) {
  const fetched: string[] = []
  let hasHead = false
  const ref: DiffRef = { repo: "/r", base: "main", head: HEAD, branch: "feat", number: 7, ...(cross === undefined ? {} : { cross }) }
  const files = withRun(
    (argv) => {
      if (argv.includes("cat-file")) return answer(hasHead ? 0 : 1)
      if (!argv.includes("fetch")) return answer(0, DIFF)
      const spec = argv.at(-1)!
      fetched.push(spec)
      const failed = fail(spec, fetched.filter((one) => one === spec).length)
      if (!failed) hasHead ||= spec === "refs/heads/feat" || spec === "refs/pull/7/head"
      return failed ?? answer()
    },
    () => readDiffNameStatus(ref),
  )
  return { count: files?.length ?? null, fetched }
}

const BASE = "+refs/heads/main:refs/remotes/origin/main"

test("PR 브랜치와 이름이 같은 태그가 있어도 브랜치를 받아 전체 목록을 읽는다", () => {
  for (const cross of [false, undefined]) assert.deepEqual(read(cross), { count: GITHUB_PR_FILES_MAX, fetched: [BASE, "refs/heads/feat"] }, `cross ${cross}`)
})

test("fetch 가 ref 잠금 충돌로 실패하면 다시 받아 읽는다", (t) => {
  const waits = fakeWaits(t)
  const twice = (_ref: string, nth: number) => (nth <= 2 ? answer(1, "", LOCK_LOST) : null)
  assert.deepEqual(read(false, twice), { count: GITHUB_PR_FILES_MAX, fetched: [BASE, BASE, BASE, "refs/heads/feat", "refs/heads/feat", "refs/heads/feat"] })
  assert.deepEqual(waits, [100, 200, 100, 200])
})

test("잠금 충돌이 아닌 실패는 다시 받지 않고, cross 를 모르면 pull ref 를 받는다", () => {
  const gone = (ref: string) => (ref === "refs/heads/feat" ? answer(128, "", "fatal: couldn't find remote ref refs/heads/feat\n") : null)
  assert.deepEqual(read(false, gone), { count: null, fetched: [BASE, "refs/heads/feat"] })
  assert.deepEqual(read(undefined, gone), { count: GITHUB_PR_FILES_MAX, fetched: [BASE, "refs/heads/feat", "refs/pull/7/head"] })
})

test("merge-readiness 는 같은 재시도 함수를 내보내고, 잠금 충돌만 세 번까지 다시 받는다", (t) => {
  assert.equal(readinessRetry, retryRefLock)
  const waits = fakeWaits(t)
  const calls = (stderr: string): number => {
    let count = 0
    retryRefLock(() => (count++, answer(1, "", stderr)))
    return count
  }
  for (const [stderr, times] of [
    [LOCK_LOST, 4],
    ["error: cannot lock ref 'refs/remotes/origin/feat': reference already exists\n", 4],
    ["error: cannot lock ref 'refs/remotes/origin/feat': Unable to create '/r/.git/refs/remotes/origin/feat.lock': File exists.\n", 4],
    ["error: cannot lock ref 'refs/remotes/origin/x': 'refs/remotes/origin/x/y' exists; cannot create 'refs/remotes/origin/x'\n", 1],
    ["git@github.com: Permission denied (publickey).\n", 1],
  ] as const) {
    assert.equal(calls(stderr), times, stderr)
    // 다시 받는 사이마다 정한 간격만큼 쉰다
    assert.deepEqual(waits.splice(0), [100, 200, 300].slice(0, times - 1), stderr)
  }
})
