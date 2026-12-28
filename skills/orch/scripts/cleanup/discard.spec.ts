// orch cleanup discard. 사라질 것을 먼저 보이고, 미리 본 상태 그대로일 때만 지운다. 임시 저장소에서만 지운다.

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { beforeEach, describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import {
  atTerminalList,
  branches,
  callIn,
  deadTab,
  exists,
  calls,
  fx,
  git,
  gone,
  has,
  hook,
  idleShell,
  inWorld,
  lacks,
  revive,
  runSweep,
  save,
  squashMerge,
  worktree,
  type Row,
} from "../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit } from "../../tests/fixtures/orphan-git.ts"
import { answerNotPushed, plainTemp } from "../../tests/fixtures/temp-worktrees.ts"
import { COMPARE_MAX_FILES } from "../lib/cleanup/disposable.ts"
import { loadEntries } from "../lib/cleanup/orphan-record.ts"
import { stateFile } from "../lib/state-layout.ts"
import { dedicatedFolder } from "../lib/cleanup/orphan-repos.ts"

const SCRIPT = join(import.meta.dirname, "discard.ts")
const REMOVE = join(import.meta.dirname, "remove-worktree.ts")

let world: ReturnType<typeof orphanGit>

beforeEach(() => {
  world = orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
})

async function discard(...argv: string[]): Promise<{ code: number; out: string }> {
  save()
  const done = await callIn(SCRIPT, [...argv, "--repo", fx.repo])
  return { code: done.status, out: `${done.stdout}${done.stderr}` }
}

const fingerprint = (out: string) => /--confirm ([0-9a-f]{16})/.exec(out)?.[1] ?? assert.fail(`지문이 없다\n${out}`)

// 머지된 뒤 커밋 안 된 파일과 남길 무시 파일이 남은 워크트리
function leftover(name: string): string {
  const path = worktree(name)
  squashMerge(name, path)
  writeFileSync(join(path, "draft.txt"), "x")
  writeFileSync(join(fx.repo, ".git", "info", "exclude"), ".env*\n")
  writeFileSync(join(path, ".env.local"), "TOKEN=abc123")
  return path
}

describe("orch cleanup discard", () => {
  test("--confirm 없이는 사라질 것을 보이기만 한다. 파일 내용은 내지 않는다", async () => {
    const path = leftover("preview")
    const { code, out } = await discard(path)
    assert.equal(code, 0, out)
    for (const part of ["draft.txt", ".env.local", "기준에 없는 커밋", "stash 는 지우지 않는다", "--confirm"]) has(out, part)
    lacks(out, "abc123")
    exists(path, out)
    assert.ok(branches().has("preview"))
  })

  test("미리 본 지문을 주면 워크트리와 브랜치를 지우고 끝 커밋을 이력에 적는다", async () => {
    const path = leftover("bye")
    await runSweep(["--orphans", "--apply"])
    const tip = git("-C", path, "rev-parse", "HEAD")
    const { out } = await discard(path)
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 0, done.out)
    gone(path, done.out)
    assert.ok(!branches().has("bye"))
    assert.deepEqual(
      inWorld(() => loadEntries(fx.repo)),
      {},
    )
    const history = inWorld(() => stateFile(fx.repo, "orphan-history.jsonl").read((file) => readFileSync(file, "utf8")))
    has(history, '"event":"discarded"')
    has(history, tip)
  })

  test("미리 본 뒤 파일이 바뀌면 지우지 않는다", async () => {
    const path = leftover("changed")
    const { out } = await discard(path)
    writeFileSync(join(path, "more.txt"), "y")
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 1, done.out)
    has(done.out, "내용이 바뀌었다")
    exists(path, done.out)
  })

  test("기준보다 앞선 커밋이 없는 브랜치라도 cherry-pick 이 멈춰 있으면 지울 예정이 아니고, 미리 본 뒤 멈췄으면 지우지 않는다", async () => {
    const path = worktree("picking", { commits: 0, push: false })
    const entry = async () => (await runSweep(["--orphans", "--apply"]), inWorld(() => loadEntries(fx.repo))[path])
    const before = await entry()
    assert.equal(before.verdict, "delete", before.reasons.join())
    const { out } = await discard(path)
    const head = join(git("-C", path, "rev-parse", "--absolute-git-dir"), "CHERRY_PICK_HEAD")
    writeFileSync(head, `${"a".repeat(40)}\n`)
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 1, done.out)
    has(done.out, "내용이 바뀌었다")
    has((await discard(path)).out, "멈춘 cherry-pick 의 차례 1개")
    const stopped = await entry()
    assert.deepEqual([stopped.verdict, stopped.reasons], ["notify", ["진행 중인 cherry-pick"]])
    // 파일 자리에 폴더가 있으면 읽지 못한다
    mkdirSync(join(dirname(head), "sequencer", "todo"), { recursive: true })
    const unread = await entry()
    assert.equal(unread.verdict, "keep")
    has(unread.reasons.join(), "sequencer/todo)을 읽지 못했다")
    lacks((await discard(path)).out, "--confirm")
  })

  test("브랜치 워크트리에서 멈춘 merge 가 치워 둔 파일을 보이고, 미리 본 뒤 멈췄거나 치워 둔 변경을 읽지 못하면 지우지 않는다", async () => {
    const path = worktree("merging", { commits: 0, push: false })
    answerNotPushed()
    // autostash 는 부모가 HEAD 와 index 인 커밋이다. staged.txt 는 index 에만 있다
    const base = git("-C", path, "rev-parse", "HEAD")
    const made = (file: string) => {
      git("-C", path, "checkout", "-q", "--detach", base)
      writeFileSync(join(path, file), "x")
      git("-C", path, "add", "-A")
      git("-C", path, "commit", "-q", "-m", file)
      return git("-C", path, "rev-parse", "HEAD")
    }
    const [index, tree] = [made("staged.txt"), git("-C", path, "rev-parse", `${made("draft.txt")}^{tree}`)]
    git("-C", path, "checkout", "-q", "merging")
    const stash = git("-C", path, "commit-tree", tree, "-p", base, "-p", index, "-m", "autostash")
    const { out } = await discard(path)
    lacks(out, "남은 작업")
    const dir = git("-C", path, "rev-parse", "--absolute-git-dir")
    writeFileSync(join(dir, "MERGE_HEAD"), `${index}\n`)
    writeFileSync(join(dir, "MERGE_AUTOSTASH"), `${stash}\n`)
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 1, done.out)
    has(done.out, "내용이 바뀌었다")
    exists(path, done.out)
    const again = (await discard(path)).out
    has(again, "남은 작업: 진행 중인 merge\n")
    has(again, `멈춘 작업이 치워 둔 변경: autostash ${stash}\n치워 둔 파일 2개:\n  draft.txt\n  staged.txt`)
    // rebase 를 멈춘 사이에 merge 도 멈추면 치워 둔 변경이 둘이다
    mkdirSync(join(dir, "rebase-merge"))
    writeFileSync(join(dir, "rebase-merge", "autostash"), `${git("-C", path, "commit-tree", tree, "-p", base, "-p", base, "-m", "autostash")}\n`)
    const both = (await discard(path)).out
    has(both, "치워 둔 파일 1개:\n  draft.txt\n멈춘 작업이 치워 둔 변경")
    has(both, "치워 둔 파일 2개:\n  draft.txt\n  staged.txt")
    assert.notEqual(fingerprint(both), fingerprint(again))
    writeFileSync(join(dir, "MERGE_AUTOSTASH"), "")
    const broken = await discard(path)
    assert.equal(broken.code, 1, broken.out)
    has(broken.out, "멈춘 작업이 치워 둔 변경을 읽지 못했다")
    lacks(broken.out, "--confirm")
  })

  // 상태가 깨끗한 워크트리와 그 git 폴더에 파일을 쓰는 함수
  function clean(kind: string): { path: string; put: (file: string, text: string) => void } {
    const path = kind === "브랜치" ? worktree("stopped", { commits: 0, push: false }) : plainTemp()
    const dir = git("-C", path, "rev-parse", "--absolute-git-dir")
    const put = (file: string, text: string) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      writeFileSync(join(dir, file), text)
    }
    return { path, put }
  }
  const recorded = async (path: string) => (await runSweep(["--orphans", "--apply"]), inWorld(() => loadEntries(fx.repo))[path].fingerprint)
  const [A, B] = ["a", "b"].map((letter) => `${letter.repeat(40)}\n`)

  for (const kind of ["브랜치", "임시"]) {
    for (const [what, before, after] of [
      ["다른 커밋을 merge 하다 멈췄으면", { MERGE_HEAD: A }, { MERGE_HEAD: B }],
      ["git am 의 남은 패치가 다르면", { "rebase-apply/applying": "", "rebase-apply/0002": "one" }, { "rebase-apply/0002": "two" }],
      ["rebase 의 남은 차례가 다르면", { "rebase-merge/git-rebase-todo": "pick 1\n" }, { "rebase-merge/git-rebase-todo": "drop 1\n" }],
      ["멈춘 rebase 에서 merge 도 멈췄으면", { "rebase-merge/git-rebase-todo": "pick 1\n" }, { MERGE_HEAD: A }],
      ["sequencer 만 남은 곳에서 merge 도 멈췄으면", { "sequencer/todo": "pick 1\n" }, { MERGE_HEAD: A }],
      ["sequencer 만 남은 곳에서 다른 cherry-pick 이 멈췄으면", { "sequencer/todo": "pick 1\n" }, { CHERRY_PICK_HEAD: A }],
      ["멈춘 cherry-pick 에서 revert 도 멈췄으면", { CHERRY_PICK_HEAD: A }, { REVERT_HEAD: B }],
      ["bisect 에 답했으면", { BISECT_LOG: "git bisect start\n" }, { BISECT_LOG: "git bisect start\ngit bisect bad\n" }],
      ["멈춘 rebase 에서 bisect 도 했으면", { "rebase-merge/git-rebase-todo": "pick 1\n" }, { BISECT_LOG: "git bisect start\n" }],
      ["푼 노트가 다르면", { "NOTES_MERGE_WORKTREE/1": "one" }, { "NOTES_MERGE_WORKTREE/1": "two" }],
    ] as [string, Record<string, string>, Record<string, string>][]) {
      test(`${kind} 워크트리를 미리 본 뒤 ${what} 지우지 않고, 유예를 세는 지문은 그대로다`, async () => {
        const { path, put } = clean(kind)
        for (const [file, text] of Object.entries(before)) put(file, text)
        const grace = await recorded(path)
        const { out } = await discard(path)
        has(out, "남은 작업: 진행 중인")
        assert.equal(fingerprint((await discard(path)).out), fingerprint(out))
        for (const [file, text] of Object.entries(after)) put(file, text)
        const done = await discard(path, "--confirm", fingerprint(out))
        assert.equal(done.code, 1, done.out)
        has(done.out, "내용이 바뀌었다")
        exists(path, done.out)
        assert.equal(await recorded(path), grace)
      })
    }

    test(`${kind} 워크트리에서 멈춘 작업의 내용을 읽지 못하면 확인값을 내지 않고 거부한다`, async () => {
      const { path, put } = clean(kind)
      const dir = git("-C", path, "rev-parse", "--absolute-git-dir")
      const refused = async (top: string) => {
        const { code, out } = await discard(path)
        assert.equal(code, 1, `${top}\n${out}`)
        has(out, "멈춘 git 작업의 내용을 읽지 못했다")
        lacks(out, "--confirm")
        rmSync(join(dir, top), { recursive: true })
      }
      // 파일 자리에 폴더가 있거나 링크가 끊겼으면 읽지 못한다
      mkdirSync(join(dir, "MERGE_HEAD"))
      await refused("MERGE_HEAD")
      mkdirSync(join(dir, "BISECT_LOG"))
      await refused("BISECT_LOG")
      put("rebase-apply/applying", "")
      symlinkSync("없다", join(dir, "rebase-apply", "0002"))
      await refused("rebase-apply")
      mkdirSync(join(dir, "NOTES_MERGE_WORKTREE", "1"), { recursive: true })
      await refused("NOTES_MERGE_WORKTREE")
    })
  }

  test("멈춘 cherry-pick 에 더해진 revert 의 커밋을 읽지 못하면 확인값을 내지 않고 거부한다", async () => {
    const { path, put } = clean("브랜치")
    put("CHERRY_PICK_HEAD", A)
    const run = fx.git.run
    fx.git.run = (args, call) => (args.at(-1) === "REVERT_HEAD" ? { code: 128, stdout: "", stderr: "", timedOut: false } : run.call(fx.git, args, call))
    const { code, out } = await discard(path)
    assert.equal(code, 1, out)
    has(out, "REVERT_HEAD 를 읽지 못했다")
    lacks(out, "--confirm")
  })

  test("충돌 없이 합친 노트가 미리 본 뒤 바뀌었거나 그 노트를 읽지 못하면 지우지 않는다", async () => {
    const { path, put } = clean("브랜치")
    put("NOTES_MERGE_WORKTREE/1", "푼 노트")
    const run = fx.git.run
    const partial = (code: number, sha: string) =>
      (fx.git.run = (args, call) => {
        const stdout = args.at(-1) === "NOTES_MERGE_REF" ? "refs/notes/commits\n" : args.at(-1) === "NOTES_MERGE_PARTIAL" ? sha : null
        return stdout === null ? run.call(fx.git, args, call) : { code: stdout === sha ? code : 0, stdout, stderr: "", timedOut: false }
      })
    partial(0, A)
    const { out } = await discard(path)
    partial(0, B)
    const changed = await discard(path, "--confirm", fingerprint(out))
    assert.equal(changed.code, 1, changed.out)
    has(changed.out, "내용이 바뀌었다")
    partial(1, "")
    has((await discard(path)).out, "NOTES_MERGE_PARTIAL 을 읽지 못했다")
    exists(path, changed.out)
  })

  for (const [where, also] of [
    ["멈춘 merge", { MERGE_HEAD: A }],
    ["cherry-pick 의 차례가 남은 곳에서 멈춘 merge", { "sequencer/todo": "pick 1\n" }],
  ] as [string, Record<string, string>][]) {
    for (const kind of ["브랜치", "임시"])
      test(`${kind} 워크트리를 미리 본 뒤 ${where} 가 치워 둔 변경이 바뀌면 지우지 않는다`, async () => {
        const { path, put } = clean(kind)
        const [base, tree] = [git("-C", path, "rev-parse", "HEAD"), git("-C", path, "rev-parse", "HEAD^{tree}")]
        const stash = (title: string) => `${git("-C", path, "commit-tree", tree, "-p", base, "-p", base, "-m", title)}\n`
        for (const [file, text] of Object.entries(also)) put(file, text)
        put("MERGE_AUTOSTASH", stash("one"))
        const { out } = await discard(path)
        put("MERGE_AUTOSTASH", stash("two"))
        const done = await discard(path, "--confirm", fingerprint(out))
        assert.equal(done.code, 1, done.out)
        has(done.out, "내용이 바뀌었다")
        exists(path, done.out)
      })
  }

  test("멈춘 작업이나 추가로 보일 저장소와 커밋이 없으면 브랜치와 임시 워크트리의 확인값은 전과 같다", async () => {
    const [branch, temp] = [clean("브랜치"), clean("임시")]
    const short = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16)
    for (const { path, expected } of [
      // 유예를 세는 지문에는 HEAD reflog 의 마지막 줄이 더 들어 있다
      { path: branch.path, expected: () => short([git("-C", branch.path, "rev-parse", "HEAD"), "", git("-C", branch.path, "ls-files", "--stage", "-z"), ""].join("\0")) },
      { path: temp.path, expected: (grace: string) => short(JSON.stringify([grace, [], [], null, [], { state: "pass" }, []])) },
    ]) {
      const value = expected(await recorded(path))
      assert.equal(fingerprint((await discard(path)).out), value)
      // 끝난 노트 merge 는 빈 폴더를 남긴다
      mkdirSync(join(git("-C", path, "rev-parse", "--absolute-git-dir"), "NOTES_MERGE_WORKTREE"))
      assert.equal(fingerprint((await discard(path)).out), value)
    }
  })

  test("남김 표시한 워크트리는 거부한다", async () => {
    const path = leftover("marked")
    world.locks.set(path, "보관")
    const { code, out } = await discard(path)
    assert.equal(code, 1, out)
    has(out, "남김 표시 (보관)")
    lacks(out, "--confirm")
  })

  test("열린 PR 이 있는 브랜치는 거부한다", async () => {
    const path = worktree("open")
    fx.prs.open = ["OPEN", git("-C", path, "rev-parse", "HEAD")]
    const { code, out } = await discard(path)
    assert.equal(code, 1, out)
    has(out, "열린 PR")
  })

  test("기준 브랜치와 주 checkout 은 거부한다", async () => {
    for (const given of ["main", fx.repo]) {
      const { code, out } = await discard(given)
      assert.equal(code, 1, out)
      has(out, "거부:")
    }
  })

  test("주 checkout 이 다른 브랜치를 쓰고 있어도 그 브랜치, 기준 브랜치, release 브랜치는 거부한다", async () => {
    git("-C", fx.repo, "branch", "release/1.0", "main")
    git("-C", fx.repo, "checkout", "-q", "-b", "in-main")
    for (const [given, reason] of [
      ["in-main", "주 checkout 이 쓰는 브랜치는 버리지 않는다"],
      ["main", "기준 브랜치와 release/* 는 버리지 않는다: main"],
      ["release/1.0", "기준 브랜치와 release/* 는 버리지 않는다: release/1.0"],
    ]) {
      const { code, out } = await discard(given)
      assert.equal(code, 1, out)
      has(out, reason)
      assert.ok(branches().has(given))
    }
  })

  test("열린 PR 의 base 로 쓰는 브랜치와 base 를 읽지 못한 저장소의 브랜치는 거부한다", async () => {
    const path = leftover("base-of-pr")
    fx.openBases = ["base-of-pr"]
    const used = await discard(path)
    assert.equal(used.code, 1, used.out)
    has(used.out, "열린 PR 의 base 브랜치다: base-of-pr")
    fx.openBases = []
    fx.ghFailOn = ["baseRefName"]
    const unread = await discard(path)
    assert.equal(unread.code, 1, unread.out)
    has(unread.out, "열린 PR 의 base 를 읽지 못했다")
    exists(path, unread.out)
  })

  test("워크트리가 쓰는 브랜치 이름을 주면 그 워크트리와 함께 사라질 파일을 보인다", async () => {
    const path = leftover("by-name")
    const { code, out } = await discard("by-name")
    assert.equal(code, 0, out)
    has(out, `버릴 대상: ${path} (브랜치 by-name)`)
    has(out, "draft.txt")
  })

  test("이 세션의 기준 폴더는 브랜치 이름으로 줘도 거부하고, 막는 명령을 이유 없이 넘으려 하면 지우지 않는다", async () => {
    const path = leftover("session")
    const { out } = await discard(path)
    const confirm = ["--confirm", fingerprint(out)]
    fx.env.ORCH_SESSION_CWD = path
    for (const given of [path, "session"]) {
      const base = await discard(given, ...confirm)
      assert.equal(base.code, 1, base.out)
      has(base.out, "이 세션의 기준 폴더")
      exists(path, base.out)
    }
    delete fx.env.ORCH_SESSION_CWD
    const guarded = await discard(path, ...confirm, "--not-main", " ")
    assert.equal(guarded.code, 2, guarded.out)
    has(guarded.out, "NOT-MAIN-REASON")
    exists(path, guarded.out)
  })

  test("git 이 워크트리를 지우지 못하면 지웠다고 알리지 않고 브랜치와 기록을 그대로 둔다", async () => {
    const path = leftover("undeletable")
    const { out } = await discard(path)
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.includes("worktree") && args.includes("remove") ? { code: 128, stdout: "", stderr: "fatal: 지울 수 없다\n", timedOut: false } : run(args, call))
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 1, done.out)
    has(done.out, "거부: fatal: 지울 수 없다")
    lacks(done.out, "removed ")
    exists(path, done.out)
    assert.ok(branches().has("undeletable"))
  })

  test("저장소의 before-cleanup 핸들러가 거부하면 워크트리를 남긴다", async () => {
    const path = leftover("hooked")
    const { out } = await discard(path)
    hook("before-cleanup", 10, "저장소가 남긴다")
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 1, done.out)
    has(done.out, "저장소 핸들러 거부")
    exists(path, done.out)
    assert.ok(branches().has("hooked"))
  })

  test("워크트리가 없는 브랜치도 미리 본 뒤 지운다", async () => {
    const path = worktree("branch-only")
    git("-C", fx.repo, "worktree", "remove", path)
    const { out } = await discard("branch-only")
    has(out, "기준에 없는 커밋")
    const done = await discard("branch-only", "--confirm", fingerprint(out))
    assert.equal(done.code, 0, done.out)
    assert.ok(!branches().has("branch-only"))
  })

  test("fork 에서 연 같은 이름의 PR 은 버리기를 막지 않는다", async () => {
    const path = leftover("patch-1")
    fx.prs["patch-1"] = ["OPEN", git("-C", path, "rev-parse", "HEAD"), true]
    const { out } = await discard(path)
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 0, done.out)
    gone(path, done.out)
  })

  test("미리 본 뒤 열린 PR 은 삭제 직전 조회가 찾아 남긴다", async () => {
    const path = leftover("late-pr")
    const { out } = await discard(path)
    fx.lateOpen = ["late-pr"]
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 1, done.out)
    has(done.out, "열린 PR 이 있다: late-pr")
    exists(path, done.out)
  })

  test("미리 본 뒤 이름이 비슷한 PR 이 열렸고 그 head 를 받지 못하면 지우지 않고 다음 명령을 알린다", async () => {
    const path = leftover("me/late-pr")
    const { out } = await discard(path)
    fx.lateOpen = ["late-pr"]
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 1, done.out)
    has(done.out, "열린 PR #2(late-pr)")
    has(done.out, "다음: `git fetch origin refs/pull/2/head`")
    exists(path, done.out)
    assert.ok(branches().has("me/late-pr"), done.out)
    // 번호를 조회하지 않으면 있는 head 도 받지 못한다
    assert.ok(
      fx.gitCalls.some((call) => call.endsWith("fetch -q origin refs/pull/2/head")),
      fx.gitCalls.filter((call) => call.includes("fetch")).join("\n"),
    )
  })

  test("얕은 클론이라 이름이 비슷한 열린 PR 과의 관계를 모르면 지우지 않고 이력을 받으라고 알린다", async () => {
    const path = leftover("me/late-pr")
    const { out } = await discard(path)
    fx.lateOpen = ["late-pr"]
    fx.prs["late-pr"] = ["OPEN", git("-C", worktree("elsewhere"), "rev-parse", "HEAD")]
    // 앞의 확인에는 PR 이 없고 삭제 직전 조회에만 보인다
    fx.ghRaw["late-pr"] = "[]"
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.includes("--is-shallow-repository") ? { code: 0, stdout: "true\n", stderr: "", timedOut: false } : run(args, call))
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 1, done.out)
    has(done.out, "열린 PR #2(late-pr) 과 커밋 관계를 확인하지 못했다")
    has(done.out, "git fetch --unshallow")
    exists(path, done.out)
  })

  test("머지된 PR 의 head 를 받지 못해도 사라질 커밋을 보이고 확인을 받아 지운다", async () => {
    const path = worktree("lost-head", { push: false })
    fx.prs["lost-head"] = ["MERGED", "f".repeat(40)]
    const { code, out } = await discard(path)
    assert.equal(code, 0, out)
    has(out, "기준에 없는 커밋 1개")
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 0, done.out)
    gone(path, done.out)
  })

  for (const [what, part] of [
    ["기준에 없는 커밋", "log"],
    ["커밋 안 된 파일", "status"],
  ] as const) {
    test(`미리 보기가 ${what}을 읽지 못하면 없는 것처럼 보이지 않고 거부한다`, async () => {
      const path = leftover("unread")
      const run = fx.git.run.bind(fx.git)
      // 확인이 끝난 뒤 미리 보기가 부르는 것만 실패한다. 확인은 log 를 -1 로, status 를 한 번 부른다
      let seen = 0
      fx.git.run = (args, call) => {
        const hit = args.includes(part) && !args.includes("-1") && (part === "log" || ++seen > 1)
        return hit ? { code: 128, stdout: "", stderr: "fatal: unable to read\n", timedOut: false } : run(args, call)
      }
      const { code, out } = await discard(path)
      assert.equal(code, 1, out)
      has(out, `${what}을 읽지 못했다`)
      lacks(out, "--confirm")
    })
  }

  test("삭제 직전 PR 조회 동안 생긴 파일이 있으면 지우지 않는다", async () => {
    const path = leftover("late-file")
    const { out } = await discard(path)
    fx.lateFile = join(path, "late.txt")
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 1, done.out)
    has(done.out, "미리 본 뒤 내용이 바뀌었다")
    exists(path, done.out)
  })

  test("미리 본 뒤 index 만 바뀌면 지우지 않는다", async () => {
    const path = leftover("index-only")
    const { out } = await discard(path)
    const [tracked] = git("-C", path, "ls-files").split("\n")
    world.staged.set(path, { [tracked]: "1".repeat(40) })
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 1, done.out)
    has(done.out, "미리 본 뒤 내용이 바뀌었다")
    exists(path, done.out)
  })

  test("미리 보기는 이름으로 버리는 폴더를 한 줄로 낸다", async () => {
    const path = leftover("dropped-dirs")
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), ".env*\ndist/\n")
    mkdirSync(join(path, "dist"), { recursive: true })
    writeFileSync(join(path, "dist", "out.js"), "x")
    const { out } = await discard(path)
    has(out, "다시 만들 수 있어 버리는 폴더: dist/")
  })

  test("초기화한 서브모듈이 있는 워크트리는 버리지 않는다", async () => {
    const path = leftover("with-sub")
    mkdirSync(join(path, "sub"), { recursive: true })
    writeFileSync(join(path, "sub", ".git"), "gitdir: elsewhere\n")
    world.gitlinks.set(path, ["sub"])
    const done = await discard(path)
    assert.equal(done.code, 1, done.out)
    has(done.out, "서브모듈 폴더에 파일이 있다: sub")
    exists(path, done.out)
  })

  test("삭제 직전에 열린 PR 을 다시 읽지 못하면 남긴다", async () => {
    const path = leftover("recheck")
    const { out } = await discard(path)
    // 삭제 직전 조회의 필드 목록에만 있는 조각이다
    fx.ghFailOn = ["headRefName,state,headRefOid,isCrossRepository"]
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 1, done.out)
    has(done.out, "열린 PR 을 다시 읽지 못했다")
    exists(path, done.out)
  })

  // 미리 본 뒤 change 를 하면 그 지문으로는 지우지 않는다
  async function refusedAfter(path: string, change: () => void): Promise<void> {
    const { out } = await discard(path)
    change()
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 1, done.out)
    has(done.out, "내용이 바뀌었다")
    exists(path, done.out)
  }

  // 커밋한 파일이 있는 워크트리
  function tracked(name: string, file: string): string {
    const path = worktree(name)
    writeFileSync(join(path, file), "a")
    git("-C", path, "add", "-A")
    git("-C", path, "commit", "-q", "-m", file)
    return path
  }

  test("이미 고친 추적 파일을 미리 본 뒤 또 고치면 지우지 않는다", async () => {
    const path = tracked("edited", "doc.txt")
    writeFileSync(join(path, "doc.txt"), "bb")
    await refusedAfter(path, () => writeFileSync(join(path, "doc.txt"), "cccc"))
  })

  test("orch cleanup worktree 가 거부하는 원격에 없는 커밋과 설정 파일은 discard 가 보인 뒤 확인을 받아야 지운다", async () => {
    const path = worktree("unpushed", { push: false })
    const removed = async () => {
      save()
      return (await callIn(REMOVE, [path])).stdout
    }
    has(await removed(), "원격에 없는 커밋 1 개")
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), ".env*\n")
    writeFileSync(join(path, ".env.local"), "TOKEN=abc123")
    has(await removed(), "설정 파일(git 이 무시한다): .env.local")

    const { out } = await discard(path)
    for (const part of ["기준에 없는 커밋", "unpushed 0", ".env.local"]) has(out, part)
    exists(path, out)
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 0, done.out)
    gone(path, done.out)
  })

  test("프로세스를 조회하지 못하면 지우지 않는다", async () => {
    const path = leftover("nolsof")
    const { out } = await discard(path)
    fx.answers.set(join(fx.bin, "lsof"), () => ({ code: 1, stdout: "", stderr: "lsof: 실패", timedOut: false }))
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.notEqual(done.code, 0, done.out)
    has(done.out, "프로세스 조회 실패")
    exists(path, done.out)
  })

  test("status 에 안 보이게 표시한 한글 이름 파일이 미리 본 뒤 바뀌면 지우지 않는다", async () => {
    const path = tracked("hidden", "문서.txt")
    world.marks.set(path, { "문서.txt": "h" })
    await refusedAfter(path, () => writeFileSync(join(path, "문서.txt"), "바뀐 내용"))
  })

  test("비교 상한을 넘어 폴더째 남긴 무시 파일이 미리 본 뒤 바뀌면 지우지 않는다", async () => {
    const path = worktree("big")
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), "data/\n")
    mkdirSync(join(path, "data", "inner"), { recursive: true })
    for (let i = 0; i <= COMPARE_MAX_FILES; i++) writeFileSync(join(path, "data", "inner", `${i}`), "a")
    await refusedAfter(path, () => writeFileSync(join(path, "data", "inner", "7"), "bb"))
  })

  test("기록 파일이 깨졌으면 지우기 전에 거부한다", async () => {
    const path = leftover("broken-record")
    const { out } = await discard(path)
    inWorld(() => stateFile(fx.repo, "orphans.json").write((file) => (mkdirSync(dirname(file), { recursive: true }), writeFileSync(file, "{"))))
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 1, done.out)
    has(done.out, "기록을 읽지 못한다")
    exists(path, done.out)
  })

  test("폴더가 지워진 워크트리의 브랜치는 스택 없이 거부한다", async () => {
    const path = worktree("removed-folder")
    rmSync(path, { recursive: true, force: true })
    const { code, out } = await discard("removed-folder")
    assert.equal(code, 1, out)
    has(out, "거부: 워크트리 폴더가 없다")
  })

  // 2시간 전에 마지막 출력이 있은 빈 셸 터미널
  function shellAt(path: string, lastOutputAt: unknown): void {
    const shell = idleShell(path)
    fx.terminals = [{ handle: shell.handle, worktreePath: path, lastOutputAt }]
    fx.processes = shell.processes
  }

  test("빈 셸 터미널만 있으면 닫고 지운다", async () => {
    const path = leftover("shell")
    shellAt(path, Date.now() - 2 * 60 * 60 * 1000)
    const { out } = await discard(path)
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 0, done.out)
    has(done.out, "빈 셸 터미널 닫음 term_shell")
    has(calls(), "terminal close")
    gone(path, done.out)
  })

  test("재부팅한 뒤 셸이 끝난 탭만 남은 워크트리는 그 탭을 닫고 지운다", async () => {
    const path = leftover("dead-tab")
    fx.terminals = [deadTab(path), deadTab(path, "term_dead2")]
    const { out } = await discard(path)
    lacks(calls(), "terminal close")
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 0, done.out)
    for (const handle of ["term_dead", "term_dead2"]) has(calls(), `terminal close --terminal ${handle}`)
    gone(path, done.out)
  })

  test("끝난 탭과 빈 셸이 섞여 있으면 셸에는 지금 규칙을 쓰고 함께 닫는다", async () => {
    const path = leftover("mixed")
    shellAt(path, Date.now())
    fx.terminals.push(deadTab(path))
    const busy = await discard(path)
    assert.equal(busy.code, 1, busy.out)
    has(busy.out, "최근 1시간 안에 출력이 있는 터미널이 있다(term_shell)")
    fx.terminals[0].lastOutputAt = Date.now() - 2 * 60 * 60 * 1000
    const { out } = await discard(path)
    gone(path, (await discard(path, "--confirm", fingerprint(out))).out)
  })

  test("연결만 끊긴 터미널, 에이전트 터미널, 살아 있는 worker 의 터미널이 있으면 남기고 막은 터미널을 알린다", async () => {
    const path = leftover("blocked")
    const cases: [string, Row, Row[], string[]][] = [
      ["연결만 끊긴 터미널", { handle: "term_x", worktreePath: path, connected: false }, [], ["연결만 끊겼거나", "term_x", "orca terminal close --terminal term_x"]],
      ["셸이 끝난 에이전트 터미널", deadTab(path, "term_x", { agentIdentity: "claude" }), [], ["에이전트 터미널", "term_x", "orca terminal close --terminal term_x"]],
      ["살아 있는 worker 의 터미널", deadTab(path, "term_x"), [{ runId: "run_other", dispatchId: "ctx_live", dispatchStatus: "running", agentTerminalHandle: "term_x" }], ["ctx_live"]],
    ]
    for (const [name, terminal, workers, parts] of cases) {
      fx.terminals = [terminal]
      fx.allWorkers = workers
      const { code, out } = await discard(path)
      assert.equal(code, 1, `${name}\n${out}`)
      for (const part of parts) has(out, part)
      exists(path, name)
    }
    lacks(calls(), "terminal close")
  })

  test("닫기 전 어느 조회에서든 끝난 탭에 셸이 다시 열려 있으면 닫지 않고 남긴다", async () => {
    const path = leftover("revived")
    fx.terminals = [deadTab(path)]
    const confirm = fingerprint((await discard(path)).out)
    let kept = 0
    for (;;) {
      const listed = atTerminalList(kept + 1, revive)
      const done = await discard(path, "--confirm", confirm)
      if (listed() <= kept) {
        gone(path, done.out)
        break
      }
      if (!existsSync(path)) break
      assert.equal(done.code, 1, done.out)
      lacks(calls(), "terminal close")
      kept++
    }
    assert.ok(kept >= 2, `판정한 뒤에도 목록을 다시 읽는다. 남긴 횟수 ${kept}`)
  })

  test("마지막 출력 시각을 알 수 없는 터미널이 있으면 거부하고 닫지 않는다", async () => {
    const path = leftover("unknown-output")
    shellAt(path, null)
    const { code, out } = await discard(path)
    assert.equal(code, 1, out)
    has(out, "마지막 출력 시각을 알 수 없다(term_shell)")
    has(out, "orca terminal close --terminal term_shell")
    lacks(calls(), "terminal close")
    exists(path, out)
  })
})
