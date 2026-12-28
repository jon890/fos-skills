// 겹침 판정이 base 와 PR 브랜치를 받다가 ref 잠금이 부딪히면 다시 받는지, PR 브랜치와 이름이 같은 태그를 받지 않는지 본다.
// 판정하지 못했을 때 겹치지 않은 것으로 답하지 않는지, 앞지르기가 큐의 겹침 옵션을 모두 쓰는지도 본다. git 은 답을 정해 둔 함수다.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { captureOutput } from "../../../../../modules/testkit/capture.ts"
import { withRun } from "../../lib/proc.ts"
import type { Runner, RunResult } from "../../lib/proc.ts"
import type { Pr, StepContext } from "./model.ts"
import { NotReady, StepState } from "./model.ts"
import { parseArgs } from "./options.ts"
import { aheadOf, blockedStill, blockUntilMoved, docsOnly, fetchPrRefs, needsUpdate, overlapFiles, overlapsDeferred, prFiles } from "./overlap.ts"
import { fakeWaits } from "../../../tests/helpers/fake-waits.ts"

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

test("base 와 PR 브랜치의 fetch 가 ref 잠금 충돌로 실패하면 다시 받는다", async (t) => {
  const waits = fakeWaits(t)
  assert.deepEqual(await refs(BASE, 2, lost("refs/remotes/origin/main")), { ok: true, fetches: 3 })
  assert.deepEqual(await refs(BRANCH, 2, lost("refs/remotes/origin/feat")), { ok: true, fetches: 3 })
  assert.deepEqual(waits, [100, 200, 100, 200])
})

test("충돌이 아닌 fetch 실패는 되풀이하지 않고 판정하지 못한 것으로 둔다", async () => {
  const missing = answer(128, "fatal: couldn't find remote ref\n")
  assert.deepEqual(await refs(BASE, 1, missing), { ok: false, fetches: 1 })
  assert.deepEqual(await refs(BRANCH, 1, missing), { ok: false, fetches: 1 })
})

// 갈라진 커밋은 mb 다. 파일 목록이 null 이면 그 diff 가 실패한다. movedFrom 은 이름을 바꾼 파일의 옛 경로로, 실제 git 처럼 --no-renames 를 주지 않은 diff 에서 빠진다
type History = { mine?: string[] | null; base?: string[] | null; movedFrom?: string; fetch?: false; mergeBase?: false; hasHead?: false; sha?: string }

function queue(args: string[] = [], history: History = {}) {
  const state = new StepState(parseArgs(["1", "--require-up-to-date", "--up-to-date-when", "overlap", ...args]))
  const pr = (over: Partial<Pr> = {}) => ({ n: "1", base: "main", branch: "feat", ph: HEAD, cross: false, judgedBase: null, ...over }) as Pr
  state.pr = pr()
  const calls: string[] = []
  const list = (files: string[] | null | undefined, line: string): RunResult => {
    if (files === null) return answer(128, "fatal: bad object\n")
    const shown = (files ?? []).filter((file) => file !== history.movedFrom || line.includes("--no-renames"))
    return { ...answer(), stdout: shown.map((file) => `${file}\n`).join("") }
  }
  const git: Runner = (argv) => {
    const line = argv.join(" ")
    calls.push(line)
    if (line.includes(" fetch ")) return answer(history.fetch === false ? 128 : 0)
    if (line.includes(" cat-file ")) return answer(history.hasHead === false ? 1 : 0)
    if (line.includes(" merge-base ")) return history.mergeBase === false ? answer(1) : { ...answer(), stdout: "mb\n" }
    if (line.includes(" rev-parse ")) return { ...answer(), stdout: `${history.sha ?? "base1"}\n` }
    if (line.endsWith(` mb ${HEAD}`)) return list(history.mine, line)
    if (line.endsWith(" mb origin/main")) return list(history.base, line)
    throw new Error(`예상하지 못한 호출: ${line}`)
  }
  const context = {} as StepContext
  // 판정 줄은 화면에 찍히므로 모아 둔다
  const run = <T>(step: (stepContext: StepContext, state: StepState) => T): T => captureOutput(() => withRun(git, () => step(context, state))).result
  return { state, pr, calls, run, history }
}

test("다른 저장소에서 온 PR 은 같은 이름의 브랜치가 아니라 PR ref 로 받고, HEAD 가 이미 있으면 받지 않는다", () => {
  const fetched = (over: Partial<Pr>, hasHead?: false) => {
    const q = queue([], { hasHead })
    q.state.pr = q.pr(over)
    q.run(fetchPrRefs)
    return q.calls.filter((line) => line.includes(" fetch ")).map((line) => line.split(" ").at(-1))
  }
  assert.deepEqual(fetched({ cross: true }, false), [BASE, "refs/pull/1/head"])
  assert.deepEqual(fetched({}, false), [BASE, BRANCH])
  assert.deepEqual(fetched({ cross: true }), [BASE])
})

