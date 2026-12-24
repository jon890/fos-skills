// 정리의 --orphans 단계와 ORPHAN-KEPT 알림을 본다. 아무것도 지우지 않고, 알림은 한 번만 간다.
// 실제 Orca, gh, lsof, Docker 와 워크트리는 건드리지 않는다.

import assert from "node:assert/strict"
import { join } from "node:path"
import { writeFileSync } from "node:fs"
import { beforeEach, describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { branches, exists, fx, git, has, inWorld, lacks, runSweep, squashMerge, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit } from "../../tests/fixtures/orphan-git.ts"
import { orphanItem, sendOrphanNotice } from "../lib/cleanup/orphan-notice.ts"
import { GRACE_MS, loadEntries, saveEntries } from "../lib/cleanup/orphan-record.ts"
import { dedicatedFolder } from "../lib/cleanup/orphan-repos.ts"

beforeEach(() => {
  orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
})

const entries = () => inWorld(() => loadEntries(fx.repo))

// 남은 작업이 있는 워크트리. 머지된 뒤 커밋 안 된 파일이 남았다
function leftover(name: string): string {
  const path = worktree(name)
  squashMerge(name, path)
  writeFileSync(join(path, "draft.txt"), "x")
  return path
}

// 기록의 처음 시각을 유예 앞으로 당긴다
function age(): void {
  inWorld(() => {
    const all = loadEntries(fx.repo)
    for (const entry of Object.values(all)) entry.first_seen = new Date(Date.now() - GRACE_MS - 1000).toISOString()
    saveEntries(fx.repo, all)
  })
}

type Sent = { kind: string; text: string; run: string | null }

async function notify(sent: Sent[], run: string | null = "run_main", fail = false): Promise<number> {
  return inWorld(() =>
    sendOrphanNotice(fx.repo, run, Date.now(), (kind, _pr, text, to) => {
      if (fail) throw new Error("보내지 못했다")
      sent.push({ kind, text, run: to })
    }),
  )
}

describe("주인 없는 워크트리의 기록과 알림", () => {
  test("--apply 없이는 판정만 내고 기록을 쓰지 않는다", async () => {
    const path = leftover("dry")
    const out = await runSweep(["--orphans"])
    has(out, "주인 없음 알림 대상")
    has(out, "주인 없음 합계")
    exists(path, out)
    assert.deepEqual(entries(), {})
  })

  test("--orphans 를 주지 않으면 판정하지 않는다", async () => {
    leftover("off")
    lacks(await runSweep(["--apply"]), "주인 없음")
  })

  test("--apply 는 기록만 하고 워크트리와 브랜치를 그대로 둔다", async () => {
    const path = leftover("kept")
    const out = await runSweep(["--orphans", "--apply"])
    exists(path, out)
    assert.ok(branches().has("kept"))
    const entry = Object.values(entries())[0]
    assert.equal(entry.verdict, "notify")
    assert.equal(entry.dirty, 1)
  })

  test("유예가 지나기 전에는 알리지 않고, 지나면 하나로 모아 한 번만 알린다", async () => {
    leftover("one")
    leftover("two")
    await runSweep(["--orphans", "--apply"])
    const sent: Sent[] = []
    assert.equal(await notify(sent), 0)
    age()
    assert.equal(await notify(sent), 2)
    await runSweep(["--orphans", "--apply"])
    assert.equal(await notify(sent), 0)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].kind, "ORPHAN-KEPT")
    for (const part of ["one", "two", "커밋 안 된 파일 1개", "cleanup discard", "worker launch --worktree"]) has(sent[0].text, part)
  })

  test("알림에는 남길 무시 파일의 이름만 있고 내용은 없다", async () => {
    const path = leftover("secret")
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), ".env*\n")
    writeFileSync(join(path, ".env.local"), "TOKEN=abc123")
    await runSweep(["--orphans", "--apply"])
    age()
    const sent: Sent[] = []
    await notify(sent)
    has(sent[0].text, ".env.local")
    lacks(sent[0].text, "abc123")
  })

  test("알림 전송에 실패하면 알린 시각을 적지 않고 다음에 다시 보낸다", async () => {
    leftover("retry")
    await runSweep(["--orphans", "--apply"])
    age()
    await assert.rejects(notify([], "run_main", true))
    assert.equal(Object.values(entries())[0].notified_at, undefined)
    const sent: Sent[] = []
    assert.equal(await notify(sent), 1)
  })

  test("Run 이 없으면 보내지도 적지도 않는다", async () => {
    leftover("no-run")
    await runSweep(["--orphans", "--apply"])
    age()
    const sent: Sent[] = []
    assert.equal(await notify(sent, null), 0)
    assert.equal(sent.length, 0)
    assert.equal(Object.values(entries())[0].notified_at, undefined)
  })

  test("주인이 생겼다 다시 없어지면 다시 알린다", async () => {
    const path = leftover("again")
    await runSweep(["--orphans", "--apply"])
    age()
    const sent: Sent[] = []
    await notify(sent)
    fx.prs.again = ["OPEN", git("-C", path, "rev-parse", "HEAD")]
    await runSweep(["--orphans", "--apply"])
    assert.deepEqual(entries(), {})
    delete fx.prs.again
    await runSweep(["--orphans", "--apply"])
    age()
    assert.equal(await notify(sent), 1)
    assert.equal(sent.length, 2)
  })

  test("폴더가 지워진 워크트리는 다른 등록을 건드리지 않고 그 등록 하나만 지우는 명령을 안내한다", () => {
    const item = orphanItem(fx.repo, join(fx.repo, "no-such-folder"), { verdict: "notify", reasons: ["전용 폴더 밖"], path: join(fx.repo, "no-such-folder"), branch: "lost-folder" })
    // 알린 뒤 등록이 이미 지워졌어도 이어 가기와 버리기의 뒤 명령이 돌아야 한다
    assert.equal(item.split(`{ git -C ${fx.repo} worktree remove ${join(fx.repo, "no-such-folder")} || true; } && `).length, 3)
    lacks(item, "prune")
    has(item, "cleanup discard lost-folder")
    lacks(item, "worker launch")
  })

  test("폴더가 지워졌고 끊긴 dispatch 가 있으면 워크트리를 되살린 뒤 resume 하게 안내한다", () => {
    const path = join(fx.repo, "no-such-folder")
    const item = orphanItem(fx.repo, path, { verdict: "notify", reasons: ["전용 폴더 밖"], path, branch: "lost-folder", lost: ["ctx_dead"] })
    has(item, `worktree add ${path} lost-folder && `)
    has(item, "worker resume --dispatch ctx_dead")
  })
})
