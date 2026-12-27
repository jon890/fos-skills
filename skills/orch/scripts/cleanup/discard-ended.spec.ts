// PR 이 끝난 임시 워크트리를 모아 버리는 orch cleanup discard --ended 를 본다. 스펙의 REQ14 다.
// 하나를 버릴 때의 확인은 discard.spec.ts 와 temp-worktree-kept.spec.ts 가 본다. 실제 Orca, gh, lsof, Docker 와 워크트리는 건드리지 않는다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { beforeEach, describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { callIn, exists, finishedVerify, fx, git, gone, has, hook, inWorld, lacks, save, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit, type OrphanGit } from "../../tests/fixtures/orphan-git.ts"
import { answerNotPushed, commitIn, emptyReflog, plainTemp } from "../../tests/fixtures/temp-worktrees.ts"
import { withOrphanLock } from "../lib/cleanup/orphan-record.ts"
import { dedicatedFolder } from "../lib/cleanup/orphan-repos.ts"
import { writeMarker, writeTempRecord } from "../lib/cleanup/temp-records.ts"
import type { TempRecord } from "../lib/cleanup/temp-worktrees.schema.ts"
import { github } from "../lib/github/port.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { stateFile } from "../lib/state-layout.ts"

const DISCARD = join(import.meta.dirname, "discard.ts")
const TITLES = ["함께 버릴 수 있음", "사용자에게 물을 것", "PR 을 찾지 못함", "건드리지 않음"] as const
let world: OrphanGit

beforeEach(() => {
  world = orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
  fx.prViews["7"] = { state: "MERGED" }
  answerNotPushed()
})

const temp = (name: string, ref?: string) => plainTemp(join(fx.wts, name), ref)

// temp-add 로 만든 임시 워크트리. 확인용 파일 하나가 남아 있다
function made(name: string, until: TempRecord["until"] = { pr: 7 }): string {
  const path = temp(name)
  const sha = git("-C", path, "rev-parse", "HEAD")
  inWorld(() => {
    writeMarker(path, `m-${name}`)
    writeTempRecord(fx.repo, { name, path, sha, on_remote: true, at: new Date().toISOString(), session: null, run: null, reason: "합쳐 보기", until, marker: `m-${name}` })
  })
  writeFileSync(join(path, "check.spec.ts"), name)
  return path
}

async function ended(...argv: string[]): Promise<{ code: number; out: string }> {
  save()
  const done = await callIn(DISCARD, ["--ended", ...argv, "--repo", fx.repo])
  return { code: done.status, out: `${done.stdout}${done.stderr}` }
}

// 제목마다 그 묶음에 나온 글
function sections(out: string): Record<(typeof TITLES)[number], string> {
  const at = TITLES.map((title) => out.search(new RegExp(`^${title} \\d+개`, "m")))
  assert.ok(
    at.every((n, i) => n >= 0 && (i === 0 || n > at[i - 1])),
    out,
  )
  return Object.fromEntries(TITLES.map((title, i) => [title, out.slice(at[i], at[i + 1])])) as Record<(typeof TITLES)[number], string>
}

async function preview(): Promise<{ out: string; groups: ReturnType<typeof sections>; confirm: string }> {
  const { code, out } = await ended()
  assert.equal(code, 0, out)
  return { out, groups: sections(out), confirm: /--confirm ([0-9a-f]{16})/.exec(out)?.[1] ?? "" }
}

const events = () => (existsSync(fx.hookLog) ? readFileSync(fx.hookLog, "utf8").trim().split("\n") : []).filter(Boolean).map((line) => JSON.parse(line))

// GitHub 가 그 커밋이 들었다고 답할 PR
const answerPulls = (sha: string, numbers: number[]) => (fx.rest[`repos/owner/repo/commits/${sha}/pulls?per_page=100`] = [numbers.map((number) => ({ number }))])

// origin 의 theirs 브랜치에 있는 커밋을 꺼낸, 기록 없는 임시 워크트리. PR 번호마다 그 커밋이 head 이력에 있는지를 준다
function pulled(name: string, pulls: Record<number, boolean>): string {
  const maker = temp(`${name}-maker`)
  const sha = commitIn(maker, `${name}.txt`)
  git("-C", maker, "push", "-q", "origin", `${sha}:refs/heads/${name}-theirs`)
  git("-C", fx.repo, "worktree", "remove", "--force", maker)
  git("-C", fx.repo, "fetch", "-q", "origin")
  const main = git("-C", fx.repo, "rev-parse", "origin/main")
  for (const [n, holds] of Object.entries(pulls)) git("-C", `${fx.repo}-origin.git`, "update-ref", `refs/pull/${n}/head`, holds ? sha : main)
  answerPulls(sha, Object.keys(pulls).map(Number))
  answerPulls(main, [])
  fx.ghFailOn = []
  return temp(name, sha)
}

