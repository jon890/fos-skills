// --remote-branches 가 원격 브랜치를 지우기 전에 보는 조건 가운데, 읽지 못한 목록과 이름이 같은 PR 과 판정한 뒤의 push 를 본다.
// 판정 표의 줄마다 지우고 남기는 테스트는 ../cleanup-sweep-remote.spec.ts 에 있다.
// 가짜 실행 파일, 상태와 공통 도우미는 tests/fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import { calls, exists, fx, git, has, lacks, remoteBranches, renamedWorktree, runSweep, worktree } from "../../../tests/fixtures/cleanup-sweep.ts"
import { breakLaunch } from "../../../tests/fixtures/temp-worktrees.ts"

const APPLY = ["--remote-branches", "--apply"]

// origin 에만 있는 브랜치를 parent 위의 새 커밋으로 만든다
function remoteOnly(name: string, parent = "origin/main"): string {
  const tree = git("-C", fx.repo, "rev-parse", `${parent}^{tree}`)
  const oid = git("-C", fx.repo, "commit-tree", tree, "-p", parent, "-m", name)
  git("-C", fx.repo, "push", "-q", "origin", `${oid}:refs/heads/${name}`)
  return oid
}

type Closed = { number: number; state?: "MERGED" | "CLOSED"; author?: string; isCrossRepository?: boolean | null }

// 닫힌 PR 하나. isCrossRepository 가 null 이면 응답에 그 칸이 없다
function closedPr(name: string, oid: string, { number, state = "MERGED", author = "me", isCrossRepository = false }: Closed): void {
  fx.closedPrs.push({ number, state, headRefName: name, headRefOid: oid, baseRefName: "main", author, ...(isCrossRepository === null ? {} : { isCrossRepository }) })
}

const kept = (name: string, out: string): void => assert.ok(remoteBranches().has(name), `원격 브랜치 ${name} 이 남아 있어야 한다:\n${out}`)
const deleted = (name: string, out: string): void => assert.ok(!remoteBranches().has(name), `원격 브랜치 ${name} 이 지워져야 한다:\n${out}`)

beforeEach(() => {
  fx.ghUser = "me"
})

describe("목록을 하나라도 읽지 못한 원격 브랜치 정리", () => {
  function twoAuthors(): void {
    mkdirSync(join(fx.repo, ".orch"), { recursive: true })
    writeFileSync(join(fx.repo, ".orch/config.json"), JSON.stringify({ pipeline: { authors: ["me", "other"] } }))
  }

  test("작성자가 둘이면 두 사람의 머지된 PR 브랜치를 모두 지운다", async () => {
    twoAuthors()
    closedPr("feat-mine", remoteOnly("feat-mine"), { number: 1 })
    closedPr("feat-other", remoteOnly("feat-other"), { number: 2, author: "other" })
    const out = await runSweep(APPLY)
    deleted("feat-mine", out)
    deleted("feat-other", out)
  })

  test("둘째 작성자의 PR 목록만 읽지 못해도 첫 작성자의 브랜치까지 남기고 2 로 끝난다", async () => {
    twoAuthors()
    closedPr("feat-mine", remoteOnly("feat-mine"), { number: 1 })
    fx.ghFailOn = ["--author other"]
    const out = await runSweep(APPLY, { code: 2 })
    has(out, "원격 브랜치 정리 건너뜀")
    has(calls(), '"author":"me"')
    kept("feat-mine", out)
  })

  test("fork 에서 왔는지 모르는 PR 이 섞여 있으면 다른 PR 의 브랜치도 남기고 2 로 끝난다", async () => {
    closedPr("feat-known", remoteOnly("feat-known"), { number: 1 })
    closedPr("feat-unknown", remoteOnly("feat-unknown"), { number: 2, isCrossRepository: null })
    const out = await runSweep(APPLY, { code: 2 })
    has(out, "원격 브랜치 정리 건너뜀: gh pr list --author me 의 PR 형식이 다르다")
    kept("feat-known", out)
    kept("feat-unknown", out)
  })

  test("띄우기 기록을 읽지 못하면 원격 브랜치를 남기고 파일 경로를 낸다", async () => {
    closedPr("feat-mine", remoteOnly("feat-mine"), { number: 1 })
    const file = breakLaunch("ctx_other")
    const out = await runSweep(APPLY)
    kept("feat-mine", out)
    has(out, `원격 브랜치 남김 feat-mine: 살아 있는 worker 가 있는지 모른다. 읽지 못한 기록이 있다: ${file}`)
  })

  test("원격의 브랜치 목록을 읽지 못하면 지울 것이 없다고 끝내지 않고 이유와 함께 2 로 끝난다", async () => {
    closedPr("feat-unlisted", remoteOnly("feat-unlisted"), { number: 1 })
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.includes("ls-remote") && args.includes("--heads") ? { code: 128, stdout: "", stderr: "fatal: unable to access\n", timedOut: false } : run(args, call))
    const out = await runSweep(APPLY, { code: 2 })
    fx.git.run = run
    has(out, "원격 브랜치 정리 건너뜀: git ls-remote 실패")
    kept("feat-unlisted", out)
  })

  for (const [label, broken] of [
    ["base", () => (fx.openBases = [null as unknown as string])],
    ["head", () => (fx.openHeads = [null as unknown as string])],
  ] as const) {
    test(`열린 PR 의 ${label} 이름을 모르면 그 브랜치를 지울 수 있어 모두 남기고 2 로 끝난다`, async () => {
      closedPr("feat-maybe-open", remoteOnly("feat-maybe-open"), { number: 1 })
      broken()
      const out = await runSweep(APPLY, { code: 2 })
      has(out, "원격 브랜치 정리 건너뜀: 열린 PR 목록의 형식이 다르다")
      kept("feat-maybe-open", out)
    })
  }
})

