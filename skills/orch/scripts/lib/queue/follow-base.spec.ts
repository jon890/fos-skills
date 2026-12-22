// 기준 브랜치 따라가기 판단을 메모리 git 으로 본다. 프로세스를 띄우지 않는다
import assert from "node:assert/strict"
import { test } from "node:test"
import { followBase } from "./follow-base.ts"
import type { GitRun } from "./follow-base.ts"

const HEAD = "a".repeat(40)
const REMOTE = "b".repeat(40)

// branch, rev-parse, merge-base, merge 에 답하는 가짜. ancestors 는 `<조상> <자손>` 쌍이다
function fakeGit(o: { branch?: string; head?: string; remote?: string; ancestors?: string[]; mergeErr?: string }): { git: GitRun; calls: string[] } {
  const calls: string[] = []
  const git: GitRun = (args) => {
    calls.push(args.join(" "))
    if (args[0] === "branch") return { code: 0, out: `${o.branch ?? "main"}\n`, err: "" }
    if (args[0] === "rev-parse") {
      const sha = args.includes("HEAD") ? (o.head ?? HEAD) : o.remote
      return sha ? { code: 0, out: `${sha}\n`, err: "" } : { code: 1, out: "", err: "" }
    }
    if (args[0] === "merge-base") return { code: (o.ancestors ?? []).includes(`${args[2]} ${args[3]}`) ? 0 : 1, out: "", err: "" }
    if (args[0] === "merge") return o.mergeErr ? { code: 1, out: "", err: o.mergeErr } : { code: 0, out: "", err: "" }
    throw new Error(`예상하지 못한 git 호출: ${args.join(" ")}`)
  }
  return { git, calls }
}

test("주 checkout 이 기준 브랜치가 아니면 아무 커밋도 읽지 않고 건드리지 않는다", () => {
  const { git, calls } = fakeGit({ branch: "feature/x", remote: REMOTE })
  assert.deepEqual(followBase(git, "main", true), { kind: "other-branch", current: "feature/x" })
  assert.deepEqual(calls, ["branch --show-current"])
})

test("origin 이 HEAD 의 자손이면 apply 일 때 --ff-only 로 맞추고 범위를 돌려준다", () => {
  const { git, calls } = fakeGit({ remote: REMOTE, ancestors: [`${HEAD} ${REMOTE}`] })
  assert.deepEqual(followBase(git, "main", true), { kind: "updated", range: "aaaaaaaa..bbbbbbbb" })
  assert.ok(calls.includes("merge --ff-only -q origin/main"))
})

test("apply 가 아니면 맞추지 않고 할 일로만 알린다", () => {
  const { git, calls } = fakeGit({ remote: REMOTE, ancestors: [`${HEAD} ${REMOTE}`] })
  assert.equal(followBase(git, "main", false).kind, "would-update")
  assert.ok(!calls.some((c) => c.startsWith("merge ")))
})

test("로컬에만 있는 커밋이 있으면 원격 변경이 들어 있는지에 따라 ahead 와 diverged 로 나눈다", () => {
  assert.equal(followBase(fakeGit({ remote: REMOTE, ancestors: [`${REMOTE} ${HEAD}`] }).git, "main", true).kind, "ahead")
  assert.equal(followBase(fakeGit({ remote: REMOTE }).git, "main", true).kind, "diverged")
})

test("같은 커밋이면 current, origin 을 읽지 못하면 no-ref 다", () => {
  assert.equal(followBase(fakeGit({ remote: HEAD }).git, "main", true).kind, "current")
  assert.equal(followBase(fakeGit({}).git, "main", true).kind, "no-ref")
})

test("작업 중인 변경과 겹쳐 git 이 fast-forward 를 거절하면 그 오류를 failed 로 돌려준다", () => {
  const { git } = fakeGit({ remote: REMOTE, ancestors: [`${HEAD} ${REMOTE}`], mergeErr: "error: Your local changes to the following files would be overwritten by merge" })
  const got = followBase(git, "main", true)
  assert.equal(got.kind, "failed")
  assert.match(got.kind === "failed" ? got.error : "", /would be overwritten/)
})