describe("REQ14: 묶음으로 나누기", () => {
  test("임시 워크트리를 네 묶음으로 나눠 보이고 아무것도 지우지 않는다", async () => {
    fx.prViews["9"] = { state: "OPEN" }
    const files = made("temp-files")
    const commit = made("temp-commit")
    const sha = commitIn(commit)
    const plain = temp("temp-pr-7")
    const open = made("temp-open", { pr: 9 })
    const held = made("temp-held")
    fx.held = [held]
    const marked = made("temp-marked")
    world.locks.set(marked, "보관")
    const reviewed = finishedVerify(join(fx.wts, "by-worker"))
    const branch = worktree("feat-a")
    hook("before-cleanup", 0)
    hook("after-cleanup", 0)

    const { out, groups } = await preview()
    for (const part of [`${files} (임시 워크트리, 합쳐 보기)`, "연결된 PR: #7 MERGED", "check.spec.ts"]) has(groups["함께 버릴 수 있음"], part)
    assert.match(groups["함께 버릴 수 있음"], /cleanup discard --ended --repo \S+ --confirm [0-9a-f]{16}$/m)
    for (const part of [commit, "연결된 PR: #7 MERGED", `${sha.slice(0, 7)}`, `cleanup discard ${commit} --repo ${fx.repo}`]) has(groups["사용자에게 물을 것"], part)
    // 이름의 숫자로 PR 을 정하지 않는다
    for (const part of [`${plain}: 만든 기록이 없고`, `cleanup discard ${plain} --repo ${fx.repo}`]) has(groups["PR 을 찾지 못함"], part)
    for (const part of [`${open}: 생성 기록의 PR #9 이 열려 있다`, `${held}: 그 경로를 쓰는 프로세스`, `${marked}: 남김 표시 (보관)`, `${reviewed}: 리뷰나 검증 워크트리`])
      has(groups["건드리지 않음"], part)
    for (const title of TITLES) {
      const paths = { "함께 버릴 수 있음": [files], "사용자에게 물을 것": [commit], "PR 을 찾지 못함": [plain], "건드리지 않음": [open, held, marked, reviewed] }
      assert.match(groups[title], new RegExp(`^${title} ${paths[title].length}개`))
      for (const other of TITLES) if (other !== title) for (const path of paths[title]) lacks(groups[other], path)
    }
    lacks(out, branch)
    assert.equal(out.match(/--confirm/g)?.length, 1, "확인 명령은 첫째 묶음에만 있다")
    for (const path of [files, commit, plain, open, held, marked, reviewed, branch]) exists(path, out)
    assert.deepEqual(events(), [])
  })

  for (const [what, spoil] of [
    ["멈춘 git 작업", (path: string) => mkdirSync(join(git("-C", path, "rev-parse", "--absolute-git-dir"), "rebase-merge"))],
    [
      "남길 무시 파일",
      (path: string) => {
        writeFileSync(join(fx.repo, ".git", "info", "exclude"), ".env.local\n")
        writeFileSync(join(path, ".env.local"), "KEY=1")
      },
    ],
    ["비어 있는 reflog", (path: string) => emptyReflog(path)],
  ] as const) {
    test(`${what} 때문에 사라지는 것을 다 되찾을 수 없으면 사용자에게 묻는다`, async () => {
      const path = made("temp-a")
      spoil(path)
      const { groups } = await preview()
      has(groups["사용자에게 물을 것"], path)
      lacks(groups["함께 버릴 수 있음"], path)
    })
  }

  test("status 에 안 보이게 표시한 파일이 있으면 사용자에게 묻는다", async () => {
    const seed = temp("seed")
    git("-C", seed, "push", "-q", "origin", `${commitIn(seed, "conf.txt")}:refs/heads/main`)
    git("-C", fx.repo, "worktree", "remove", "--force", seed)
    git("-C", fx.repo, "fetch", "-q", "origin")
    const path = made("temp-a")
    world.marks.set(path, { "conf.txt": "h" })
    has((await preview()).groups["사용자에게 물을 것"], path)
  })

  test("안에 다른 git 저장소가 있으면 그 안의 커밋을 알 수 없어 사용자에게 묻는다", async () => {
    const [clone, bare] = [made("temp-clone"), made("temp-bare")]
    git("init", "-q", "-b", "main", join(clone, "nested"))
    commitIn(join(clone, "nested"))
    for (const dir of ["objects", "refs"]) mkdirSync(join(bare, "origin.git", dir), { recursive: true })
    writeFileSync(join(bare, "origin.git", "HEAD"), "ref: refs/heads/main\n")
    const { out, groups } = await preview()
    has(groups["사용자에게 물을 것"], "안에 든 다른 git 저장소 1개: nested/")
    has(groups["사용자에게 물을 것"], "안에 든 다른 git 저장소 1개: origin.git/")
    lacks(out, "--confirm")
  })

  test("이름으로 통째로 버리는 무시 폴더 안의 저장소도 사용자에게 묻는다", async () => {
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), "dist/\nbuild/\n")
    const [plain, deep, bare] = [made("temp-plain"), made("temp-deep"), made("temp-bare")]
    for (const path of [plain, deep, bare]) {
      mkdirSync(join(path, "dist"))
      writeFileSync(join(path, "dist", "out.js"), "x")
    }
    mkdirSync(join(deep, "build", "a"), { recursive: true })
    git("init", "-q", "-b", "main", join(deep, "build", "a", "site"))
    for (const dir of ["objects", "refs"]) mkdirSync(join(bare, "dist", dir))
    writeFileSync(join(bare, "dist", "HEAD"), "ref: refs/heads/main\n")
    const { groups } = await preview()
    has(groups["함께 버릴 수 있음"], plain)
    for (const path of [deep, bare]) has(groups["사용자에게 물을 것"], path)
    has(groups["사용자에게 물을 것"], "안에 든 다른 git 저장소 1개: build/a/site/")
    has(groups["사용자에게 물을 것"], "안에 든 다른 git 저장소 1개: dist/")
  })

  test("추적하는 파일이 있는 폴더 안의 저장소도 사용자에게 묻는다", async () => {
    const seed = temp("seed")
    mkdirSync(join(seed, "sample", "deep"), { recursive: true })
    writeFileSync(join(seed, "sample", "deep", "app.js"), "x")
    git("-C", seed, "push", "-q", "origin", `${commitIn(seed, "conf.txt")}:refs/heads/main`)
    git("-C", fx.repo, "worktree", "remove", "--force", seed)
    git("-C", fx.repo, "fetch", "-q", "origin")
    const [plain, inner, bare] = [made("temp-plain"), made("temp-inner"), made("temp-renamed")]
    mkdirSync(join(inner, "sample", ".git"))
    for (const dir of ["objects", "refs"]) mkdirSync(join(bare, "sample", "deep", dir))
    writeFileSync(join(bare, "sample", "deep", "HEAD"), "ref: refs/heads/main\n")
    // git 은 추적하는 파일이 있는 폴더를 안의 저장소로 내지 않는다
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => {
      const done = run(args, call)
      return args.includes("status") ? { ...done, stdout: done.stdout.replace(/\?\? sample[^\0\n]*[\0\n]/g, "") } : done
    }
    const { groups } = await preview()
    has(groups["함께 버릴 수 있음"], plain)
    for (const path of [inner, bare]) has(groups["사용자에게 물을 것"], path)
    has(groups["사용자에게 물을 것"], "안에 든 다른 git 저장소 1개: sample/. ")
    has(groups["사용자에게 물을 것"], "안에 든 다른 git 저장소 1개: sample/deep/. ")
  })

  test("이 세션의 기준 폴더와 브랜치를 rebase 하다 멈춘 것은 건드리지 않는다", async () => {
    const [session, rebasing] = [made("temp-session"), made("temp-rebase")]
    const state = join(git("-C", rebasing, "rev-parse", "--absolute-git-dir"), "rebase-merge")
    mkdirSync(state)
    writeFileSync(join(state, "head-name"), "refs/heads/feat-r\n")
    fx.env.ORCH_SESSION_CWD = session
    const { out, groups } = await preview()
    has(groups["건드리지 않음"], `${session}: 이 세션의 기준 폴더`)
    has(groups["건드리지 않음"], `${rebasing}: 브랜치 feat-r 를 rebase 하던 워크트리다`)
    lacks(out, "--confirm")
  })

  test("모두 비었어도 묶음을 보이고, 확인 명령은 내지 않는다", async () => {
    const { out } = await preview()
    for (const title of TITLES) has(out, `${title} 0개`)
    lacks(out, "--confirm")
  })
})

