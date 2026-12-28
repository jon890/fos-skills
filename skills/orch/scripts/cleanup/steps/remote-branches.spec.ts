// --remote-branches 가 원격 브랜치를 지우기 전에 보는 조건 가운데, 읽지 못한 목록과 이름이 같은 PR 과 판정한 뒤의 push 를 본다.
// 판정 표의 줄마다 지우고 남기는 테스트는 ../cleanup-sweep-remote.spec.ts 에 있다.
// 가짜 실행 파일, 상태와 공통 도우미는 tests/fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { beforeEach, describe, test, type TestContext } from "node:test"
import { calls, exists, fx, git, has, inWorld, lacks, makeRepo, remoteBranches, renamedWorktree, runSweep, worktree } from "../../../tests/fixtures/cleanup-sweep.ts"
import { breakLaunch } from "../../../tests/fixtures/temp-worktrees.ts"
import { savedText } from "../../lib/fs.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { editRemoteKeep } from "../../lib/cleanup/remote-keep.ts"
import { editCloudRecords, newCloudRecord } from "../../lib/cloud/records.ts"
import { pathOf } from "../../lib/paths.ts"
import { recordLaunch } from "../../lib/launch/launched.ts"

const APPLY = ["--remote-branches", "--apply"]

// origin 에만 있는 브랜치를 parent 위의 새 커밋으로 만든다
function remoteOnly(name: string, parent = "origin/main"): string {
  const tree = git("-C", fx.repo, "rev-parse", `${parent}^{tree}`)
  const oid = git("-C", fx.repo, "commit-tree", tree, "-p", parent, "-m", name)
  git("-C", fx.repo, "push", "-q", "origin", `${oid}:refs/heads/${name}`)
  return oid
}

type Closed = { number: number; state?: "MERGED" | "CLOSED"; author?: string; body?: string; isCrossRepository?: boolean | null }