test("한쪽이 이름을 바꾼 파일은 옛 경로로도 겹침을 본다", () => {
  assert.deepEqual(queue([], { mine: ["src/old.ts"], base: ["src/new.ts", "src/old.ts"], movedFrom: "src/old.ts" }).run(overlapFiles), ["src/old.ts"])
})

test("최신화 판정은 PR 과 base 가 함께 바꾼 공용 묶음을 겹친 것으로 본다", () => {
  const history = { mine: ["db/1.sql"], base: ["db/2.sql"] }
  assert.equal(queue([], history).run(needsUpdate), false)
  assert.equal(queue(["--shared-group", "migrations=^db/"], history).run(needsUpdate), true)
})

describe("판정하지 못했을 때", () => {
  const files = { mine: ["src/a.ts"], base: ["src/a.ts"] }

  test("받기, 공통 조상, 바뀐 파일 가운데 하나라도 읽지 못하면 겹친 파일이 없다고 답하지 않는다", () => {
    assert.deepEqual(queue([], files).run(overlapFiles), ["src/a.ts"])
    for (const broken of [{ fetch: false }, { hasHead: false }, { mergeBase: false }, { mine: null }, { base: null }] as History[])
      assert.equal(queue([], { ...files, ...broken }).run(overlapFiles), null, JSON.stringify(broken))
  })

  test("PR 이 바꾼 파일을 읽지 못하면 바꾼 파일이 없다고 답하지 않는다", () => {
    assert.deepEqual(queue([], files).run(prFiles), ["src/a.ts"])
    for (const broken of [{ fetch: false }, { mergeBase: false }, { mine: null }] as History[]) assert.equal(queue([], { ...files, ...broken }).run(prFiles), null, JSON.stringify(broken))
  })

  test("문서만 바꾼 PR 인지 읽지 못했거나 바꾼 파일이 없으면 문서 PR 로 보지 않는다", () => {
    const docs = (history: History) => queue(["--docs-glob", "docs/*,*.md"], history).run(docsOnly)
    assert.equal(docs({ mine: ["docs/a.png", "README.md"] }), true)
    for (const broken of [{ mine: ["docs/a.png"], mergeBase: false }, { mine: null }, { mine: [] }, { mine: ["docs/a.png", "src/a.ts"] }] as History[])
      assert.equal(docs(broken), false, JSON.stringify(broken))
  })

  test("PR HEAD 나 base 를 받지 못하면 최신화가 필요하다고 답하고, 판정한 base 를 적지 않는다", () => {
    for (const broken of [{ fetch: false }, { hasHead: false }] as History[]) {
      const q = queue([], { mine: ["src/a.ts"], base: ["src/b.ts"], ...broken })
      assert.deepEqual([q.run(needsUpdate), q.state.p.judgedBase], [true, null], JSON.stringify(broken))
    }
  })
})

describe("앞 PR 을 앞지를 때", () => {
  // 앞 PR #2 를 앞지르려는 PR 1 의 판정. passed 는 한도 때문에 지나온 PR #3 이 바꾼 파일이다
  function clash(mine: string[] | null, ahead: string[], { args = [], passed }: { args?: string[]; passed?: string[] | null } = {}) {
    const q = queue(args, { mine })
    q.state.against = { n: "2", files: ahead }
    if (passed !== undefined) q.state.passedOver = [{ n: "3", files: passed }]
    return q.run(overlapsDeferred)
  }

  test("내 파일이나 앞 PR 의 파일을 읽지 못하면 앞지르지 않는다", () => {
    assert.equal(clash(null, ["src/b.ts"]), "#2 과 겹치는지 판정하지 못했다")
    assert.equal(clash(["src/a.ts"], ["src/b.ts"], { passed: null }), "#3 과 겹치는지 판정하지 못했다")
  })

  test("앞지르기가 아니면 바꾼 파일을 읽지 않고 겹치지 않은 것으로 답한다", () => {
    const q = queue([], { mine: null })
    assert.deepEqual([q.run(overlapsDeferred), q.calls], [null, []])
  })

  test("공용 경로, 공용 묶음, 모듈 폴더, 문서 glob, 모듈 묶음 옵션을 모두 쓴다", () => {
    const [web, api] = ["modules/web/a.ts", "modules/api/b.ts"]
    for (const [args, mine, ahead, clashes] of [
      [["--shared-paths", "^package-lock\\.json$"], ["package-lock.json"], [api], true],
      [["--shared-group", "migrations=^db/"], ["db/1.sql"], ["db/2.sql"], true],
      [["--unit-prefix", "apps/"], ["apps/web/a.ts"], ["apps/web/b.ts"], true],
      [["--docs-glob", "docs/*,*.md"], ["README.md", web], ["README.md", api], false],
      [["--unit-group", "web,api"], [web], [api], true],
    ] as [string[], string[], string[], boolean][]) {
      assert.equal(clash(mine, ahead) !== null, !clashes, `옵션이 없을 때 ${args[0]}`)
      assert.equal(clash(mine, ahead, { args }) !== null, clashes, args[0])
    }
  })
})