describe("head 이름이 같은 PR 이 여럿인 원격 브랜치", () => {
  for (const order of ["fork PR 이 먼저", "내 PR 이 먼저"]) {
    test(`fork PR 과 내 PR 이 이름을 함께 쓰면 남긴다: ${order}`, async () => {
      const oid = remoteOnly("feat-shared")
      const rows: Closed[] = [
        { number: 1, isCrossRepository: true },
        { number: 2, isCrossRepository: false },
      ]
      for (const row of order === "fork PR 이 먼저" ? rows : rows.toReversed()) closedPr("feat-shared", oid, row)
      const out = await runSweep(APPLY)
      has(out, "원격 브랜치 남김 feat-shared: fork 의 브랜치다")
      kept("feat-shared", out)
    })
  }

  for (const order of ["옛 PR 이 먼저", "새 PR 이 먼저"]) {
    test(`같은 이름으로 다시 연 PR 이 머지됐으면 지금 끝점의 PR 을 근거로 지운다: ${order}`, async () => {
      const old = remoteOnly("feat-again")
      const now = remoteOnly("feat-again", old)
      const rows: Array<[string, number]> = [
        [old, 1],
        [now, 2],
      ]
      for (const [oid, number] of order === "옛 PR 이 먼저" ? rows : rows.toReversed()) closedPr("feat-again", oid, { number })
      const out = await runSweep(APPLY)
      has(out, "원격 브랜치 삭제 feat-again (#2 MERGED)")
      deleted("feat-again", out)
    })
  }

  test("같은 커밋의 PR 을 닫고 새로 열어 머지했으면 닫은 PR 이 목록에 먼저 와도 지운다", async () => {
    const oid = remoteOnly("feat-reopened")
    closedPr("feat-reopened", oid, { number: 1, state: "CLOSED" })
    closedPr("feat-reopened", oid, { number: 2, state: "MERGED" })
    const out = await runSweep(APPLY)
    has(out, "원격 브랜치 삭제 feat-reopened (#2 MERGED)")
    deleted("feat-reopened", out)
  })
})

describe("아직 쓰는 원격 브랜치", () => {
  test("upstream 없이 push 한 워크트리의 원격 브랜치는 이름으로 찾아 남긴다", async () => {
    const path = worktree("feat-no-upstream", { push: false })
    git("-C", path, "push", "-q", "origin", "feat-no-upstream")
    closedPr("feat-no-upstream", git("-C", path, "rev-parse", "HEAD"), { number: 1 })
    const out = await runSweep(APPLY)
    exists(path, out)
    has(out, "원격 브랜치 남김 feat-no-upstream: 워크트리가 쓴다")
    kept("feat-no-upstream", out)
  })

  test("워크트리의 로컬 브랜치와 이름이 다른 upstream 도 남긴다", async () => {
    const path = renamedWorktree("local-name", "remote-name")
    closedPr("remote-name", git("-C", path, "rev-parse", "HEAD"), { number: 1 })
    const out = await runSweep(APPLY)
    exists(path, out)
    has(out, "원격 브랜치 남김 remote-name: 워크트리가 쓴다")
    kept("remote-name", out)
  })

  test("지워도 된다고 판정한 뒤 새 커밋이 push 되면 지우지 않고 다음 브랜치로 간다", async () => {
    const oid = remoteOnly("feat-raced")
    closedPr("feat-raced", oid, { number: 1 })
    closedPr("feat-next", remoteOnly("feat-next"), { number: 2 })
    const run = fx.git.run.bind(fx.git)
    let late = ""
    fx.git.run = (args, call) => {
      if (!late && args.includes("--delete") && args.at(-1) === "refs/heads/feat-raced") {
        late = "진행 중"
        late = remoteOnly("feat-raced", oid)
      }
      return run(args, call)
    }
    const out = await runSweep(APPLY)
    assert.equal(git("-C", fx.repo, "ls-remote", "--heads", "origin", "feat-raced").split(/\s+/)[0], late, out)
    has(out, "원격 브랜치 삭제 실패 feat-raced: ")
    lacks(out, "원격 브랜치 삭제 feat-raced")
    deleted("feat-next", out)
  })
})

test("전체 fetch 가 실패했어도 origin/main 이 원격과 같으면 다른 PR 에 합쳐 닫힌 브랜치를 지운다", async () => {
  const oid = remoteOnly("feat-folded")
  git("-C", fx.repo, "push", "-q", "origin", `${oid}:refs/heads/main`)
  git("-C", fx.repo, "fetch", "-q", "origin")
  closedPr("feat-folded", oid, { number: 1, state: "CLOSED" })
  const run = fx.git.run.bind(fx.git)
  fx.git.run = (args, call) => (args.includes("fetch") ? { code: 128, stdout: "", stderr: "fatal: unable to access\n", timedOut: false } : run(args, call))
  const out = await runSweep(APPLY)
  has(out, "원격 브랜치 삭제 feat-folded (#1 CLOSED)")
  deleted("feat-folded", out)
})
