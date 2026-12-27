import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe } from "node:test"
import { callIn, exists, fx, git, inWorld, runSweep, save, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit } from "../../tests/fixtures/orphan-git.ts"
import { ageOrphans, answerNotPushed, commitIn, plainTemp, plantRepo, recordTemp } from "../../tests/fixtures/temp-worktrees.ts"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { loadEntries } from "../lib/cleanup/orphan-record.ts"
import { dedicatedFolder } from "../lib/cleanup/orphan-repos.ts"
import { REMOTE_HEADS } from "../lib/cleanup/temp-commits.ts"

const SCRIPT = join(import.meta.dirname, "discard.ts")
const BRANCH = "discard-loss"
let world: ReturnType<typeof orphanGit>

beforeEach(() => {
  world = orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
  answerNotPushed()
})

async function discard(...argv: string[]): Promise<{ code: number; out: string }> {
  save()
  const done = await callIn(SCRIPT, [...argv, "--repo", fx.repo])
  return { code: done.status, out: `${done.stdout}${done.stderr}` }
}

function confirmation(out: string): string {
  return /--confirm ([0-9a-f]{16})/.exec(out)?.[1] ?? assert.fail(out)
}

function trackedFolder(): string {
  const path = worktree(BRANCH, { commits: 0, push: false })
  mkdirSync(join(path, "sample"))
  mkdirSync(join(path, "another"))
  writeFileSync(join(path, "another", "app.js"), "another")
  commitIn(path, "sample/app.js")
  return path
}

function leaveCommit(path: string, title: string): string {
  git("-C", path, "checkout", "-q", "--detach")
  const sha = commitIn(path, title)
  git("-C", path, "checkout", "-q", BRANCH)
  return sha
}

function commitWithoutCheckout(path: string, title: string): string {
  const head = git("-C", path, "rev-parse", "HEAD")
  const tree = git("-C", path, "rev-parse", "HEAD^{tree}")
  return git("-C", path, "commit-tree", tree, "-p", head, "-m", title)
}

function warnWhileReadingRefs(stderr: string): void {
  const run = fx.git.run.bind(fx.git)
  fx.git.run = (args, call) => {
    const result = run(args, call)
    return args.includes("refs/worktree/") ? { ...result, stderr } : result
  }
}

const cases = [
  {
    name: "안에 든 다른 저장소",
    add: (path: string) => {
      plantRepo(join(path, "sample"))
      return /안에 든 다른 git 저장소.*sample\//
    },
    fail: (args: string[], path: string) => args.includes(path) && args.includes("worktree") && args.includes("list"),
    reason: /안에 든 다른 git 저장소를 확인하지 못했다/,
  },
  {
    name: "워크트리 전용 ref",
    add: (path: string) => {
      const sha = commitWithoutCheckout(path, "private-ref.txt")
      world.ownRefs.set(path, { "refs/worktree/keep": `${sha} commit` })
      return new RegExp(`refs/worktree/keep.*${sha.slice(0, 7)}.*private-ref\\.txt`)
    },
    fail: (args: string[]) => args.includes("refs/worktree/"),
    reason: /워크트리 전용 ref 를 읽지 못했다/,
  },
  {
    name: "브랜치 밖에서 만든 커밋",
    add: (path: string) => {
      const sha = leaveCommit(path, "side-commit.txt")
      return new RegExp(`브랜치 밖에서 만든 커밋[^\\n]*\\n +${sha.slice(0, 7)}.*side-commit\\.txt`)
    },
    fail: (args: string[]) => args.includes("reflog") && args.includes("--format=%gs"),
    reason: /HEAD 를 옮긴 기록\(reflog\)을 확인하지 못했다/,
  },
]