describe("REQ14: 연결된 PR", () => {
  test("거기 띄운 worker 의 PR 로 찾고, PR 이 없으면 처음 꺼낸 커밋으로 넘겨짚지 않는다", async () => {
    const path = pulled("temp-a", { 8: true })
    fx.prViews["8"] = { state: "MERGED" }
    inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_w", terminal: null, worktree: path, run: null, branch: "feat-w" }))
    has((await preview()).groups["PR 을 찾지 못함"], `${path}: 거기 띄운 worker 의 PR 이 없다`)
    fx.prs["feat-w"] = ["CLOSED", git("-C", path, "rev-parse", "HEAD")]
    fx.prViews["1"] = { state: "CLOSED" }
    has((await preview()).groups["함께 버릴 수 있음"], "연결된 PR: #1 CLOSED")
  })

  // origin 의 브랜치에 커밋 하나를 올리고 그 해시를 준다
  function pushed(branch: string, from?: string): string {
    const maker = temp("maker", from)
    const sha = commitIn(maker, `${branch}${from ? 2 : ""}.txt`)
    git("-C", maker, "push", "-q", "origin", `${sha}:refs/heads/${branch}`)
    git("-C", fx.repo, "worktree", "remove", "--force", maker)
    git("-C", fx.repo, "fetch", "-q", "origin")
    return sha
  }
  // 머지 뒤 원격 브랜치를 지운 것. 커밋은 저장소에 남아 있다
  function dropped(branch: string): string {
    const sha = pushed(branch)
    git("-C", `${fx.repo}-origin.git`, "update-ref", "-d", `refs/heads/${branch}`)
    return sha
  }
  const launched = (path: string) => inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_w", terminal: null, worktree: path, run: null, branch: "feat-w" }))

  for (const [what, make] of [
    ["커밋이 이어지지 않으면", () => [dropped("old"), pushed("feat-w")]],
    ["옛 PR 이 갈라진 자리에서 새로 시작했으면", () => [dropped("old"), "origin/main"]],
    [
      "옛 PR 이 머지된 뒤에서 새로 시작했으면",
      () => {
        const old = pushed("main")
        return [old, pushed("feat-w", old)]
      },
    ],
  ] as const) {
    test(`이름만 같은 옛 PR 은 끝났다는 근거가 아니다: ${what} 찾지 못한 것이다`, async () => {
      const [head, at] = make()
      const path = temp("temp-a", at)
      writeFileSync(join(path, "new.ts"), "새 작업")
      launched(path)
      fx.prs["feat-w"] = ["MERGED", head]
      fx.prViews["1"] = { state: "MERGED" }
      has((await preview()).groups["PR 을 찾지 못함"], `${path}: 브랜치 이름이 같은 PR #1 이 거기 띄운 worker 의 것인지 확정하지 못했다`)
    })
  }

  test("같은 자리에 다시 만든 워크트리는 남아 있는 옛 worker 의 기록과 브랜치로 끝났다고 보지 않는다", async () => {
    const old = dropped("feat-w")
    git("-C", fx.repo, "branch", "feat-w", old)
    const path = temp("temp-a", pushed("other"))
    launched(path)
    fx.prs["feat-w"] = ["MERGED", old]
    fx.prViews["1"] = { state: "MERGED" }
    has((await preview()).groups["PR 을 찾지 못함"], `${path}: 브랜치 이름이 같은 PR #1 이`)
    // 그 자리에서 worker 가 쓰던 커밋을 거쳤으면 다른 커밋으로 옮긴 뒤에도 그 worker 의 PR 이다
    git("-C", path, "checkout", "-q", "--detach", old)
    git("-C", path, "checkout", "-q", "--detach", "origin/main")
    has((await preview()).groups["사용자에게 물을 것"], "연결된 PR: #1 MERGED")
  })

  test("worker 가 멈춘 뒤 PR 에 커밋이 더 올라갔어도 그 PR 로 찾는다", async () => {
    const at = pushed("feat-w")
    const path = temp("temp-a", at)
    launched(path)
    fx.prs["feat-w"] = ["CLOSED", pushed("feat-w", at)]
    fx.prViews["1"] = { state: "CLOSED" }
    has((await preview()).groups["함께 버릴 수 있음"], "연결된 PR: #1 CLOSED")
  })

  test("띄우기 기록을 읽지 못하면 worker 가 없던 것으로 보지 않고 건드리지 않는다", async () => {
    const paths = [pulled("temp-a", { 8: true }), made("temp-b")]
    fx.prViews["8"] = { state: "MERGED" }
    const { confirm } = await preview()
    launched(paths[0])
    inWorld(() => stateFile(fx.repo, "launched-workers", "ctx_w.json").write((file) => writeFileSync(file, "{")))
    const { groups } = await preview()
    for (const path of paths) has(groups["건드리지 않음"], `${path}: 연결된 PR 을 확인하지 못했다 (띄우기 기록 ctx_w.json 을 읽지 못했다)`)
    const { code, out } = await ended("--confirm", confirm)
    assert.equal(code, 1, out)
    for (const path of paths) exists(path, out)
  })

  test("띄우기 기록이 없어도 worker 목록에 그 자리가 있으면 처음 꺼낸 커밋으로 넘겨짚지 않는다", async () => {
    const path = pulled("temp-a", { 8: true })
    fx.prViews["8"] = { state: "MERGED" }
    fx.allWorkers = [{ dispatchId: "ctx_z", dispatchStatus: "completed", workerState: "done", resource: { worktreeId: `r::${path}`, ownershipState: "owned" } }]
    has((await preview()).groups["PR 을 찾지 못함"], `${path}: 거기 띄운 worker 의 PR 이 없다`)
  })

  test("PR 의 상태를 알 수 없으면 건드리지 않고, 상태는 캐시 없이 읽는다", async () => {
    const path = pulled("temp-a", { 8: true })
    fx.prViews["8"] = { state: "DRAFT" }
    has((await preview()).groups["건드리지 않음"], `${path}: 연결된 PR #8 의 상태를 알 수 없다 (DRAFT)`)
    const caches: unknown[] = []
    hook("before-cleanup", 0)
    fx.prViews["8"] = { state: "MERGED" }
    const { confirm } = await preview()
    fx.hooks.set(join(fx.repo, ".orch/hooks/before-cleanup.ts"), () => {
      Object.assign(github().pulls, { viewJson: (_n: number, _fields: string, read: { cache?: boolean }) => (caches.push(read.cache), { ok: true, value: { state: "MERGED" } }) })
      return { code: 0 }
    })
    const { code, out } = await ended("--confirm", confirm)
    assert.equal(code, 0, out)
    assert.deepEqual(caches, [false])
  })

  test("만든 기록의 PR 과 worker 의 PR 이 다르면 둘 다 끝나야 한다", async () => {
    const path = made("temp-a")
    inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_w", terminal: null, worktree: path, run: null, branch: "feat-w" }))
    fx.prs["feat-w"] = ["CLOSED", git("-C", path, "rev-parse", "HEAD")]
    fx.prViews["1"] = { state: "CLOSED" }
    has((await preview()).groups["함께 버릴 수 있음"], "연결된 PR: #7 MERGED, #1 CLOSED")
    // 목록에는 닫힌 것으로 남았어도 새로 읽은 상태를 따른다
    fx.prViews["1"] = { state: "OPEN" }
    has((await preview()).groups["건드리지 않음"], `${path}: 연결된 PR #1 이 열려 있다`)
  })

  test("끝나는 조건이 dispatch 인 기록은 처음 꺼낸 커밋으로 넘겨짚지 않는다", async () => {
    const path = made("temp-a", { dispatch: "ctx_done" })
    has((await preview()).groups["PR 을 찾지 못함"], `${path}: 만든 기록의 끝나는 조건이 PR 이 아니고`)
  })

  // 열린 PR #9 의 head 로 옮겨 일하는 워크트리
  function movedTo9(...paths: string[]): void {
    const sha = pushed("nine")
    git("-C", `${fx.repo}-origin.git`, "update-ref", "refs/pull/9/head", sha)
    answerPulls(sha, [9])
    for (const path of paths) git("-C", path, "checkout", "-q", "--detach", sha)
    fx.prViews["9"] = { state: "OPEN" }
  }

  for (const [what, make] of [
    ["처음 꺼낸 커밋", () => pulled("temp-a", { 8: true })],
    ["만든 기록", () => (pulled("temp-z", { 8: true }), made("temp-a"))],
  ] as const) {
    test(`${what}의 PR 이 끝났어도 지금 HEAD 가 든 PR 이 열려 있거나 조회에 실패하면 건드리지 않는다`, async () => {
      fx.prViews["8"] = { state: "MERGED" }
      const path = make()
      movedTo9(path)
      const { groups } = await preview()
      has(groups["건드리지 않음"], `${path}: 지금 HEAD 가 든 PR #9 이 열려 있다`)
      delete fx.rest[`repos/owner/repo/commits/${git("-C", path, "rev-parse", "HEAD")}/pulls?per_page=100`]
      has((await preview()).groups["건드리지 않음"], `${path}: 지금 HEAD 가 든 PR 을 확인하지 못했다 (커밋이 든 PR 을 조회하지 못했다`)
    })
  }

  for (const [what, onto, other] of [
    ["열린 PR 에 main 을", "refs/pull/9/head", "main"],
    ["main 에 열린 PR 을", "main", "refs/pull/9/head"],
  ] as const) {
    test(`${what} 합쳐 본 워크트리도 건드리지 않는다. 병합 위에 다시 병합해도 같다`, async () => {
      const path = made("temp-a")
      const nine = pushed("nine")
      const at = { "refs/pull/9/head": nine, main: pushed("main") }
      git("-C", `${fx.repo}-origin.git`, "update-ref", "refs/pull/9/head", nine)
      // push 하지 않은 병합은 GitHub 가 422 로 답해 PR 이 없는 것이다
      fx.prViews["9"] = { state: "OPEN" }
      git("-C", path, "checkout", "-q", "--detach", at[onto])
      git("-C", path, "merge", "-q", "--no-ff", "-m", "합친다", at[other])
      const merges = [git("-C", path, "rev-parse", "HEAD")]
      const third = pushed("third")
      git("-C", path, "merge", "-q", "--no-ff", "-m", "합친다", third)
      merges.push(git("-C", path, "rev-parse", "HEAD"))
      fx.ghFailOn = []
      answerPulls(nine, [9])
      for (const sha of [at.main, third, ...merges]) answerPulls(sha, [])
      has((await preview()).groups["건드리지 않음"], `${path}: 지금 HEAD 가 든 PR #9 이 열려 있다`)
      fx.prViews["9"] = { state: "MERGED" }
      has((await preview()).groups["함께 버릴 수 있음"], `${path} (`)
    })
  }

  test("지금 HEAD 가 든 PR 이 끝난 것은 연결된 PR 로 세지 않고, 지우기 직전에 다시 열렸으면 남긴다", async () => {
    const plain = pulled("temp-b", { 8: false })
    const path = pulled("temp-a", { 8: true })
    movedTo9(plain, path)
    Object.assign(fx.prViews, { 8: { state: "MERGED" }, 9: { state: "CLOSED" } })
    hook("before-cleanup", 0)
    const { groups, confirm } = await preview()
    has(groups["PR 을 찾지 못함"], `${plain}: 만든 기록이 없고`)
    has(groups["함께 버릴 수 있음"], "연결된 PR: #8 MERGED\n")
    fx.hooks.set(join(fx.repo, ".orch/hooks/before-cleanup.ts"), () => {
      Object.assign(github().pulls, { viewJson: (n: number) => ({ ok: true, value: { state: n === 9 ? "OPEN" : "MERGED" } }) })
      return { code: 0 }
    })
    const { code, out } = await ended("--confirm", confirm)
    assert.equal(code, 1, out)
    exists(path, out)
    has(out, `남김 ${path}: 지금 HEAD 가 든 PR #9 이 열려 있다`)
  })

  for (const [what, spoil, reason] of [
    ["PR 의 head 를 받지 못해", () => (fx.prs["feat-w"] = ["MERGED", "f".repeat(40)]), "PR #1 의 head 를 받지 못했다"],
    [
      "원격 브랜치를 읽지 못해",
      () => {
        const run = fx.git.run.bind(fx.git)
        fx.git.run = (args, call) => (args.includes("for-each-ref") && args.includes("--contains") ? { code: 128, stdout: "", stderr: "fatal: 읽지 못했다\n", timedOut: false } : run(args, call))
      },
      "PR #1 과 커밋 관계를 확인하지 못했다",
    ],
  ] as const) {
    test(`${what} worker 의 PR 인지 모르면 건드리지 않는다`, async () => {
      const at = pushed("feat-w")
      const path = temp("temp-a", at)
      launched(path)
      fx.prs["feat-w"] = ["MERGED", pushed("feat-w", at)]
      fx.prViews["1"] = { state: "MERGED" }
      has((await preview()).groups["함께 버릴 수 있음"], path)
      spoil()
      has((await preview()).groups["건드리지 않음"], `${path}: 연결된 PR 을 확인하지 못했다 (${reason})`)
    })
  }

  test("기록이 없으면 처음 꺼낸 커밋이 head 이력에 있는 PR 만 센다", async () => {
    const path = pulled("temp-a", { 8: true, 9: false })
    Object.assign(fx.prViews, { 8: { state: "MERGED" }, 9: { state: "OPEN" } })
    git("-C", path, "checkout", "-q", "--detach", "origin/main")
    const { groups } = await preview()
    has(groups["함께 버릴 수 있음"], path)
    has(groups["함께 버릴 수 있음"], "연결된 PR: #8 MERGED\n")
  })

  test("어느 PR 의 head 이력에도 없으면 찾지 못한 것이다", async () => {
    const path = pulled("temp-a", { 8: false })
    fx.prViews["8"] = { state: "MERGED" }
    has((await preview()).groups["PR 을 찾지 못함"], `${path}: 만든 기록이 없고, 처음 꺼낸 커밋`)
  })

  test("처음 꺼낸 커밋이 여러 PR 에 있으면 모두 끝났을 때만 모은다", async () => {
    const path = pulled("temp-a", { 8: true, 9: true })
    Object.assign(fx.prViews, { 8: { state: "MERGED" }, 9: { state: "OPEN" } })
    has((await preview()).groups["건드리지 않음"], `${path}: 연결된 PR #9 이 열려 있다`)
    fx.prViews["9"] = { state: "CLOSED" }
    has((await preview()).groups["함께 버릴 수 있음"], "연결된 PR: #8 MERGED, #9 CLOSED")
  })

  test("reflog 의 앞부분이 지워져 처음 꺼낸 커밋을 모르면 찾지 못한 것이다", async () => {
    const path = pulled("temp-a", { 8: true })
    fx.prViews["8"] = { state: "MERGED" }
    git("-C", path, "checkout", "-q", "--detach", "origin/main")
    git("-C", path, "checkout", "-q", "--detach", "origin/temp-a-theirs")
    // git reflog expire 처럼 만들 때의 줄만 없앤다
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => {
      const done = run(args, call)
      return args.includes("reflog") ? { ...done, stdout: done.stdout.split("\n").slice(0, -2).concat("").join("\n") } : done
    }
    has((await preview()).groups["PR 을 찾지 못함"], `${path}: 만든 기록이 없고, 처음 꺼낸 커밋도 알 수 없다`)
  })

  for (const [what, make, fail, reason] of [
    ["만든 기록의 PR", () => made("temp-a"), () => delete fx.prViews["7"], /PR #7 조회 실패/],
    ["커밋이 든 PR 목록", () => pulled("temp-a", { 7: true }), () => (fx.rest = {}), /확인하지 못했다 \(커밋이 든 PR 을 조회하지 못했다/],
    ["커밋으로 찾은 PR 의 상태", () => pulled("temp-a", { 7: true }), () => delete fx.prViews["7"], /연결된 PR #7 조회 실패/],
  ] as const) {
    test(`${what} 조회에 실패하면 건드리지 않고 까닭을 적는다. 앞서 받은 지문으로도 지우지 않는다`, async () => {
      const path = make()
      const { confirm } = await preview()
      assert.ok(confirm)
      fail()
      const { out, groups } = await preview()
      has(groups["건드리지 않음"], path)
      assert.match(groups["건드리지 않음"], reason)
      lacks(out, "--confirm")
      const done = await ended("--confirm", confirm)
      assert.equal(done.code, 1, done.out)
      exists(path, done.out)
    })
  }
})

describe("REQ14: --confirm", () => {
  test("첫째 묶음만 지우고 after-cleanup 은 지운 경로를 모아 한 번만 낸다", async () => {
    const paths = [made("temp-a"), made("temp-b")]
    const commit = made("temp-commit")
    commitIn(commit)
    const plain = temp("temp-plain")
    hook("before-cleanup", 0)
    hook("after-cleanup", 0)
    const { confirm } = await preview()
    const { code, out } = await ended("--confirm", confirm)
    assert.equal(code, 0, out)
    for (const path of paths) gone(path, out)
    for (const path of [commit, plain]) exists(path, out)
    const seen = events()
    assert.deepEqual(
      seen.map((event) => event.worktree ?? event.removed),
      [...paths, paths],
    )
    assert.deepEqual(seen.at(-1).skipped, [])
    has(out, "임시 워크트리 2개를 지우고 0개를 남겼다")
  })

  for (const [what, change] of [
    ["파일이 하나 늘면", () => writeFileSync(join(fx.wts, "temp-b", "late.txt"), "x")],
    ["새 워크트리가 묶음에 들어오면", () => made("temp-c")],
    ["묶음에서 하나가 빠지면", () => world.locks.set(join(fx.wts, "temp-b"), "보관")],
    ["원격에 없는 커밋이 생기면", () => commitIn(join(fx.wts, "temp-b"))],
  ] as const) {
    test(`미리 본 뒤 ${what} 아무것도 지우지 않고 다시 보라고 한다`, async () => {
      const paths = [made("temp-a"), made("temp-b")]
      hook("before-cleanup", 0)
      hook("after-cleanup", 0)
      const { confirm } = await preview()
      change()
      const { code, out } = await ended("--confirm", confirm)
      assert.equal(code, 1, out)
      has(out, "거부: 미리 본 뒤")
      has(out, "다시 보고 확인한다")
      for (const path of paths) exists(path, out)
      assert.deepEqual(events(), [])
    })
  }

  test("원격에 없는 커밋이 있는 것은 하나씩 버릴 때의 지문으로도 함께 지워지지 않는다", async () => {
    const path = made("temp-a")
    commitIn(path)
    lacks((await preview()).out, "--confirm")
    const single = await callIn(DISCARD, [path, "--repo", fx.repo])
    const { code, out } = await ended("--confirm", /--confirm ([0-9a-f]{16})/.exec(single.stdout)![1])
    assert.equal(code, 1, out)
    exists(path, out)
  })

  test("하나가 막히면 그것만 남기고 이유를 낸 뒤 나머지를 지운다. 종료 코드는 1 이다", async () => {
    const [a, b, c] = [made("temp-a"), made("temp-b"), made("temp-c")]
    hook("before-cleanup", 0)
    hook("after-cleanup", 0)
    const { confirm } = await preview()
    // b 의 차례에 저장소 핸들러가 거부한다
    const file = join(fx.repo, ".orch/hooks/before-cleanup.ts")
    fx.hooks.set(file, (input) => ({ code: basename(JSON.parse(input).worktree) === "temp-b" ? 1 : 0, stdout: "남긴다\n" }))
    const { code, out } = await ended("--confirm", confirm)
    assert.equal(code, 1, out)
    gone(a, out)
    exists(b, out)
    gone(c, out)
    has(out, `남김 ${b}: 저장소 핸들러 거부`)
    const after = events()
    assert.deepEqual(
      after.map(({ removed, skipped }) => [removed, skipped]),
      [[[a, c], [{ path: b, reason: "저장소 핸들러 거부" }]]],
    )
  })

  test("모두 막히면 after-cleanup 을 내지 않는다", async () => {
    const path = made("temp-a")
    const { confirm } = await preview()
    hook("before-cleanup", 1, "남긴다")
    hook("after-cleanup", 0)
    const { code, out } = await ended("--confirm", confirm)
    assert.equal(code, 1, out)
    exists(path, out)
    assert.deepEqual(
      events().filter((event) => "removed" in event),
      [],
    )
  })

  test("앞의 것을 지우는 동안 파일이 바뀐 것은 직전 확인에서 남는다", async () => {
    const [a, b] = [made("temp-a"), made("temp-b")]
    hook("before-cleanup", 0)
    const { confirm } = await preview()
    fx.hooks.set(join(fx.repo, ".orch/hooks/before-cleanup.ts"), () => (writeFileSync(join(b, "late.txt"), "x"), { code: 0 }))
    const { code, out } = await ended("--confirm", confirm)
    assert.equal(code, 1, out)
    gone(a, out)
    exists(b, out)
    has(out, `남김 ${b}: 미리 본 뒤 내용이 바뀌었다`)
  })

  test("처음 꺼낸 커밋으로 찾은 PR 이 지우기 직전에 다시 열렸으면 남긴다", async () => {
    const path = pulled("temp-a", { 8: true })
    fx.prViews["8"] = { state: "CLOSED" }
    hook("before-cleanup", 0)
    const { confirm } = await preview()
    fx.hooks.set(join(fx.repo, ".orch/hooks/before-cleanup.ts"), () => {
      Object.assign(github().pulls, { viewJson: () => ({ ok: true, value: { state: "OPEN" } }) })
      return { code: 0 }
    })
    const { code, out } = await ended("--confirm", confirm)
    assert.equal(code, 1, out)
    exists(path, out)
    has(out, `남김 ${path}: 연결된 PR #8 이 열려 있다`)
  })
})

describe("REQ14: 쓸 수 있는 때", () => {
  test("다른 실행이 판정하고 있거나 쓰기 제한에 걸리면 아무것도 지우지 않는다", async () => {
    const path = made("temp-a")
    const { confirm } = await preview()
    const busy = await inWorld(() => withOrphanLock(fx.repo, () => ended("--confirm", confirm)))
    assert.equal(busy!.value.code, 1, busy!.value.out)
    has(busy!.value.out, "다른 실행이 주인 없는 대상을 판정하고 있다")
    const guarded = await ended("--confirm", confirm, "--not-main", " ")
    assert.equal(guarded.code, 2, guarded.out)
    has(guarded.out, "NOT-MAIN-REASON")
    exists(path, guarded.out)
  })
})

describe("REQ14: 사용법", () => {
  test("경로와 함께 주거나 지문이 비면 사용법 오류다", async () => {
    const path = made("temp-a")
    for (const argv of [[path], [path, "--confirm", "0".repeat(16)], ["--confirm", ""]]) {
      const { code, out } = await ended(...argv)
      assert.equal(code, 2, out)
      has(out, "--ended")
      exists(path, out)
    }
  })

  test("폴더가 사라진 것은 까닭을 적고, 준 --base 는 안내하는 명령에도 붙는다", async () => {
    const lost = made("temp-lost")
    rmSync(lost, { recursive: true })
    made("temp-a")
    const { code, out } = await ended("--base", "main")
    assert.equal(code, 0, out)
    has(sections(out)["건드리지 않음"], `${lost}: 폴더가 없고 git 등록만 남았다`)
    assert.match(out, /--confirm [0-9a-f]{16} --base main$/m)
  })
})
