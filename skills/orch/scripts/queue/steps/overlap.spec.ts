// 겹침 판정이 base 와 PR 브랜치를 받다가 ref 잠금이 부딪히면 다시 받는지, PR 브랜치와 이름이 같은 태그를 받지 않는지 본다. git 은 답을 정해 둔 함수다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { withRun } from "../../lib/proc.ts"
import type { Runner, RunResult } from "../../lib/proc.ts"
import type { Pr, StepContext } from "./model.ts"
import { StepState } from "./model.ts"
import { parseArgs } from "./options.ts"
import { fetchPrRefs } from "./overlap.ts"

const HEAD = "a".repeat(40)
const answer = (code = 0, stderr = ""): RunResult => ({ code, stdout: "", stderr, timedOut: false })
const lost = (ref: string) => answer(1, `error: cannot lock ref '${ref}': is at ${"1".repeat(40)} but expected ${"2".repeat(40)}\n`)

// 끝 인자가 target 인 fetch 를 앞의 failures 번 failed 로 끝낸다. PR HEAD 는 PR 브랜치를 받은 뒤에만 있다.
// 원격에 이름이 같은 태그가 있는 것으로 본다. 실제 git 처럼 이름만 적은 fetch 는 태그를 받고 0 으로 끝나 HEAD 가 오지 않는다
async function refs(target: string, failures: number, failed: RunResult) {
  const state = new StepState(parseArgs(["1"]))
  state.pr = { n: "1", base: "main", branch: "feat", ph: HEAD, cross: false } as Pr
  let fetches = 0
  let hasHead = false
  const git: Runner = (argv) => {
    if (argv.includes("cat-file")) return answer(hasHead ? 0 : 1)
    if (!argv.includes("fetch")) throw new Error(`예상하지 못한 호출: ${argv.join(" ")}`)
    if (argv.at(-1) === target && ++fetches <= failures) return failed
    hasHead ||= argv.at(-1) === BRANCH
    return answer()
  }
  const ok = await withRun(git, async () => fetchPrRefs({} as StepContext, state))
  return { ok, fetches }
}

const BASE = "+refs/heads/main:refs/remotes/origin/main"
const BRANCH = "refs/heads/feat"

test("PR 브랜치와 이름이 같은 태그가 있어도 브랜치를 받아 PR HEAD 를 찾는다", async () => {
  assert.deepEqual(await refs(BRANCH, 0, answer()), { ok: true, fetches: 1 })
})

test("base 와 PR 브랜치의 fetch 가 ref 잠금 충돌로 실패하면 다시 받는다", async () => {
  assert.deepEqual(await refs(BASE, 2, lost("refs/remotes/origin/main")), { ok: true, fetches: 3 })
  assert.deepEqual(await refs(BRANCH, 2, lost("refs/remotes/origin/feat")), { ok: true, fetches: 3 })
})

test("충돌이 아닌 fetch 실패는 되풀이하지 않고 판정하지 못한 것으로 둔다", async () => {
  const missing = answer(128, "fatal: couldn't find remote ref\n")
  assert.deepEqual(await refs(BASE, 1, missing), { ok: false, fetches: 1 })
  assert.deepEqual(await refs(BRANCH, 1, missing), { ok: false, fetches: 1 })
})
