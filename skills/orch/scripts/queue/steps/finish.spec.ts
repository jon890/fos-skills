// after-queue 를 내기 전에 주 checkout 의 기준 브랜치를 맞추는 판단을 메모리 git 으로 본다. 프로세스를 띄우지 않는다
import assert from "node:assert/strict"
import { test } from "node:test"
import type { GitRun } from "../../lib/queue/follow-base.ts"
import { syncBaseForHook } from "./finish.ts"

const OLD = "1".repeat(40)
const MERGED = "2".repeat(40)

// 머지 큐가 PR 을 머지한 뒤의 주 checkout. 로컬 main 은 OLD, origin/main 은 fetch 뒤에 MERGED 가 된다
function checkout(o: { branch?: string; fetchErr?: string; localOnly?: boolean; mergeErr?: string } = {}): { git: GitRun; calls: string[]; head: () => string } {
  const calls: string[] = []
  let head = o.localOnly ? "3".repeat(40) : OLD
  let remote = OLD
  const git: GitRun = (args) => {
    calls.push(args.join(" "))
    switch (args[0]) {
      case "branch":
        return { code: 0, out: `${o.branch ?? "main"}\n`, err: "" }
      case "fetch":
        if (o.fetchErr) return { code: 128, out: "", err: o.fetchErr }
        remote = MERGED
        return { code: 0, out: "", err: "" }
      case "rev-parse":
        return { code: 0, out: `${args.includes("HEAD") ? head : remote}\n`, err: "" }
      case "merge-base":
        return { code: args[2] === OLD && args[3] === MERGED ? 0 : 1, out: "", err: "" }
      case "merge":
        if (o.mergeErr) return { code: 1, out: "", err: o.mergeErr }
        head = remote
        return { code: 0, out: "", err: "" }
    }
    throw new Error(`예상하지 못한 git 호출: ${args.join(" ")}`)
  }
  return { git, calls, head: () => head }
}

test("머지 뒤 주 checkout 의 main 을 먼저 fast-forward 해 after-queue 가 머지한 스크립트로 돈다", () => {
  const c = checkout()
  const got = syncBaseForHook(c.git, "main")
  assert.equal(got.run, true)
  assert.match(got.line ?? "", /기준 브랜치 fast-forward main 11111111\.\.22222222/)
  assert.equal(c.head(), MERGED)
  assert.deepEqual(c.calls.slice(0, 2), ["branch --show-current", "fetch -q origin main"])
})

test("작업 중인 변경이 받을 파일과 겹쳐 fast-forward 가 거절되면 옛 스크립트로 돌지 않게 after-queue 를 부르지 않는다", () => {
  const got = syncBaseForHook(checkout({ mergeErr: "error: Your local changes would be overwritten by merge" }).git, "main")
  assert.equal(got.run, false)
  assert.match(got.line ?? "", /돌리지 않는다: main 브랜치를 fast-forward 하지 못했다.*would be overwritten.*직접 다시 돌린다/)
})

test("로컬 main 에 origin 에 없는 커밋이 있어 갈라졌으면 after-queue 를 부르지 않는다", () => {
  const got = syncBaseForHook(checkout({ localOnly: true }).git, "main")
  assert.equal(got.run, false)
  assert.match(got.line ?? "", /origin\/main 에 없는 커밋이 있어 fast-forward 할 수 없다/)
})

test("origin 을 받아 오지 못하면 머지한 커밋인지 확인할 수 없어 after-queue 를 부르지 않는다", () => {
  const got = syncBaseForHook(checkout({ fetchErr: "fatal: unable to access" }).git, "main")
  assert.equal(got.run, false)
  assert.match(got.line ?? "", /받아 오지 못했다\(fatal: unable to access\)/)
})

test("origin 을 받다가 ref 잠금이 부딪히면 다시 받고, 끝까지 풀리지 않으면 after-queue 를 부르지 않는다", () => {
  const lost = `error: cannot lock ref 'refs/remotes/origin/main': is at ${MERGED} but expected ${OLD}`
  const sync = (failures: number) => {
    const c = checkout()
    let fetches = 0
    const got = syncBaseForHook((args) => (args[0] === "fetch" && ++fetches <= failures ? { code: 1, out: "", err: lost } : c.git(args)), "main")
    return { ...got, fetches, head: c.head() }
  }
  const again = sync(2)
  assert.deepEqual([again.run, again.fetches, again.head], [true, 3, MERGED])
  const stuck = sync(Infinity)
  assert.equal(stuck.run, false)
  assert.equal(stuck.fetches, 4)
  assert.match(stuck.line ?? "", /받아 오지 못했다\(error: cannot lock ref/)
})

test("주 checkout 이 다른 브랜치면 fetch 도 하지 않고 지금처럼 after-queue 를 돌린다", () => {
  const c = checkout({ branch: "feature/x" })
  const got = syncBaseForHook(c.git, "main")
  assert.equal(got.run, true)
  assert.match(got.line ?? "", /feature\/x 에 있어 기준 브랜치\(main\)를 맞추지 않고/)
  assert.deepEqual(c.calls, ["branch --show-current"])
})