describe("버리기 전에 사라지는 작업을 확인한다", () => {
  for (const { name, add, fail, reason } of cases) {
    test(`${name} 확인. 미리 보기에 나오고 미리 본 뒤에 생기면 옛 확인값으로 지우지 않는다`, async () => {
      const path = trackedFolder()
      const before = await discard(path)
      assert.equal(before.code, 0, before.out)
      const expected = add(path)
      const preview = await discard(path)
      assert.equal(preview.code, 0, preview.out)
      assert.match(preview.out, expected)
      const done = await discard(path, "--confirm", confirmation(before.out))
      assert.equal(done.code, 1, done.out)
      assert.match(done.out, /내용이 바뀌었다/)
      exists(path, done.out)
      const confirmed = await discard(path, "--confirm", confirmation(preview.out))
      assert.equal(confirmed.code, 0, confirmed.out)
    })

    test(`${name} 읽기 실패. 미리 보기와 이전 확인값을 모두 거부한다`, async () => {
      const path = trackedFolder()
      add(path)
      const before = await discard(path)
      const run = fx.git.run.bind(fx.git)
      fx.git.run = (args, call) => (fail(args, path) ? { code: 128, stdout: "", stderr: "fatal: 읽기 실패\n", timedOut: false } : run(args, call))
      for (const args of [[], ["--confirm", confirmation(before.out)]]) {
        const done = await discard(path, ...args)
        assert.equal(done.code, 1, done.out)
        assert.match(done.out, reason)
        assert.doesNotMatch(done.out, /--confirm [0-9a-f]{16}/)
        exists(path, done.out)
      }
    })

    test(`${name} 확인. 삭제 직전 조회 중에 생기면 워크트리를 남긴다`, async () => {
      const path = trackedFolder()
      const before = await discard(path)
      const run = fx.git.run.bind(fx.git)
      let refReads = 0
      let changed = false
      fx.git.run = (args, call) => {
        if (args.includes("refs/worktree/")) refReads++
        // 삭제 직전 미리 보기의 ref 를 읽은 뒤, 마지막 비교 전에 바뀌는 경우다.
        if (refReads === 4 && !changed && args.includes(path) && args.includes("status")) {
          changed = true
          add(path)
        }
        return run(args, call)
      }
      const done = await discard(path, "--confirm", confirmation(before.out))
      assert.ok(changed, done.out)
      assert.equal(done.code, 1, done.out)
      assert.match(done.out, /지우기 직전에 워크트리의 저장소나 Git 기록이 바뀌었다/)
      exists(path, done.out)
    })
  }

  test("안쪽 저장소가 하나 있는 상태를 미리 본 뒤 하나 더 생기면 지우지 않는다", async () => {
    const path = trackedFolder()
    plantRepo(join(path, "sample"))
    const before = await discard(path)
    plantRepo(join(path, "another"))
    const done = await discard(path, "--confirm", confirmation(before.out))
    assert.equal(done.code, 1, done.out)
    assert.match(done.out, /내용이 바뀌었다/)
    exists(path, done.out)
  })

  test("브랜치 밖 커밋이 하나 있는 상태를 미리 본 뒤 하나 더 생기면 지우지 않는다", async () => {
    const path = trackedFolder()
    leaveCommit(path, "first.txt")
    const before = await discard(path)
    leaveCommit(path, "second.txt")
    const done = await discard(path, "--confirm", confirmation(before.out))
    assert.equal(done.code, 1, done.out)
    assert.match(done.out, /내용이 바뀌었다/)
    exists(path, done.out)
  })

  test("브랜치를 두 번 떠나 만든 커밋의 짧은 해시와 제목이 모두 나온다", async () => {
    const path = trackedFolder()
    const first = leaveCommit(path, "first.txt")
    const second = leaveCommit(path, "second.txt")
    const preview = await discard(path)
    assert.equal(preview.code, 0, preview.out)
    assert.match(preview.out, /브랜치 밖에서 만든 커밋 2개/)
    assert.ok(preview.out.includes(`${first.slice(0, 7)} first.txt`), preview.out)
    assert.ok(preview.out.includes(`${second.slice(0, 7)} second.txt`), preview.out)
  })

  test("브랜치 밖 커밋을 찾았어도 원격 브랜치를 받지 못하면 확인값을 내지 않는다", async () => {
    const path = trackedFolder()
    leaveCommit(path, "local.txt")
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) =>
      args.includes("fetch") && args.some((arg) => arg.includes(REMOTE_HEADS)) ? { code: 128, stdout: "", stderr: "fatal: 원격에 연결할 수 없다\n", timedOut: false } : run(args, call)
    const done = await discard(path)
    assert.equal(done.code, 1, done.out)
    assert.match(done.out, /브랜치 밖에서 만든 커밋.*origin 의 브랜치를 받지 못했다/)
    assert.doesNotMatch(done.out, /--confirm [0-9a-f]{16}/)
    exists(path, done.out)
  })

  test("미리 본 전용 ref 이름이 같아도 가리키는 커밋이 바뀌면 지우지 않는다", async () => {
    const path = trackedFolder()
    const setRef = (title: string) => world.ownRefs.set(path, { "refs/worktree/keep": `${commitWithoutCheckout(path, title)} commit` })
    setRef("first")
    const before = await discard(path)
    setRef("second")
    const done = await discard(path, "--confirm", confirmation(before.out))
    assert.equal(done.code, 1, done.out)
    assert.match(done.out, /내용이 바뀌었다/)
    exists(path, done.out)
  })

  test("Git 이 망가진 전용 ref 를 건너뛰었다고 경고하면 확인값을 주지 않는다", async () => {
    const path = trackedFolder()
    const before = await discard(path)
    warnWhileReadingRefs("warning: ignoring broken ref refs/worktree/bad\n")
    for (const args of [[], ["--confirm", confirmation(before.out)]]) {
      const done = await discard(path, ...args)
      assert.equal(done.code, 1, done.out)
      assert.match(done.out, /워크트리 전용 ref 를 읽지 못했다.*refs\/worktree\/bad/)
      assert.doesNotMatch(done.out, /--confirm [0-9a-f]{16}/)
      exists(path, done.out)
    }
  })

  test("자동 정리는 Git 이 이름이 깨진 전용 ref 를 건너뛰었다고 경고하면 워크트리를 남긴다", async () => {
    const path = worktree(BRANCH, { commits: 0, push: false })
    await runSweep(["--orphans", "--apply"])
    ageOrphans()
    warnWhileReadingRefs("warning: ignoring ref with broken name refs/worktree/bad name\n")
    const out = await runSweep(["--orphans", "--apply"])
    exists(path, out)
    const entry = inWorld(() => loadEntries(fx.repo)[path])
    assert.equal(entry.verdict, "keep", out)
    assert.match(entry.reasons.join("\n"), /워크트리 전용 ref 를 읽지 못했다.*refs\/worktree\/bad name/)
  })

  test("정상 전용 ref 를 읽을 때 관련 없는 경고가 나오면 미리 보기와 확인값을 낸다", async () => {
    const path = trackedFolder()
    const expected = cases[1].add(path)
    warnWhileReadingRefs("warning: unrelated warning\nwarning: ignoring broken ref refs/heads/other\n")
    const preview = await discard(path)
    assert.equal(preview.code, 0, preview.out)
    assert.match(preview.out, expected)
    confirmation(preview.out)
  })

  for (const kind of ["전용 ref", "HEAD 기록"]) {
    test(`끝난 임시 워크트리에서 ${kind}에만 커밋이 남으면 사용자에게 묻는다`, async () => {
      fx.prViews["7"] = { state: "MERGED" }
      const path = recordTemp(plainTemp())
      const title = "left-behind.txt"
      let expected: RegExp
      if (kind === "전용 ref") {
        const sha = commitWithoutCheckout(path, title)
        world.ownRefs.set(path, { "refs/worktree/keep": `${sha} commit` })
        expected = new RegExp(`refs/worktree/keep ${sha.slice(0, 7)}.*${title}`)
      } else {
        const head = git("-C", path, "rev-parse", "HEAD")
        const sha = commitIn(path, title)
        git("-C", path, "reset", "--hard", head)
        expected = new RegExp(`원격에 없는 커밋[^\\n]*\\n +${sha.slice(0, 7)}.*${title}`)
      }
      const done = await discard("--ended")
      assert.equal(done.code, 0, done.out)
      const asks = done.out.split("사용자에게 물을 것")[1]?.split("PR 을 찾지 못함")[0] ?? ""
      assert.ok(asks.includes(path), done.out)
      assert.match(asks, expected)
      assert.doesNotMatch(done.out, /--confirm [0-9a-f]{16}/)
    })
  }
})
