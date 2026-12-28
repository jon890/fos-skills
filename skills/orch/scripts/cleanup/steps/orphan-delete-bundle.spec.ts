// 기준 브랜치에 없는 커밋이 있는 주인 없는 것을 보관하고 지우는지 정리 명령으로 본다(orphan-delete.ts 의 archive, lib/cleanup/orphan-bundle.ts).
// 설계 docs/features/orch/orphan-cleanup/design.md 의 「커밋 보관」 이다. git 은 메모리 가짜이고 bundle 파일의 모양은 fixtures/orphan-git.ts 가 정한다.

import assert from "node:assert/strict"
import { existsSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { branches, exists, fx, git, gone, has, inWorld, runSweep, squashMerge, worktree } from "../../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit, type OrphanGit } from "../../../tests/fixtures/orphan-git.ts"
import { ageOrphans, answerNotPushed, beforeConfirm, commitIn, orphanConfig } from "../../../tests/fixtures/temp-worktrees.ts"
import type { OrphanHistory } from "../../lib/cleanup/orphan-history.schema.ts"
import { loadEntries, loadOrphans, saveEntries } from "../../lib/cleanup/orphan-record.ts"
import { dedicatedFolder } from "../../lib/cleanup/orphan-repos.ts"
import { savedText } from "../../lib/fs.ts"
import { stateFile } from "../../lib/state-layout.ts"

let world: OrphanGit

beforeEach(() => {
  world = orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
  answerNotPushed()
})

const sweep = () => runSweep(["--orphans", "--apply"])
const entries = () => inWorld(() => loadEntries(fx.repo))
const tipOf = (branch: string) => git("-C", fx.repo, "rev-parse", `refs/heads/${branch}`)

const bundles = () => {
  const dir = join(fx.tmp, "trash-default", "orphan-bundles", "repo")
  return existsSync(dir) ? readdirSync(dir) : []
}

const last = () =>
  inWorld(() => (savedText(stateFile(fx.repo, "orphan-history.jsonl")) ?? "").split("\n").filter(Boolean))
    .map((line) => JSON.parse(line) as OrphanHistory)
    .at(-1)!

// 워크트리 없이 브랜치만 남긴다
function alone(name: string, push = true): string {
  git("-C", fx.repo, "worktree", "remove", worktree(name, { push }))
  return `branch:${name}`
}

async function planned(...keys: string[]): Promise<void> {
  await sweep()
  ageOrphans()
  await sweep()
  for (const key of keys) assert.ok(entries()[key]?.would_delete_at, `${key} ${JSON.stringify(entries()[key])}`)
}

// 하루가 지난 뒤 여러 차례 돌아도 남고, 남은 작업으로 알린다
async function stays(key: string, branch: string): Promise<void> {
  await sweep()
  ageOrphans()
  for (let i = 0; i < 3; i++) await sweep()
  assert.ok(branches().has(branch))
  assert.equal(entries()[key].verdict, "notify", entries()[key].reasons.join())
}

// 기록에 적힌 되살리는 명령을 그대로 돌린다. 테스트의 경로와 이름에는 공백이 없어 감싼 따옴표만 뗀다
function restore(command: string): void {
  for (const one of command.split(" && ")) {
    const [name, ...args] = one.split(" ").map((word) => word.replace(/^'(.*)'$/, "$1"))
    assert.equal(name, "git")
    git(...args)
  }
}

// words 가 모두 든 git 을 실패하게 한다
function failGit(...words: string[]): void {
  const run = fx.git.run
  fx.git.run = (args, call) => (words.every((word) => args.includes(word)) ? { code: 128, stdout: "", stderr: `fatal: ${words[0]} 실패\n`, timedOut: false } : run.call(fx.git, args, call))
}

describe("커밋이 모두 원격의 브랜치에 있는 것", () => {
  test("PR 없이 푸시만 한 브랜치의 워크트리가 유예 뒤 보관되고 사라지며, 적힌 명령으로 같은 커밋이 되살아난다", async () => {
    const path = worktree("pushed", { commits: 2 })
    const tip = tipOf("pushed")
    await sweep()
    exists(path, await sweep())
    ageOrphans()
    has(await sweep(), `주인 없음 지울 예정 ${path}`)
    assert.deepEqual(bundles(), [], "지울 예정으로 적을 때는 보관하지 않는다")
    const out = await sweep()
    gone(path, out)
    assert.ok(!branches().has("pushed"))
    const row = last()
    assert.deepEqual([row.event, row.branch, row.tip, row.reason], ["deleted", "pushed", tip, "주인이 없고 커밋이 모두 원격에 있다"])
    assert.deepEqual(bundles(), [`${tip.slice(0, 12)}-pushed.bundle`])
    has(out, `보관 ${row.bundle}`)
    restore(row.restore!)
    assert.equal(tipOf("pushed"), tip)
  })

  test("워크트리 없는 브랜치와, 이름이 다른 원격 브랜치에만 커밋이 있는 브랜치도 똑같다", async () => {
    const key = alone("feat/나눈-것", false)
    const branch = key.slice("branch:".length)
    git("-C", fx.repo, "push", "-q", "origin", `refs/heads/${branch}:refs/heads/whole`)
    const tip = tipOf(branch)
    await planned(key)
    await sweep()
    assert.ok(!branches().has(branch))
    assert.deepEqual(bundles(), [`${tip.slice(0, 12)}-feat-나눈-것.bundle`])
    restore(last().restore!)
    assert.equal(tipOf(branch), tip)
  })

  test("고친 파일이나 이 브랜치의 stash 가 있으면 남긴다", async () => {
    const path = worktree("dirty")
    writeFileSync(join(path, "draft.txt"), "x")
    alone("stashed")
    world.stashes.push("WIP on stashed: 1234567 고치던 것")
    await stays(path, "dirty")
    await stays("branch:stashed", "stashed")
    assert.deepEqual(bundles(), [])
  })

  test("원격 추적 브랜치만 남고 실제 원격에서는 지워진 브랜치는 근거로 쓰지 않는다", async () => {
    const path = worktree("stale")
    const tip = tipOf("stale")
    git("-C", fx.repo, "push", "-q", "origin", "--delete", "stale")
    // 정리의 앞 단계가 --prune 으로 받아 지우므로, 받을 때마다 옛 추적 브랜치를 되돌려 놓는다
    const run = fx.git.run
    let planted = 0
    fx.git.run = (args, call) => {
      const done = run.call(fx.git, args, call)
      if (args.includes("fetch")) planted += run.call(fx.git, ["-C", fx.repo, "update-ref", "refs/remotes/origin/stale", tip]).code === 0 ? 1 : 0
      return done
    }
    await stays(path, "stale")
    assert.ok(planted > 0)
    assert.equal(git("-C", fx.repo, "rev-parse", "refs/remotes/origin/stale"), tip)
  })

  test("판정한 뒤 지우기 전에 원격에서 지워지면 남긴다", async () => {
    const path = worktree("late")
    await planned(path)
    beforeConfirm(2, () => void git("-C", fx.repo, "push", "-q", "origin", "--delete", "late"))
    const out = await sweep()
    exists(path, out)
    has(out, `주인 없음 지우지 않음 ${path}: 판정한 뒤 원격에서 커밋 ${tipOf("late").slice(0, 12)} 이 사라졌다`)
    assert.equal(entries()[path].blocked, undefined)
    await sweep()
    assert.equal(entries()[path].verdict, "notify")
  })

  test("원격을 읽지 못하면 판정할 때도 지울 때도 남긴다", async () => {
    const path = worktree("offline")
    await planned(path)
    const run = fx.git.run
    beforeConfirm(2, () => failGit("--refmap="))
    const out = await sweep()
    exists(path, out)
    has(out, `주인 없음 지우지 않음 ${path}: origin 의 브랜치를 받지 못했다`)
    exists(path, await sweep())
    assert.deepEqual([entries()[path].verdict, bundles()], ["keep", []])
    fx.git.run = run
    gone(path, await sweep())
  })

  for (const [what, words] of [
    ["보관이", ["bundle", "create"]],
    ["보관한 파일의 확인이", ["bundle", "verify"]],
  ] as const) {
    test(`${what} 실패하면 지우지 않고 까닭을 적는다. 만들다 만 파일도 남기지 않는다`, async () => {
      const path = worktree("unsaved")
      await planned(path)
      const run = fx.git.run
      failGit(...words)
      exists(path, await sweep())
      assert.ok(branches().has("unsaved"))
      assert.match(entries()[path].blocked!, /커밋을 보관하지 못했다/)
      assert.deepEqual(bundles(), [])
      fx.git.run = run
      gone(path, await sweep())
    })
  }

  test("보관하는 사이 브랜치가 움직여 다른 커밋이 담기면 지우지 않는다", async () => {
    const key = alone("moving")
    await planned(key)
    const run = fx.git.run
    fx.git.run = (args, call) => {
      if (args.includes("bundle") && args.includes("create")) {
        const tree = git("-C", fx.repo, "rev-parse", "refs/heads/moving^{tree}")
        git("-C", fx.repo, "update-ref", "refs/heads/moving", git("-C", fx.repo, "commit-tree", tree, "-p", "refs/heads/moving", "-m", "새 커밋"))
      }
      return run.call(fx.git, args, call)
    }
    await sweep()
    assert.ok(branches().has("moving"))
    assert.match(entries()[key].blocked!, /담긴 커밋이 다르다/)
  })

  test("보관한 뒤 지우기 직전에 새 커밋이 생기면 지우지 않는다. 보관한 파일은 다음에 같은 커밋이면 다시 쓴다", async () => {
    const path = worktree("busy")
    const old = tipOf("busy")
    await planned(path)
    beforeConfirm(3, () => void commitIn(path))
    const out = await sweep()
    exists(path, out)
    assert.ok(branches().has("busy"))
    assert.equal(bundles().length, 1)
    // 커밋과 같은 초에 되돌리면 reflog 의 마지막 줄이 앞과 같아 바뀐 것이 드러나지 않는다
    fx.git.run(["-C", path, "reset", "-q", "--hard", old], { env: { GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) + 10} +0000` } })
    await planned(path)
    gone(path, await sweep())
    assert.equal(bundles().length, 1)
  })

  test("워크트리에만 있던 ref 와 브랜치 밖의 커밋이 원격에만 있으면 그것도 보관하고 되살릴 수 있다", async () => {
    const path = worktree("extra", { commits: 0 })
    git("-C", path, "checkout", "-q", "--detach")
    const aside = commitIn(path)
    git("-C", path, "push", "-q", "origin", `${aside}:refs/heads/saved`)
    git("-C", path, "checkout", "-q", "extra")
    await planned(path)
    gone(path, await sweep())
    const row = last()
    assert.equal(row.reason, "주인이 없고 커밋이 모두 기준 브랜치에 있다")
    assert.equal(git("-C", fx.repo, "for-each-ref", "refs/orch/kept/"), "", "보관하려고 만든 이름은 남기지 않는다")
    restore(row.restore!)
    assert.equal(git("-C", fx.repo, "rev-parse", `refs/orch/kept/${aside}`), aside)
    assert.equal(tipOf("extra"), row.tip)
  })

  test("같은 변경이 기준에 들어간 브랜치에 브랜치 밖의 커밋이 있으면 끝 커밋도 함께 보관한다", async () => {
    const path = worktree("squashed")
    squashMerge("squashed", path, false)
    git("-C", path, "checkout", "-q", "--detach")
    const aside = commitIn(path)
    git("-C", path, "push", "-q", "origin", `${aside}:refs/heads/saved`)
    git("-C", path, "checkout", "-q", "squashed")
    const tip = tipOf("squashed")
    await planned(path)
    gone(path, await sweep())
    const row = last()
    assert.equal(row.reason, "주인이 없고 커밋이 모두 기준 브랜치에 있다")
    assert.ok(!row.restore!.includes(" branch "), "git 이 정리한 뒤에는 해시만으로 되살릴 수 없다")
    restore(row.restore!)
    assert.deepEqual([tipOf("squashed"), git("-C", fx.repo, "rev-parse", `refs/orch/kept/${aside}`)], [tip, aside])
  })

  test("남은 작업으로 알린 브랜치를 푸시하면 그때부터 하루를 다시 센다. 막히면 다시 알릴 수 있게 앞의 알림을 지운다", async () => {
    const path = worktree("resumed", { push: false })
    await stays(path, "resumed")
    inWorld(() => {
      const all = loadEntries(fx.repo)
      all[path].notified_at = new Date().toISOString()
      saveEntries(fx.repo, all)
    })
    git("-C", path, "push", "-q", "origin", "resumed")
    for (let i = 0; i < 3; i++) exists(path, await sweep())
    assert.deepEqual([entries()[path].verdict, entries()[path].would_delete_at, entries()[path].notified_at], ["delete", undefined, undefined])
    ageOrphans()
    exists(path, await sweep())
    gone(path, await sweep())
  })

  test("얕은 클론에서는 되살릴 수 있는지 알 수 없어 남기고 까닭을 적는다", async () => {
    const path = worktree("shallow")
    await planned(path)
    const run = fx.git.run
    fx.git.run = (args, call) => (args.includes("--is-shallow-repository") ? { code: 0, stdout: "true\n", stderr: "", timedOut: false } : run.call(fx.git, args, call))
    exists(path, await sweep())
    assert.match(entries()[path].blocked!, /얕은 클론/)
    assert.deepEqual(bundles(), [])
  })

  test("같은 변경이 기준에 들어간 브랜치는 전처럼 보관하지 않고 지운다", async () => {
    const path = worktree("done")
    squashMerge("done", path, false)
    const tip = tipOf("done")
    await planned(path)
    gone(path, await sweep())
    assert.deepEqual([bundles(), last().bundle], [[], undefined])
    restore(last().restore!)
    assert.equal(tipOf("done"), tip)
  })
})

describe("설정 cleanup.orphan.bundle_local", () => {
  test("꺼져 있으면 이 컴퓨터에만 있는 커밋은 남기고 알린다", async () => {
    const path = worktree("mine", { push: false })
    for (const orphan of [undefined, { bundle_local: false }]) {
      if (orphan) orphanConfig(orphan)
      await stays(path, "mine")
    }
    assert.deepEqual(entries()[path].cause, "commits")
    assert.deepEqual(bundles(), [])
  })

  test("켜면 유예 뒤 보관하고 지우며, 적힌 명령으로 되살아난다", async () => {
    orphanConfig({ bundle_local: true })
    const path = worktree("mine", { push: false })
    const key = alone("plain", false)
    const tips = [tipOf("mine"), tipOf("plain")]
    await planned(path, key)
    const out = await sweep()
    gone(path, out)
    assert.ok(!branches().has("mine") && !branches().has("plain"))
    assert.equal(last().reason, "주인이 없고 이 컴퓨터에만 있는 커밋을 보관했다")
    const removed = inWorld(() => loadOrphans(fx.repo)).removed!
    assert.deepEqual([removed.base, removed.remote, removed.local], [0, 0, 2])
    for (const command of removed.restore) restore(command)
    assert.deepEqual([tipOf("mine"), tipOf("plain")], tips)
  })

  test("하루 넘게 남아 있던 것도 켠 때부터 하루를 센다", async () => {
    const path = worktree("mine", { push: false })
    await stays(path, "mine")
    orphanConfig({ bundle_local: true })
    for (let i = 0; i < 3; i++) exists(path, await sweep())
    ageOrphans()
    await sweep()
    gone(path, await sweep())
  })

  test("켜도 고친 파일이 있으면 남긴다", async () => {
    orphanConfig({ bundle_local: true })
    const path = worktree("dirty", { push: false })
    writeFileSync(join(path, "draft.txt"), "x")
    await stays(path, "dirty")
    assert.equal(entries()[path].cause, "changes")
  })

  test("지울 예정인 뒤나 지우는 사이에 끄면 남긴다", async () => {
    orphanConfig({ bundle_local: true })
    const path = worktree("mine", { push: false })
    await planned(path)
    beforeConfirm(2, () => orphanConfig({ bundle_local: false }))
    const out = await sweep()
    exists(path, out)
    has(out, "설정 cleanup.orphan.bundle_local 이 꺼졌다")
    exists(path, await sweep())
    assert.equal(entries()[path].verdict, "notify")
  })

  test("값이 참거짓이 아니면 아무것도 지우지 않는다", async () => {
    const path = worktree("mine", { push: false })
    orphanConfig({ bundle_local: "yes" })
    await sweep()
    ageOrphans()
    for (let i = 0; i < 3; i++) exists(path, await sweep())
  })
})