// 닫힌 PR 하나. isCrossRepository 가 null 이면 응답에 그 칸이 없다
function closedPr(name: string, oid: string, { number, state = "MERGED", author = "me", body = "", isCrossRepository = false }: Closed): void {
  fx.closedPrs.push({ number, state, headRefName: name, headRefOid: oid, baseRefName: "main", author, body, ...(isCrossRepository === null ? {} : { isCrossRepository }) })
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

describe("닫힌 PR 의 원격 브랜치 남김 표시", () => {
  function marked(until: Parameters<typeof editRemoteKeep>[2]): void {
    closedPr("feat-kept", remoteOnly("feat-kept"), { number: 7, state: "CLOSED", body: editRemoteKeep("본문", null, until) })
  }

  test("직접 풀 때까지 남김 표시가 있으면 닫힌 PR 의 끝점이 같아도 남긴다", async () => {
    marked({ reason: "측정에 쓴다", until: { forever: true } })
    const out = await runSweep(APPLY)
    kept("feat-kept", out)
    has(out, "PR 에 남김 표시가 있다 (측정에 쓴다, 직접 풀 때까지)")
  })

  test("기다리는 PR 을 모두 머지했을 때만 브랜치를 지운다", async () => {
    marked({ reason: "연결한 작업을 기다린다", until: { prs: [11, 12] } })
    fx.prViews["11"] = { state: "OPEN" }
    fx.prViews["12"] = { state: "MERGED" }
    let out = await runSweep(APPLY)
    kept("feat-kept", out)
    has(out, "PR #11 머지까지")
    assert.equal(
      calls()
        .split("\n")
        .filter((line) => line.startsWith("pulls.viewJson 11 state ")).length,
      1,
    )
    fx.prViews["11"] = { state: "MERGED" }
    out = await runSweep(APPLY)
    deleted("feat-kept", out)
  })

  test("표시 형식이 깨졌거나 기다리는 PR 을 읽을 수 없으면 이유를 내고 남긴다", async () => {
    closedPr("feat-malformed", remoteOnly("feat-malformed"), { number: 8, state: "CLOSED", body: "본문\n<!-- orch-keep-branch { -->" })
    marked({ reason: "후속 작업", until: { prs: [44] } })
    const out = await runSweep(APPLY)
    kept("feat-malformed", out)
    kept("feat-kept", out)
    has(out, "브랜치 남김 표시 형식을 읽지 못했다")
    has(out, "기다리는 PR #44 상태를 읽지 못했다")
  })

  test("남김 표시를 여는 기호가 깨져도 표시의 이름이 있으면 브랜치를 남긴다", async () => {
    closedPr("feat-broken-marker", remoteOnly("feat-broken-marker"), {
      number: 7,
      state: "CLOSED",
      body: '본문\n<!- orch-keep-branch {"reason":"보관","until":{"forever":true}} -->',
    })
    const out = await runSweep(APPLY)
    kept("feat-broken-marker", out)
    has(out, "브랜치 남김 표시 형식을 읽지 못했다")
  })

  test("날짜 표시가 아직 지나지 않았으면 남기고, 지난 브랜치는 지운다", async () => {
    marked({ reason: "내일 다시 본다", until: { at: "2999-01-01T00:00:00.000Z" } })
    closedPr("feat-retired", remoteOnly("feat-retired"), {
      number: 9,
      state: "CLOSED",
      body: editRemoteKeep("", null, { reason: "당시 보관", until: { at: "2000-01-01T00:00:00.000Z" } }),
    })
    const out = await runSweep(APPLY)
    kept("feat-kept", out)
    deleted("feat-retired", out)
  })

  test("작성자로 읽은 목록 밖의 예전 닫힌 PR 에 남김 표시가 있으면 브랜치별로 찾아 남긴다", async () => {
    const tip = remoteOnly("feat-old-mark")
    closedPr("feat-old-mark", tip, { number: 101 })
    for (let n = 2; n <= 100; n++) closedPr(`gone-${n}`, tip, { number: 102 - n })
    closedPr("feat-old-mark", tip, { number: 1, state: "CLOSED", body: editRemoteKeep("", null, { reason: "이전 PR 에서 보관", until: { forever: true } }) })
    const out = await runSweep(APPLY)
    kept("feat-old-mark", out)
    has(out, "이전 PR 에서 보관")
  })
})

describe("PR 이력이 없는 원격 브랜치", () => {
  const format = "--format=%at%x00%ct%x00%ae"
  const old = Math.floor(Date.now() / 1000) - 8 * 86400
  const noreply = (login: string): string => [login, "users.noreply.github.com"].join("@")

  function identities(t: TestContext, byTip: Record<string, { email: string; time: number }> = {}): void {
    const real = fx.git.run.bind(fx.git)
    t.mock.method(fx.git, "run", (args: string[], call?: Parameters<typeof real>[1]) => {
      const at = args.indexOf(format)
      if (at < 0) return real(args, call)
      const result = real(
        args.map((arg) => (arg === format ? "--format=%H" : arg)),
        call,
      )
      const rows = result.stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((sha) => {
          const row = byTip[sha] ?? { time: old, email: noreply("123+me") }
          return `${row.time}\0${row.time}\0${row.email}\n`
        })
      return { ...result, stdout: rows.join("") }
    })
  }

  function folded(name: string): string {
    const tip = remoteOnly(name)
    git("-C", fx.repo, "push", "-q", "origin", `${tip}:refs/heads/main`)
    git("-C", fx.repo, "fetch", "-q", "origin")
    return tip
  }

  function squashRemote(name: string, extraFile = false): { tip: string; squash: string; base: string } {
    const base = git("-C", fx.repo, "rev-parse", "origin/main")
    const topic = worktree(name, { commits: 0 })
    writeFileSync(join(topic, "guide.md"), `작업에서 고친 글 ${name}\n`)
    git("-C", topic, "add", "guide.md")
    git("-C", topic, "commit", "-qm", "guide 변경")
    const shared = git("-C", topic, "rev-parse", "HEAD^{tree}")
    if (extraFile) {
      writeFileSync(join(topic, "module"), "서브모듈 자리\n")
      git("-C", topic, "add", "module")
      git("-C", topic, "commit", "-qm", "module 추가")
    }
    const tip = git("-C", topic, "rev-parse", "HEAD")
    const squash = git("-C", fx.repo, "commit-tree", shared, "-p", base, "-m", "기준에 넣은 작업")
    git("-C", topic, "push", "-q", "origin", name)
    git("-C", fx.repo, "push", "-q", "origin", `${squash}:refs/heads/main`)
    git("-C", fx.repo, "worktree", "remove", topic)
    git("-C", fx.repo, "branch", "-D", name)
    return { tip, squash, base }
  }

  test("다른 사람이 기준의 내 커밋에 붙인 빈 브랜치는 만든 사람을 알 수 없어서 남긴다", async (t) => {
    folded("feat/borrowed-tip")
    identities(t)
    const out = await runSweep(APPLY)
    kept("feat/borrowed-tip", out)
  })

  test("오래 쓰는 배포 브랜치 stg 는 내 커밋이 기준에 들어 있어도 남긴다", async (t) => {
    squashRemote("stg")
    identities(t)
    const out = await runSweep(APPLY)
    kept("stg", out)
  })

  test("작업 접두어처럼 보이는 이름으로 배포를 해도 작업 브랜치로 보고 지우지 않는다", async (t) => {
    for (const name of ["test-server", "docs-site", "build/prod", "ci-deploy"]) squashRemote(name)
    identities(t)
    const out = await runSweep(APPLY)
    for (const name of ["test-server", "docs-site", "build/prod", "ci-deploy"]) kept(name, out)
  })

  test("기준에서 squash 변경을 다시 되돌렸으면 이전 커밋에 변경이 남아도 브랜치를 지우지 않는다", async (t) => {
    const { squash, base } = squashRemote("feat/reverted")
    const tree = git("-C", fx.repo, "rev-parse", `${base}^{tree}`)
    const reverted = git("-C", fx.repo, "commit-tree", tree, "-p", squash, "-m", "변경 되돌림")
    git("-C", fx.repo, "push", "-q", "origin", `${reverted}:refs/heads/main`)
    identities(t)
    const out = await runSweep(APPLY)
    kept("feat/reverted", out)
  })

  test("변경 목록에서 무시한 서브모듈의 끝 커밋이 기준에 없으면 원격 브랜치를 남긴다", async (t) => {
    const { tip, base } = squashRemote("feat/hidden-gitlink", true)
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => {
      const done = run(args, call)
      if (args.includes("diff") && args.includes("--name-only") && args.includes(base) && args.includes(tip)) return { ...done, stdout: done.stdout.replace("module\0", "") }
      if (args.includes("ls-tree") && args.includes(tip)) return { ...done, stdout: done.stdout.replace(/100644 blob ([0-9a-f]+)\tmodule\0/, "160000 commit $1\tmodule\0") }
      return done
    }
    identities(t)
    const out = await runSweep(APPLY)
    kept("feat/hidden-gitlink", out)
  })

  test("내 오래된 브랜치의 변경이 기준에 들어 있으면 지우고 원본으로 되살릴 명령을 기록한다", async (t) => {
    const { tip } = squashRemote("feat/done")
    identities(t)
    const preview = await runSweep(["--remote-branches"])
    has(preview, "원격 브랜치를 지울 것 feat/done (PR 없음)")
    kept("feat/done", preview)
    const out = await runSweep(APPLY)
    deleted("feat/done", out)
    const recorded = JSON.parse(inWorld(() => savedText(stateFile(fx.repo, "remote-branches-history.jsonl"))!))
    assert.deepEqual({ name: recorded.name, tip: recorded.tip }, { name: "feat/done", tip })
    assert.equal(git("-C", fx.repo, "rev-parse", `refs/orch/remote-cleanup/${tip}`), tip)
    has(recorded.restore, `refs/orch/remote-cleanup/${tip}:refs/heads/feat/done`)
  })

  test("같은 변경을 여러 커밋에서 squash 해 기준에 넣었으면 원래 끝 커밋을 보관하고 지운다", async (t) => {
    const topic = worktree("feat/squashed", { commits: 2 })
    const tip = git("-C", topic, "rev-parse", "HEAD")
    const tree = git("-C", topic, "rev-parse", "HEAD^{tree}")
    const squash = git("-C", fx.repo, "commit-tree", tree, "-p", "origin/main", "-m", "기준에 넣은 작업")
    git("-C", fx.repo, "push", "-q", "origin", `${squash}:refs/heads/main`)
    git("-C", fx.repo, "worktree", "remove", topic)
    git("-C", fx.repo, "branch", "-D", "feat/squashed")
    identities(t)
    const out = await runSweep(APPLY)
    deleted("feat/squashed", out)
    assert.equal(git("-C", fx.repo, "rev-parse", `refs/orch/remote-cleanup/${tip}`), tip)
  })

  test("남의 끝 커밋, 남이 열었던 PR 의 브랜치, 7일이 안 된 내 브랜치는 모두 남긴다", async (t) => {
    const { tip: other } = squashRemote("feat/other")
    const { tip: young } = squashRemote("feat/young")
    const { tip: hasPr } = squashRemote("feat/theirs")
    closedPr("feat/theirs", hasPr, { number: 33, author: "other", state: "CLOSED" })
    identities(t, { [other]: { email: "other@example.org", time: old }, [young]: { email: noreply("me"), time: old + 2 * 86400 } })
    const out = await runSweep(APPLY)
    for (const name of ["feat/other", "feat/young", "feat/theirs"]) kept(name, out)
    has(calls(), '"head":"feat/theirs"')
  })

  test("기준에 없는 오래된 내 브랜치를 지우지 않고 끝점마다 목록에 한 번만 낸다", async (t) => {
    const tip = remoteOnly("feat/not-in-base")
    identities(t)
    const first = await runSweep(APPLY)
    kept("feat/not-in-base", first)
    has(first, "PR 없이 오래 남았다")
    const second = await runSweep(APPLY)
    kept("feat/not-in-base", second)
    lacks(second, "PR 없이 오래 남았다")
    remoteOnly("feat/not-in-base", tip)
    has(await runSweep(APPLY), "PR 없이 오래 남았다")
  })

  test("이름별 PR 조회에 실패하면 PR 이 있는지 모르는 브랜치를 지우지 않는다", async (t) => {
    squashRemote("feat/pr-unknown")
    identities(t)
    fx.ghFailOn = ["--state all --head feat/pr-unknown"]
    const out = await runSweep(APPLY, { code: 2 })
    kept("feat/pr-unknown", out)
    has(out, "원격 브랜치 정리 건너뜀")
  })

  test("같은 브랜치의 진행 중인 지시서가 있으면 기준에 들어간 브랜치와 닫힌 PR 의 브랜치를 남긴다", async (t) => {
    squashRemote("feat/active")
    closedPr("feat/active-pr", remoteOnly("feat/active-pr"), { number: 7, state: "CLOSED" })
    const path = inWorld(() => join(pathOf("specs", fx.repo), "active.md"))
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, "브랜치: `feat/active`\n브랜치: `feat/active-pr`\n")
    fx.tasks = [{ id: "task_running", status: "running", spec: path }]
    identities(t)
    const out = await runSweep(APPLY)
    kept("feat/active", out)
    kept("feat/active-pr", out)
    has(out, "진행 중인 작업이 쓴다")
  })

  test("진행 중인 작업의 지시서나 그 목록을 읽지 못하면 저장소의 삭제를 멈춘다", async (t) => {
    squashRemote("feat/unknown-work")
    identities(t)
    const missing = inWorld(() => join(pathOf("specs", fx.repo), "missing.md"))
    fx.tasks = [{ id: "task_running", status: "running", spec: missing }]
    let out = await runSweep(APPLY, { code: 2 })
    kept("feat/unknown-work", out)
    has(out, "지시서에서 브랜치를 읽지 못했다")
    fx.tasksFail = true
    out = await runSweep(APPLY, { code: 2 })
    kept("feat/unknown-work", out)
    has(out, "지시서 목록을 읽지 못했다")
  })

  test("다른 저장소의 경로처럼 보이는 글자가 오래된 Task 에 남아 있어도 이 저장소의 정리를 이어 간다", async () => {
    closedPr("feat/closed", remoteOnly("feat/closed"), { number: 7, state: "CLOSED" })
    fx.tasks = [{ id: "task_foreign", status: "running", spec: "확인 자료 /some-other-plan/phase-05.md /some-other-plan/phase-06.md" }]
    const out = await runSweep(APPLY)
    deleted("feat/closed", out)
    assert.equal(out.split("\n").filter((line) => line.includes("이 저장소 밖에서 읽지 못한 지시서 경로")).length, 1, out)
    has(out, "/some-other-plan/phase-05.md")
  })

  test("같은 원격을 받은 다른 체크아웃의 지시서가 쓰는 브랜치도 남긴다", async () => {
    closedPr("feat/other-clone", remoteOnly("feat/other-clone"), { number: 7, state: "CLOSED" })
    const clone = join(fx.tmp, "other-clone")
    git("clone", "-q", git("-C", fx.repo, "remote", "get-url", "origin"), clone)
    const spec = join(clone, ".orch", "specs", "held.md")
    mkdirSync(dirname(spec), { recursive: true })
    writeFileSync(spec, "브랜치: `feat/other-clone`\n")
    fx.tasks = [{ id: "task_other_clone", status: "running", spec }]
    fx.allWorkers = [{ taskId: "task_other_clone", dispatchId: "ctx_other_clone", dispatchStatus: "running", resource: { worktreeId: `repo-id::${clone}` } }]
    const out = await runSweep(APPLY)
    kept("feat/other-clone", out)
    has(out, "진행 중인 작업이 쓴다")
  })

  test("브랜치를 적지 않은 worker 도 다른 체크아웃의 현재 브랜치와 upstream 으로 찾아 보호한다", async () => {
    closedPr("feat/checked-out", remoteOnly("feat/checked-out"), { number: 7, state: "CLOSED" })
    closedPr("feat/its-upstream", remoteOnly("feat/its-upstream"), { number: 8, state: "CLOSED" })
    const clone = join(fx.tmp, "other-clone")
    const origin = git("-C", fx.repo, "remote", "get-url", "origin")
    git("clone", "-q", origin, clone)
    git("-C", clone, "config", "remote.origin.url", pathToFileURL(origin).href)
    git("-C", clone, "branch", "-q", "--track", "feat/checked-out", "origin/feat/its-upstream")
    git("-C", clone, "checkout", "-q", "feat/checked-out")
    fx.tasks = [{ id: "task_other_clone", status: "running", spec: "검사가 실패한 이유를 찾는다" }]
    fx.allWorkers = [{ taskId: "task_other_clone", dispatchId: "ctx_other_clone", dispatchStatus: "running", resource: { worktreeId: `repo-id::${clone}` } }]
    const out = await runSweep(APPLY)
    kept("feat/checked-out", out)
    kept("feat/its-upstream", out)
    has(out, "진행 중인 작업이 쓴다")
  })

  test("실행 중인 worker 의 작업 폴더에서 브랜치를 확인하지 못하면 닫힌 PR 의 브랜치도 남긴다", async () => {
    closedPr("feat/unknown-checkout", remoteOnly("feat/unknown-checkout"), { number: 7, state: "CLOSED" })
    fx.tasks = [{ id: "task_other_clone", status: "running", spec: "" }]
    fx.allWorkers = [{ taskId: "task_other_clone", dispatchId: "ctx_other_clone", dispatchStatus: "running", resource: { worktreeId: `repo-id::${join(fx.tmp, "missing-clone")}` } }]
    const out = await runSweep(APPLY, { code: 2 })
    kept("feat/unknown-checkout", out)
    has(out, "진행 중인 worker 의 브랜치를 읽지 못했다")
  })

  test("같은 원격의 worker 가 브랜치 없이 다른 커밋을 보고 있으면 닫힌 PR 의 브랜치도 정리를 미룬다", async () => {
    closedPr("feat/during-bisect", remoteOnly("feat/during-bisect"), { number: 7, state: "CLOSED" })
    const clone = join(fx.tmp, "other-clone")
    git("clone", "-q", git("-C", fx.repo, "remote", "get-url", "origin"), clone)
    git("-C", clone, "checkout", "-q", "--detach", "HEAD")
    fx.tasks = [{ id: "task_bisect", status: "running", spec: "" }]
    fx.allWorkers = [{ taskId: "task_bisect", dispatchId: "ctx_bisect", dispatchStatus: "running", resource: { worktreeId: `repo-id::${clone}` } }]
    const out = await runSweep(APPLY, { code: 2 })
    kept("feat/during-bisect", out)
    has(out, "같은 원격에서 진행 중인 worker 의 브랜치를 확인하지 못했다")
  })

  test("원격이 다른 저장소의 같은 이름과 Git 밖에서 도는 worker 는 이 저장소의 정리를 막지 않는다", async () => {
    closedPr("feat/finished", remoteOnly("feat/finished"), { number: 7, state: "CLOSED" })
    const other = makeRepo("different")
    git("-C", other, "checkout", "-qb", "feat/finished")
    const plain = join(fx.tmp, "plain")
    mkdirSync(plain)
    fx.tasks = [
      { id: "task_other", status: "running", spec: "" },
      { id: "task_plain", status: "running", spec: "" },
    ]
    fx.allWorkers = [
      { taskId: "task_other", dispatchId: "ctx_other", dispatchStatus: "running", resource: { worktreeId: `other::${other}` } },
      { taskId: "task_plain", dispatchId: "ctx_plain", dispatchStatus: "running", resource: { worktreeId: `plain::${plain}` } },
    ]
    const out = await runSweep(APPLY)
    deleted("feat/finished", out)
  })

  test("detach 된 리뷰 checkout 은 이 저장소에서 띄운 기록의 PR 이름을 확인해 그 브랜치만 남긴다", async () => {
    closedPr("feat/review-target", remoteOnly("feat/review-target"), { number: 7, state: "CLOSED" })
    closedPr("feat/finished", remoteOnly("feat/finished"), { number: 8, state: "CLOSED" })
    const path = join(fx.tmp, "review")
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", path, "origin/main")
    const spec = join(path, "spec-review-pr-7.md")
    writeFileSync(spec, "리뷰 PR: #7\n")
    fx.tasks = [{ id: "task_review", status: "running", spec }]
    fx.allWorkers = [{ taskId: "task_review", dispatchId: "ctx_review", dispatchStatus: "running", resource: { worktreeId: `repo-id::${path}` } }]
    fx.prViews["7"] = { state: "CLOSED", headRefName: "feat/review-target" }
    inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_review", worktree: path, run: "run_own", terminal: null, spec }))
    const out = await runSweep(APPLY)
    kept("feat/review-target", out)
    deleted("feat/finished", out)
  })

  test("띄울 때 브랜치를 기록했어도 같은 원격의 worker 가 rebase 중이면 이번 정리를 미룬다", async () => {
    closedPr("feat/rebasing", remoteOnly("feat/rebasing"), { number: 7, state: "CLOSED" })
    const path = join(fx.tmp, "rebasing")
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", path, "origin/main")
    const dir = git("-C", path, "rev-parse", "--absolute-git-dir")
    mkdirSync(join(dir, "rebase-merge"))
    fx.tasks = [{ id: "task_rebase", status: "running", spec: "" }]
    fx.allWorkers = [{ taskId: "task_rebase", dispatchId: "ctx_rebase", dispatchStatus: "running", resource: { worktreeId: `repo-id::${path}` } }]
    inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_rebase", branch: "feat/rebasing", worktree: path, run: "run_own", terminal: null }))
    const out = await runSweep(APPLY, { code: 2 })
    kept("feat/rebasing", out)
    has(out, "같은 원격에서 진행 중인 worker 의 브랜치를 확인하지 못했다")
  })

  test("저장소를 모르는 worker 가 있으면 PR 없는 브랜치를 남기고 끝 커밋이 같은 닫힌 PR 의 브랜치는 정리한다", async (t) => {
    squashRemote("feat/ambiguous")
    closedPr("feat/from-pr", remoteOnly("feat/from-pr"), { number: 7, state: "CLOSED" })
    fx.tasks = [{ id: "task_worker", status: "running", spec: "" }]
    fx.allWorkers = [{ taskId: "task_worker", dispatchId: "ctx_unknown", dispatchStatus: "running", runId: "run_unknown" }]
    identities(t)
    const out = await runSweep(APPLY)
    kept("feat/ambiguous", out)
    deleted("feat/from-pr", out)
    has(out, "저장소를 확인하지 못한 worker")
  })

  test("워크트리 경로가 없는 worker 도 이 저장소의 띄우기 기록에서 브랜치를 찾는다", async () => {
    closedPr("feat/launch", remoteOnly("feat/launch"), { number: 7, state: "CLOSED" })
    fx.tasks = [{ id: "task_worker", status: "running", spec: "" }]
    fx.allWorkers = [{ taskId: "task_worker", dispatchId: "ctx_launch", dispatchStatus: "running", runId: "run_own" }]
    inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_launch", branch: "feat/launch", worktree: join(fx.tmp, "old"), run: "run_own", terminal: null }))
    const out = await runSweep(APPLY)
    kept("feat/launch", out)
    has(out, "진행 중인 작업이 쓴다")
    lacks(out, "저장소를 확인하지 못한 worker")
  })

  test("대기열과 클라우드에 걸린 지시서의 브랜치는 워크트리가 없어도 남긴다", async (t) => {
    squashRemote("feat/queued")
    squashRemote("feat/cloud")
    identities(t)
    const queued = join(fx.tmp, "queued.md")
    const cloud = join(fx.tmp, "cloud.md")
    writeFileSync(queued, "브랜치: `feat/queued`\n")
    writeFileSync(cloud, "브랜치: `feat/cloud`\n")
    const row = { id: "launch-queued", command: "launch" as const, cwd: fx.repo, args: [], spec: queued, registeredAt: 1 }
    inWorld(() => {
      const dir = pathOf("queue", fx.repo)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "launch-wait.json"), JSON.stringify([row]))
      editCloudRecords(fx.repo, (rows) => rows.push(newCloudRecord({ ...row, id: "launch-cloud", spec: cloud }, { path: cloud, title: "측정", branch: "feat/cloud", model: "agent", effort: null }, 1)))
    })
    const out = await runSweep(APPLY)
    kept("feat/queued", out)
    kept("feat/cloud", out)
  })

  test("클라우드 작업 기록이나 대기 목록이 깨져 있으면 닫힌 PR 의 브랜치도 남긴다", async () => {
    closedPr("feat/pr", remoteOnly("feat/pr"), { number: 7, state: "CLOSED" })
    inWorld(() => stateFile(fx.repo, "cloud-sessions.json").write((file) => writeFileSync(file, "{")))
    let out = await runSweep(APPLY, { code: 2 })
    kept("feat/pr", out)
    has(out, "지시서 목록을 읽지 못했다")
    inWorld(() => {
      stateFile(fx.repo, "cloud-sessions.json").write((file) => writeFileSync(file, "[]"))
      const dir = pathOf("queue", fx.repo)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "launch-wait.json"), "{")
    })
    out = await runSweep(APPLY, { code: 2 })
    kept("feat/pr", out)
  })
})
