import assert from "node:assert/strict"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { withRun } from "../proc.ts"
import type { RemoteCheck } from "./temp-commits.ts"
import { ownRefsCheck, worktreeRefs } from "./worktree-refs.ts"

let repo = ""

beforeEach(() => {
  repo = realpathSync(tempDir("worktree-refs-"))
})

// 등록 자리 하나. gitdir 는 그 안의 gitdir 파일에 적힌 글이다
function registered(name: string, gitdir: string | null): string {
  const at = join(repo, ".git", "worktrees", name)
  mkdirSync(at, { recursive: true })
  if (gitdir !== null) writeFileSync(join(at, "gitdir"), `${gitdir}\n`)
  return at
}

function read(path: string, missing: boolean, code = 0) {
  const asked: string[] = []
  const got = withRun(
    (argv) => {
      const line = argv.join(" ")
      if (line.includes("--git-common-dir")) return { code: 0, stdout: `${join(repo, ".git")}\n`, stderr: "", timedOut: false }
      asked.push(argv[argv.indexOf("-C") + 1])
      return { code, stdout: code ? "" : "abc commit refs/worktree/keep\n", stderr: code ? "fatal: missing object" : "", timedOut: false }
    },
    () => worktreeRefs(repo, path, missing),
  )
  return { got, asked }
}

const KEEP = { ok: true, refs: [{ sha: "abc", type: "commit", name: "refs/worktree/keep" }] }

describe("워크트리 전용 ref 읽기", () => {
  test("그 워크트리에서 읽는다", () => {
    assert.deepEqual(read("/wt", false), { got: KEEP, asked: ["/wt"] })
  })

  test("폴더가 사라졌으면 그 경로의 등록 자리에서 읽는다. 상대 경로로 적힌 등록과 깨진 자리도 가린다", () => {
    registered("broken", null)
    registered("other", join(repo, "other", ".git"))
    const mine = registered("mine", join(repo, "mine", ".git"))
    const near = registered("near", "../../../near/.git")
    assert.deepEqual(read(join(repo, "mine"), true), { got: KEEP, asked: [mine] })
    assert.deepEqual(read(join(repo, "near"), true), { got: KEEP, asked: [near] })
    assert.deepEqual(read(join(repo, "none"), true), { got: { ok: true, refs: [] }, asked: [] })
  })

  test("읽지 못하면 실패다", () => {
    const { got } = read("/wt", false, 128)
    assert.ok(!got.ok && got.reason.includes("missing object"))
  })
})

describe("전용 ref 의 판정", () => {
  const ref = (name: string, type = "commit") => ({ sha: name, type, name: `refs/worktree/${name}` })
  const kept = (sha: string): RemoteCheck => (sha === "on" ? { on: true } : sha === "off" ? { on: false } : { on: null, why: "조회 실패" })
  const state = (...refs: ReturnType<typeof ref>[]) => ownRefsCheck(refs, kept).state

  test("모두 다른 곳에 있으면 통과하고, 없는 것이 하나라도 있으면 막고, 모르면 모름이다", () => {
    assert.equal(state(), "pass")
    assert.equal(state(ref("on")), "pass")
    assert.equal(state(ref("on"), ref("unsure")), "unknown")
    assert.equal(state(ref("unsure"), ref("off")), "block")
  })

  test("커밋이 아닌 것을 가리키면 막는다", () => {
    assert.equal(state(ref("on", "blob")), "block")
  })
})