describe("겹침이나 최신화에 걸린 PR", () => {
  const apart = { mine: ["src/a.ts"], base: ["src/b.ts"] }

  // PR 1 이 앞 PR #2 뒤에 있다. 걸린 까닭은 by 이고, 차례를 고르는 쪽은 다른 PR 을 보고 있다
  function held(by: "update" | "docs" | "clash", history: History) {
    const q = queue([], history)
    q.state.remaining = [2, 1, 4]
    assert.throws(() => q.run((_, state) => blockUntilMoved(state, by, "걸렸다")), NotReady)
    const looking = q.pr({ n: "4", branch: "other", ph: "b".repeat(40) })
    q.state.pr = looking
    const against = { n: "9", files: ["src/z.ts"] }
    q.state.against = against
    const again = (files: string[]) => {
      const why = q.run((context, state) => blockedStill(context, state, "1", { n: "2", files }))
      assert.deepEqual([q.state.pr, q.state.against], [looking, against], "보던 PR 을 바꾸지 않는다")
      return why
    }
    return { ...q, again }
  }

  test("걸린 HEAD, base, 앞 PR 목록과 읽은 PR 을 적고, 넘겨받은 PR 은 적지 않는다", () => {
    const q = held("clash", apart)
    assert.deepEqual(q.state.blocked.get("1"), { head: HEAD, why: "걸렸다", checks: false, until: { by: "clash", sha: "base1", ahead: "2", pr: q.pr() } })
    const given = queue([], apart)
    given.state.expectHead = HEAD
    assert.throws(() => given.run((_, state) => blockUntilMoved(state, "clash", "걸렸다")), NotReady)
    assert.equal(given.state.blocked.size, 0)
  })

  test("앞 PR 과 겹쳐 걸렸으면 지금 차례 PR 과 다시 비교해, 풀렸을 때만 놓아준다", () => {
    const q = held("clash", apart)
    q.history.sha = "base2"
    q.state.remaining = [2, 3, 1]
    assert.match(q.again(["src/a.ts"]) ?? "", /^#2 과 겹친다\(/)
    const { why, until } = q.state.blocked.get("1")!
    assert.match(why, /^#2 과 겹친다\(/)
    // 다시 걸린 때의 base 와 앞 PR 목록으로 고쳐 적어, 그대로인 동안 다시 판정하지 않는다
    assert.deepEqual([until?.by, until?.sha, until?.ahead], ["clash", "base2", "2,3"])
    assert.equal(q.again(["src/c.ts"]), null)
  })

  test("최신화에 걸렸으면 base 와의 겹침을 다시 보고, 앞 PR 과의 겹침으로 답하지 않는다", () => {
    const q = held("update", { mine: ["src/a.ts"], base: ["src/a.ts"] })
    assert.equal(q.again(["src/c.ts"]), "걸렸다")
    q.history.base = ["src/b.ts"]
    assert.equal(q.again(["src/a.ts"]), null)
  })

  test("문서 PR 의 갱신에 걸렸거나 걸린 기록이 없으면 git 을 부르지 않고 처음부터 판정하게 한다", () => {
    const q = held("docs", { mine: ["docs/a.md"], base: ["docs/a.md"] })
    q.calls.length = 0
    assert.equal(q.again(["src/c.ts"]), null)
    q.state.blocked.clear()
    assert.equal(q.again(["src/c.ts"]), null)
    assert.deepEqual(q.calls, [])
  })

  test("앞 PR 목록은 그 PR 앞까지이고, 큐에 없는 PR 은 비어 있다", () => {
    const { state } = queue()
    state.remaining = [2, 3, 1, 4]
    assert.deepEqual([aheadOf(state, "1"), aheadOf(state, "2"), aheadOf(state, "9")], ["2,3", "", ""])
  })
})
