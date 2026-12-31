// cleanup-sweep.ts 테스트 가운데 머지 판정, PR 커밋 목록, 다른 Run 의 터미널, PR 찾기을 본다.
// 가짜 실행 파일, 상태와 공통 도우미는 fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { sweepLine } from "./cleanup-sweep.ts"
import { realPath } from "../lib/fs.ts"
import { allLaunches, recordLaunch } from "../lib/launch/launched.ts"
import { withRun } from "../lib/proc.ts"
import { claimFile, releaseClaim, takeClaim } from "../lib/queue/pr-claim.ts"
import { markFinishStarted } from "../lib/queue/finish-marks.ts"
import { stateFile } from "../lib/state-layout.ts"
import { VERIFY_MERGED_MS, readVerifyRecord, verifyPath, writeVerifyRecord } from "../lib/cleanup/verify-records.ts"
import { withVerificationLock } from "../lib/verification/store.ts"
import type { SweepContext } from "./cleanup-sweep.ts"
import {
  atTerminalList,
  branches,
  callIn,
  calls,
  deadTab,
  exists,
  finishedVerify,
  freshGoneBranch,
  fx,
  git,
  gone,
  handedOver,
  has,
  hook,
  inWorld,
  lacks,
  launched,
  mergedWorkerWithTerminal,
  remoteBranches,
  renamedWorktree,
  revive,
  runSweep,
  save,
  SCRIPT,
  squashMerge,
  sweepCalls,
  sweepEachList,
  worktree,
  type ListChange,
  type Row,
} from "../../tests/fixtures/cleanup-sweep.ts"
import { setMemoryReserve } from "../../tests/fixtures/github-memory-model.ts"
import { GH_CALLER_ENV } from "../lib/github/gh-caller.ts"
import { orphanGit } from "../../tests/fixtures/orphan-git.ts"
import { breakTempRecord, recordTemp } from "../../tests/fixtures/temp-worktrees.ts"

describe("머지 판정과 기본 정리", () => {
  // 사용자 결정 2026-11-24: PR 본문의 완료 근거 블록은 정리를 막지 않는다
  test("머지된 기능 PR 은 본문의 후속 검증이 대기여도 워크트리와 지시서를 지운다", async () => {
    const path = worktree("feat-domain")
    squashMerge("feat-domain", path)
    const specs = join(fx.repo, ".orch/specs")
    mkdirSync(specs, { recursive: true })
    const spec = join(specs, "spec-feature.md")
    writeFileSync(spec, "브랜치: `feat-domain`\n## 할 일 · 기능\n1. 루프를 쓴다(스펙: 새로 쓴다)\n")
    const head = String(fx.prs["feat-domain"][1])
    fx.prViews["1"] = {
      state: "MERGED",
      headRefOid: head,
      headRefName: "feat-domain",
      body: `<!-- fos-feature-evidence -->
검증 커밋: ${head}
후속 검증: 대기 | 배포 후 smoke
<!-- /fos-feature-evidence -->`,
    }
    const out = await runSweep(["--specs-dir", ".orch/specs", "--apply"])
    gone(path, out)
    assert.equal(existsSync(spec), false)
  })

  test("머지된 PR 의 배포 뒤 할 일이 끝나지 않았으면 지시서는 남긴다", async () => {
    const path = worktree("feat-domain")
    squashMerge("feat-domain", path)
    const specs = join(fx.repo, ".orch/specs")
    mkdirSync(specs, { recursive: true })
    const spec = join(specs, "spec-feature.md")
    writeFileSync(spec, "브랜치: `feat-domain`\n")
    mkdirSync(join(fx.repo, ".orch/state"), { recursive: true })
    writeFileSync(
      join(fx.repo, ".orch/state/followups.json"),
      JSON.stringify({ items: [{ pr: 1, title: "t", text: "배포 후 smoke", merge_commit: null, deploy: "none", added_at: "2026-11-20T00:00:00.000Z", notified_at: null, done_at: null, note: null }] }),
    )
    const out = await runSweep(["--specs-dir", ".orch/specs", "--apply"])
    gone(path, out)
    assert.equal(existsSync(spec), true)
    has(out, "배포 뒤 할 일이 남았다")
  })

  test("squash 머지된 worktree 를 터미널, dispatch, 지시서와 함께 정리한다", async () => {
    const path = worktree("feat-a")
    squashMerge("feat-a", path)
    fx.terminals = [{ handle: "term_a", worktreePath: path }]
    fx.workers = [{ dispatchId: "ctx_a", workerState: "succeeded", resource: { worktreeId: `x::${path}`, releaseState: "retained" } }]
    const specs = join(fx.repo, ".orch/specs")
    mkdirSync(specs, { recursive: true })
    writeFileSync(join(specs, "spec-feat-a.md"), "x")
    writeFileSync(join(specs, "spec-other.md"), "x")
    const out = await runSweep(["--run", "run_x", "--specs-dir", ".orch/specs", "--apply"])
    gone(path, out)
    assert.ok(!branches().has("feat-a"))
    assert.ok(!existsSync(join(specs, "spec-feat-a.md")))
    assert.ok(existsSync(join(specs, "spec-other.md")))
    has(calls(), "orca terminal close --terminal term_a")
    has(calls(), "orca orchestration worker-release --dispatch ctx_a")
  })

  test("이름이 워크트리와 달라도 브랜치 줄이 머지된 브랜치를 가리키는 지시서를 지운다", async () => {
    const path = worktree("feat-a")
    fx.workers = [{ dispatchId: "own", dispatchStatus: "completed", workerState: "succeeded", resource: { worktreeId: `repo::${path}` } }]
    squashMerge("feat-a", path)
    const specs = join(fx.repo, ".orch/specs")
    mkdirSync(specs, { recursive: true })
    writeFileSync(join(specs, "spec-328-pr3-resync.md"), "# 후속\n\n브랜치: `feat-a`\n")
    writeFileSync(join(specs, "spec-next.md"), "# 다음 PR\n\n- 브랜치: `feat-b`\n")
    writeFileSync(join(specs, "spec-common.md"), "지시서의 `브랜치:` 이름으로 만든다. `feat-a`\n")
    await runSweep(["--run", "run_x", "--specs-dir", ".orch/specs", "--apply"])
    assert.ok(!existsSync(join(specs, "spec-328-pr3-resync.md")))
    assert.ok(existsSync(join(specs, "spec-next.md")))
    assert.ok(existsSync(join(specs, "spec-common.md")))
  })

  describe("워크트리 없는 지시서", () => {
    const sweepArgs = (trash: string, extra: string[] = []) => ["--specs-dir", ".orch/specs", "--trash", trash, ...extra]

    function setup(): { specs: string; trash: string } {
      const specs = join(fx.repo, ".orch/specs")
      mkdirSync(specs, { recursive: true })
      return { specs, trash: join(fx.tmp, "trash") }
    }

    test("워크트리가 이미 없고 PR 이 MERGED 인 지시서를 판정 근거 한 줄과 함께 휴지통으로 옮긴다", async () => {
      const { specs, trash } = setup()
      fx.prs["gone-branch"] = ["MERGED", "a".repeat(40)]
      writeFileSync(join(specs, "spec-gone.md"), "# 끝난 일\n\n브랜치: `gone-branch`\n")
      writeFileSync(join(specs, "spec-open.md"), "# 진행 중\n\n브랜치: `open-branch`\n")
      fx.prs["open-branch"] = ["OPEN", "b".repeat(40)]
      writeFileSync(join(specs, "spec-nopr.md"), "# PR 전\n\n브랜치: `nopr-branch`\n")
      writeFileSync(join(specs, "spec-common.md"), "지시서의 `브랜치:` 이름으로 만든다.\n")
      const dry = await runSweep(sweepArgs(trash, ["--run", "run_x"]))
      has(dry, "워크트리 없는 지시서 판정")
      has(dry, "spec-gone.md: 브랜치 gone-branch PR #1 MERGED, 그 브랜치의 워크트리 없음")
      assert.ok(existsSync(join(specs, "spec-gone.md")), "dry-run 이 옮겼다")
      const out = await runSweep(sweepArgs(trash, ["--run", "run_x", "--apply"]))
      has(out, "워크트리 없는 지시서 판정")
      assert.ok(!existsSync(join(specs, "spec-gone.md")))
      assert.ok(existsSync(join(specs, "spec-open.md")))
      assert.ok(existsSync(join(specs, "spec-nopr.md")))
      assert.ok(existsSync(join(specs, "spec-common.md")))
      has(out, "지시서 옮김")
    })

    test("PR 이 없거나 닫힌 지시서, 브랜치 줄 없는 지시서는 cleanup.specs_days 가 지나야 옮긴다", async () => {
      const { specs, trash } = setup()
      const old = new Date(Date.now() - 4 * 86_400_000)
      const write = (name: string, text: string, stamp?: Date) => {
        writeFileSync(join(specs, name), text)
        if (stamp) utimesSync(join(specs, name), stamp, stamp)
      }
      write("spec-nopr-old.md", "브랜치: `nopr-old`\n", old)
      write("spec-closed-old.md", "브랜치: `closed-old`\n", old)
      fx.prs["closed-old"] = ["CLOSED", "c".repeat(40)]
      write("spec-nobranch-old.md", "# 메모\n", old)
      write("spec-nopr-new.md", "브랜치: `nopr-new`\n")
      write("spec-common.md", "공통\n", old)
      const out = await runSweep(sweepArgs(trash, ["--run", "run_x", "--apply"]))
      for (const name of ["spec-nopr-old.md", "spec-closed-old.md", "spec-nobranch-old.md"]) assert.ok(!existsSync(join(specs, name)), name)
      has(out, "spec-closed-old.md: 브랜치 closed-old 의 PR 이 닫혔다, 3일 넘게 바뀌지 않았다")
      for (const name of ["spec-nopr-new.md", "spec-common.md"]) assert.ok(existsSync(join(specs, name)), name)
      writeFileSync(join(fx.repo, ".orch/config.json"), JSON.stringify({ cleanup: { specs_days: 10 } }))
      write("spec-nopr-old2.md", "브랜치: `nopr-old2`\n", old)
      await runSweep(sweepArgs(trash, ["--run", "run_x", "--apply"]))
      assert.ok(existsSync(join(specs, "spec-nopr-old2.md")))
    })

    test("PR 을 읽지 못했거나, 같은 이름의 다른 저장소 PR 만 머지됐거나, 로컬 브랜치가 머지된 끝점과 다르면 지시서를 남긴다", async () => {
      const { specs, trash } = setup()
      const old = new Date(Date.now() - 4 * 86_400_000)
      const spec = (branch: string, stamp?: Date) => {
        const file = join(specs, `spec-${branch}.md`)
        writeFileSync(file, `브랜치: \`${branch}\`\n`)
        if (stamp) utimesSync(file, stamp, stamp)
        return file
      }
      const pr = (branch: string, state: string, isCrossRepository = false) => ({ number: 31, state, headRefOid: "a".repeat(40), headRefName: branch, isCrossRepository })
      fx.ghRaw["unread"] = "null"
      fx.ghRaw["forked"] = JSON.stringify([pr("forked", "MERGED", true)])
      fx.ghRaw["both-ways"] = JSON.stringify([pr("both-ways", "MERGED"), pr("both-ways", "CLOSED")])
      fx.prs["again"] = ["MERGED", "a".repeat(40)]
      git("-C", fx.repo, "update-ref", "refs/heads/again", "origin/main")
      const kept = [spec("unread", old), spec("forked"), spec("both-ways"), spec("again", old)]
      const out = await runSweep(sweepArgs(trash, ["--apply"]))
      for (const file of kept) assert.ok(existsSync(file), `${file}\n${out}`)
    })

    test("보존 기한이 지난 지시서도 worker 띄우기를 기다리는 동안은 남긴다", async () => {
      const { specs, trash } = setup()
      const old = new Date(Date.now() - 4 * 86_400_000)
      const pending = join(specs, "spec-pending.md")
      const failed = join(specs, "spec-failed.md")
      for (const file of [pending, failed]) {
        writeFileSync(file, "# 지시서\n")
        utimesSync(file, old, old)
      }
      const queue = join(fx.repo, ".orch", "queue")
      mkdirSync(queue, { recursive: true })
      const row = { command: "launch", args: [], cwd: fx.repo, registeredAt: old.getTime(), notifiedAt: null }
      writeFileSync(
        join(queue, "launch-wait.json"),
        JSON.stringify([
          { ...row, id: "pending", spec: pending },
          { ...row, id: "failed", spec: failed, outcome: { kind: "LAUNCH-WAIT-FAILED", text: "시작 실패" } },
        ]),
      )
      await runSweep(sweepArgs(trash, ["--run", "run_x", "--apply"]))
      assert.ok(existsSync(pending), "대기 중인 지시서를 옮겼다")
      assert.ok(!existsSync(failed), "결과 알림만 남은 지시서를 계속 보호했다")
    })

    test("옛 CLOSED PR 과 새 MERGED PR 이 섞인 브랜치도 배포 뒤 할 일이 남았으면 기한이 지나도 남긴다", async () => {
      const { specs, trash } = setup()
      const old = new Date(Date.now() - 4 * 86_400_000)
      const rows = JSON.stringify([
        { number: 9, state: "MERGED", headRefOid: "a".repeat(40), headRefName: "mixed", isCrossRepository: false },
        { number: 8, state: "CLOSED", headRefOid: "b".repeat(40), headRefName: "mixed", isCrossRepository: false },
      ])
      fx.ghRaw["mixed"] = rows
      fx.ghRaw["mixed-done"] = rows.replaceAll('"mixed"', '"mixed-done"').replace('"number":9', '"number":19')
      for (const [name, branch] of [
        ["spec-mixed.md", "mixed"],
        ["spec-mixed-done.md", "mixed-done"],
      ]) {
        writeFileSync(join(specs, name), `브랜치: \`${branch}\`\n`)
        utimesSync(join(specs, name), old, old)
      }
      mkdirSync(join(fx.repo, ".orch/state"), { recursive: true })
      writeFileSync(join(fx.repo, ".orch/state/followups.json"), JSON.stringify({ items: [{ pr: 9, text: "배포 뒤 확인", deploy: "success", done_at: null }] }))
      const out = await runSweep(sweepArgs(trash, ["--run", "run_x", "--apply"]))
      assert.ok(existsSync(join(specs, "spec-mixed.md")))
      has(out, "spec-mixed.md: PR #9 의 배포 뒤 할 일이 남았다")
      assert.ok(!existsSync(join(specs, "spec-mixed-done.md")))
    })

    test("브랜치를 여럿 적은 지시서는 어느 PR 이든 배포 뒤 할 일이 남았으면 남긴다", async () => {
      const { specs, trash } = setup()
      fx.ghRaw["first"] = JSON.stringify([{ number: 21, state: "MERGED", headRefOid: "a".repeat(40), headRefName: "first", isCrossRepository: false }])
      fx.ghRaw["second"] = JSON.stringify([{ number: 22, state: "MERGED", headRefOid: "b".repeat(40), headRefName: "second", isCrossRepository: false }])
      const spec = join(specs, "spec-two.md")
      writeFileSync(spec, "브랜치: `first`\n브랜치: `second`\n")
      mkdirSync(join(fx.repo, ".orch/state"), { recursive: true })
      writeFileSync(join(fx.repo, ".orch/state/followups.json"), JSON.stringify({ items: [{ pr: 21, text: "배포 뒤 확인", deploy: "success", done_at: null }] }))
      const out = await runSweep(sweepArgs(trash, ["--run", "run_x", "--apply"]))
      assert.ok(existsSync(spec), out)
      has(out, "spec-two.md: PR #21 의 배포 뒤 할 일이 남았다")
    })

    test("브랜치를 여럿 적은 지시서는 한 브랜치의 워크트리를 지울 때 함께 옮기지 않는다", async () => {
      const { specs, trash } = setup()
      const path = worktree("feat-done")
      squashMerge("feat-done", path)
      fx.prs["feat-open"] = ["OPEN", "b".repeat(40)]
      const spec = join(specs, "spec-two.md")
      writeFileSync(spec, "브랜치: `feat-done`\n브랜치: `feat-open`\n")
      const out = await runSweep(sweepArgs(trash, ["--apply"]))
      gone(path, out)
      assert.ok(existsSync(spec), out)
      has(out, "spec-two.md: 브랜치 feat-open 에 열린 PR 이 있다")
    })

    for (const by of ["이름", "띄우기 기록"]) {
      test(`${by}으로 찾은 지시서도 다른 브랜치를 적었으면 워크트리와 함께 옮기지 않는다`, async () => {
        const { specs, trash } = setup()
        const path = worktree("feat-done")
        squashMerge("feat-done", path)
        fx.prs["feat-open"] = ["OPEN", "b".repeat(40)]
        const spec = join(specs, by === "이름" ? `spec-${basename(path)}.md` : "spec-two.md")
        writeFileSync(spec, "브랜치: `feat-done`\n브랜치: `feat-open`\n")
        if (by !== "이름") recordLaunch(fx.repo, { dispatch: "ctx_two", branch: "feat-done", worktree: path, terminal: null, run: null, spec })
        const out = await runSweep(sweepArgs(trash, ["--apply"]))
        gone(path, out)
        assert.ok(existsSync(spec), out)
        has(out, `${basename(spec)}: 브랜치 feat-open 에 열린 PR 이 있다`)
      })
    }

    test("rebase 로 멈춰 브랜치가 안 보이는 워크트리의 지시서는 옮기지 않는다", async () => {
      const { specs, trash } = setup()
      const path = worktree("feat-rebase")
      squashMerge("feat-rebase", path)
      git("-C", path, "checkout", "-q", "--detach", "origin/main")
      const state = join(fx.repo, ".git/worktrees", basename(path), "rebase-merge")
      mkdirSync(state, { recursive: true })
      writeFileSync(join(state, "head-name"), "refs/heads/feat-rebase\n")
      const spec = join(specs, "spec-r.md")
      writeFileSync(spec, "브랜치: `feat-rebase`\n")
      const out = await runSweep(sweepArgs(trash, ["--apply"]))
      exists(path, out)
      assert.ok(existsSync(spec), out)
      has(out, "spec-r.md: 브랜치 feat-rebase 의 워크트리가 남아 있다")
    })

    test("주 checkout 이 rebase 로 멈췄으면 그 브랜치의 지시서는 옮기지 않는다", async () => {
      const { specs, trash } = setup()
      fx.prs["feat-main"] = ["MERGED", "a".repeat(40)]
      git("-C", fx.repo, "checkout", "-q", "--detach", "origin/main")
      mkdirSync(join(fx.repo, ".git/rebase-merge"), { recursive: true })
      writeFileSync(join(fx.repo, ".git/rebase-merge/head-name"), "refs/heads/feat-main\n")
      const spec = join(specs, "spec-m.md")
      writeFileSync(spec, "브랜치: `feat-main`\n")
      const out = await runSweep(sweepArgs(trash, ["--apply"]))
      assert.ok(existsSync(spec), out)
    })

    test("워크트리가 남은 브랜치의 지시서는 옮기지 않는다", async () => {
      const { specs, trash } = setup()
      const path = worktree("still-here")
      fx.prs["still-here"] = ["MERGED", git("-C", path, "rev-parse", "HEAD")]
      writeFileSync(join(specs, "spec-still.md"), "# 남음\n\n브랜치: `still-here`\n")
      writeFileSync(join(path, "dirty.txt"), "x")
      const out = await runSweep(sweepArgs(trash, ["--run", "run_x", "--apply"]))
      assert.ok(existsSync(join(specs, "spec-still.md")))
      lacks(out, "워크트리 없는 지시서 판정")
    })

    test("다른 Run 의 working dispatch 가 가리키는 지시서는 PR 이 MERGED 이고 워크트리가 없어도 남기고, 가리키지 않는 지시서는 옮긴다", async () => {
      const { specs, trash } = setup()
      // 다른 Run 의 worker 가 같은 워크트리에서 브랜치를 바꿔 다음 PR 을 한다. 옛 브랜치는 머지됐고 그 이름의 워크트리는 없다
      const liveSpec = join(specs, "spec-live.md")
      writeFileSync(liveSpec, "# 이어 하는 일\n\n브랜치: `prev-branch`\n")
      writeFileSync(join(specs, "spec-done.md"), "# 끝난 일\n\n브랜치: `done-branch`\n")
      fx.prs["prev-branch"] = ["MERGED", "a".repeat(40)]
      fx.prs["done-branch"] = ["MERGED", "b".repeat(40)]
      const other = { runId: "run_other", taskId: "task_other", dispatchId: "ctx_other", dispatchStatus: "running", workerState: "working", agentTerminalHandle: "term_other" }
      fx.runs = { run_x: [], run_other: [other] }
      fx.allWorkers = [other]
      fx.tasks = [{ id: "task_other", runId: "run_other", status: "completed", spec: `지시서 ${liveSpec} 를 끝까지 읽고 수행한다.` }]
      const out = await runSweep(sweepArgs(trash, ["--run", "run_x", "--apply"]))
      assert.ok(existsSync(liveSpec), `다른 Run 이 쓰는 지시서를 옮겼다: ${out}`)
      has(out, `워크트리 없는 지시서 남김 ${liveSpec}: 살아 있는 dispatch 가 가리킨다`)
      assert.ok(!existsSync(join(specs, "spec-done.md")), "살아 있는 dispatch 가 없는 지시서를 남겼다")
      has(out, "spec-done.md: 브랜치 done-branch PR #")
    })

    test("모든 Run 의 살아 있는 dispatch 를 읽지 못하면 머지된 브랜치의 지시서도 옮기지 않는다", async () => {
      const { specs, trash } = setup()
      writeFileSync(join(specs, "spec-done.md"), "# 끝난 일\n\n브랜치: `done-branch`\n")
      fx.prs["done-branch"] = ["MERGED", "b".repeat(40)]
      // run-list 가 없는 옛 Orca 이고 전체 worker 목록도 한 Run 범위로 좁혀져 모든 Run 을 읽지 못한다. 이 Run 의 목록은 읽힌다
      fx.runs = null
      fx.scope = "bound"
      const out = await runSweep(sweepArgs(trash, ["--run", "run_x", "--apply"]))
      assert.ok(existsSync(join(specs, "spec-done.md")), out)
      has(out, "워크트리 없는 지시서 남김")
      lacks(out, "워크트리 없는 지시서 판정")
    })

    test("옮길 후보가 없으면 모든 Run 조회를 부르지 않는다", async () => {
      const { specs, trash } = setup()
      writeFileSync(join(specs, "spec-open.md"), "# 진행 중\n\n브랜치: `open-branch`\n")
      fx.prs["open-branch"] = ["OPEN", "b".repeat(40)]
      await runSweep(sweepArgs(trash, ["--run", "run_x", "--apply"]))
      assert.deepEqual(sweepCalls("run-list"), [])
    })

    test("같은 브랜치에 PR 이 여럿이면 가장 최신 PR 로 판정한다(목록은 최신순)", async () => {
      const { specs, trash } = setup()
      // gh pr list --head 는 만든 시각 역순이다. 맨 앞(#2)이 최신, 뒤(#1)가 오래된 PR
      fx.ghRaw["reused-branch"] = JSON.stringify([
        { number: 2, state: "MERGED", headRefOid: "c".repeat(40), headRefName: "reused-branch", isCrossRepository: false },
        { number: 1, state: "MERGED", headRefOid: "d".repeat(40), headRefName: "reused-branch", isCrossRepository: false },
      ])
      writeFileSync(join(specs, "spec-reused.md"), "# 재사용\n\n브랜치: `reused-branch`\n")
      const out = await runSweep(sweepArgs(trash, ["--run", "run_x", "--apply"]))
      has(out, "spec-reused.md: 브랜치 reused-branch PR #2 MERGED")
      lacks(out, "PR #1 MERGED")
    })
  })

  test("띄우기 기록에 연결된 검사용 로컬 브랜치는 patch 가 base 에 들어간 경우 sweep 한다", async () => {
    const branch = "jon890/b87-items-clean"
    git("-C", fx.repo, "checkout", "-q", "-b", branch, "origin/main")
    writeFileSync(join(fx.repo, "scratch.txt"), "검사용 변경\n")
    git("-C", fx.repo, "add", "-A")
    git("-C", fx.repo, "commit", "-q", "-m", "검사용 변경")
    const scratchHead = git("-C", fx.repo, "rev-parse", "HEAD")
    git("-C", fx.repo, "checkout", "-q", "main")
    git("-C", fx.repo, "push", "-q", "origin", `${scratchHead}:refs/heads/main`)
    const oldOrchDir = process.env.ORCH_DIR
    process.env.ORCH_DIR = join(fx.repo, ".orch")
    recordLaunch(fx.repo, { dispatch: "scratch-owner", branch: "jon890/b87-items", worktree: fx.repo, terminal: null, run: null })
    assert.equal(
      allLaunches(fx.repo).some((launch) => launch.branch === "jon890/b87-items"),
      true,
    )
    if (oldOrchDir === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = oldOrchDir
    const dry = await runSweep()
    has(dry, `브랜치를 지울 것 ${branch}`)
    assert.ok(branches().has(branch))
    const applied = await runSweep(["--apply"])
    has(applied, `브랜치 삭제 ${branch}`)
    assert.ok(!branches().has(branch))
  })

  test("dry-run 은 아무것도 바꾸지 않는다", async () => {
    const path = worktree("feat-a")
    squashMerge("feat-a", path)
    const out = await runSweep()
    has(out, "정리")
    exists(path, out)
    assert.ok(branches().has("feat-a"))
  })

  test("dry-run 은 지울 것으로 낸 로컬 브랜치와 원격 브랜치, 끝난 dispatch 를 그대로 둔다", async () => {
    const path = mergedWorkerWithTerminal("feat-used", "succeeded", "completed")
    git("-C", path, "push", "-q", "origin", "feat-used")
    const bare = worktree("feat-bare")
    fx.prs["feat-bare"] = ["MERGED", git("-C", bare, "rev-parse", "HEAD")]
    git("-C", fx.repo, "worktree", "remove", bare)
    const out = await runSweep(["--run", "run_x"])
    has(out, "dispatch 를 release 할 것 ctx_s")
    lacks(calls(), "worker-release")
    lacks(calls(), "terminal close")
    has(out, "브랜치를 지울 것 feat-bare")
    assert.ok(branches().has("feat-bare") && branches().has("feat-used"), out)
    has(out, "원격 브랜치를 지울 것 feat-bare")
    has(out, "원격 브랜치를 지울 것 feat-used")
    assert.ok(remoteBranches().has("feat-bare") && remoteBranches().has("feat-used"), out)
    exists(path, out)
  })

  test("OPEN PR 의 worktree 는 남긴다", async () => {
    const path = worktree("feat-b")
    fx.prs["feat-b"] = ["OPEN", git("-C", path, "rev-parse", "HEAD")]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "남김")
    assert.ok(remoteBranches().has("feat-b"))
  })

  test("커밋 안 된 변경이 있는 worktree 는 건너뛴다", async () => {
    const path = worktree("feat-c")
    squashMerge("feat-c", path)
    writeFileSync(join(path, "new.txt"), "x")
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "커밋 안 된 변경")
  })

  test("머지된 PR HEAD 뒤에 커밋이 더해진 worktree 는 남긴다", async () => {
    const path = worktree("feat-d")
    squashMerge("feat-d", path)
    writeFileSync(join(path, "later.txt"), "x")
    git("-C", path, "add", "-A")
    git("-C", path, "commit", "-q", "-m", "later")
    const out = await runSweep(["--apply"])
    exists(path, out)
    // 끝 커밋이 PR HEAD 의 조상이 아니므로 그 PR 의 브랜치로 보지 않고, base 에 없는 커밋이 있어 남긴다
    has(out, "남김")
    assert.ok(branches().has("feat-d"))
  })

  test("원격에 없는 커밋을 세지 못하면 머지된 worktree 도 터미널을 닫지 않고 남긴다", async () => {
    const path = mergedWorkerWithTerminal("feat-unseen", "succeeded", "completed")
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.includes(path) && args.includes("rev-list") && args.includes("--not") ? { code: 128, stdout: "", stderr: "fatal: 실패\n", timedOut: false } : run(args, call))
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, `건너뜀 ${path}: 원격에 없는 커밋 확인 실패`)
    lacks(calls(), "terminal close")
    lacks(calls(), "worker-release")
  })

  test("다른 도구가 이유 없이 잠근 머지된 worktree 도 터미널을 닫지 않고 남긴다", async () => {
    const path = mergedWorkerWithTerminal("feat-locked", "succeeded", "completed")
    orphanGit(fx.git).locks.set(realPath(path), "")
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 남김 표시`)
    lacks(calls(), "terminal close")
  })

  test("워크트리 목록 조회가 어느 차례에 한 번 실패해도 잠근 worktree 의 터미널을 닫지 않는다", async () => {
    const path = mergedWorkerWithTerminal("feat-locked-unread", "succeeded", "completed")
    orphanGit(fx.git).locks.set(realPath(path), "다시 볼 것")
    const run = fx.git.run.bind(fx.git)
    const outs: string[] = []
    // 몇 번째 조회가 남김 표시를 읽는지에 기대지 않으려고 차례를 하나씩 바꾼다. 실패할 차례가 오지 않으면 모두 본 것이다.
    // 어느 조회가 실패했는지에 따라 종료 코드가 달라 그것은 보지 않는다
    for (let nth = 1, failed = true; failed; nth++) {
      let seen = 0
      fx.git.run = (args, call) => (args.join(" ").endsWith("worktree list --porcelain") && ++seen === nth ? { code: 128, stdout: "", stderr: "fatal: 실패\n", timedOut: false } : run(args, call))
      save()
      const args = ["--repo", fx.repo, "--trash", join(fx.tmp, "trash"), "--wait", "0.01", "--poll-interval", "0.01", "--run", "run_x", "--apply"]
      outs.push((await callIn(SCRIPT, args)).stdout)
      failed = seen >= nth
      exists(path, outs.at(-1)!)
      lacks(calls(), "terminal close")
    }
    has(outs.join("\n"), `남김 ${path}: 남김 표시 확인 실패`)
  })

  test("git 이 머지된 worktree 를 지우지 못하면 지시서와 브랜치를 남기고 지운 목록에 넣지 않는다", async () => {
    const path = worktree("feat-stuck")
    squashMerge("feat-stuck", path)
    const spec = join(fx.repo, ".orch/specs/spec-feat-stuck.md")
    mkdirSync(join(fx.repo, ".orch/specs"), { recursive: true })
    writeFileSync(spec, "브랜치: `feat-stuck`\n")
    hook("after-cleanup", 0)
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.includes("worktree") && args.includes("remove") ? { code: 128, stdout: "", stderr: "fatal: 실패\n", timedOut: false } : run(args, call))
    const out = await runSweep(["--specs-dir", ".orch/specs", "--apply"])
    exists(path, out)
    exists(spec, out)
    assert.ok(branches().has("feat-stuck"), out)
    const { removed, skipped } = JSON.parse(readFileSync(fx.hookLog, "utf8"))
    assert.deepEqual(removed, [])
    assert.deepEqual(
      skipped.map((one: { path: string }) => one.path),
      [path],
    )
  })

  test("살아 있는 worker 의 worktree 는 건너뛴다", async () => {
    const path = worktree("feat-e")
    squashMerge("feat-e", path)
    fx.workers = [{ dispatchId: "ctx_e", workerState: "working", resource: { worktreeId: `x::${path}` } }]
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "살아 있는 worker ctx_e")
  })

  test("프로세스가 쥔 경로는 다음 실행에서 다시 시도한다", async () => {
    const path = worktree("feat-f")
    squashMerge("feat-f", path)
    fx.held = [path]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "다음 실행에서 다시 시도")
    fx.held = []
    const again = await runSweep(["--apply"])
    gone(path, again)
  })

  test("upstream 이 gone 이고 커밋이 base 에 있어도 PR 이 없으면 바로 지우지 않고 유예에 맡긴다", async () => {
    const path = worktree("feat-g")
    git("-C", fx.repo, "merge", "-q", "--no-ff", "-m", "merge g", "feat-g")
    git("-C", fx.repo, "push", "-q", "origin", "main")
    git("-C", fx.repo, "push", "-q", "origin", "--delete", "feat-g")
    const out = await runSweep(["--apply"])
    handedOver(path, out)
    assert.ok(branches().has("feat-g"))
  })

  test("upstream 이 gone 이어도 base 에 없는 커밋이 있으면 남긴다", async () => {
    const path = worktree("feat-h")
    git("-C", fx.repo, "push", "-q", "origin", "--delete", "feat-h")
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "base 에 없는 커밋 1 개")
  })

  test("worktree 없는 로컬 브랜치를 원격과 함께 지운다", async () => {
    const path = worktree("feat-i")
    const head = git("-C", path, "rev-parse", "HEAD")
    git("-C", fx.repo, "worktree", "remove", path)
    fx.prs["feat-i"] = ["MERGED", head]
    const out = await runSweep(["--apply"])
    assert.ok(!branches().has("feat-i"), out)
    assert.ok(!remoteBranches().has("feat-i"))
  })

  test("release 브랜치는 건드리지 않는다", async () => {
    const path = worktree("release/1.0")
    squashMerge("release/1.0", path)
    const out = await runSweep(["--apply"])
    exists(path, out)
  })

  test("cherry 로 판정한 브랜치는 succeeded dispatch 의 터미널이 살아 있으면 살아 있는 worker 다", async () => {
    const path = freshGoneBranch("prompt-fix")
    fx.workers = [{ dispatchId: "ctx_p", workerState: "succeeded", agentTerminalHandle: "term_p", resource: { worktreeId: `x::${path}` } }]
    fx.terminals = [{ handle: "term_p", worktreePath: path }]
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "살아 있는 worker ctx_p")
    lacks(calls(), "terminal close")
    lacks(calls(), "worker-release")
  })

  test("PR 이 MERGED 이고 worker 가 끝났으면 남은 터미널을 닫고 정리한다", async () => {
    const path = mergedWorkerWithTerminal("sensor-fail", "succeeded", "completed")
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    has(calls(), "terminal close --terminal term_s")
  })

  test("마무리가 돈 표시가 없는 머지된 PR 은 치우면서 FINISH-MISSING 을 낸다", async () => {
    const path = mergedWorkerWithTerminal("direct-merge", "succeeded", "completed")
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    has(out, "FINISH-MISSING #1 direct-merge: 머지 뒤 마무리(finish-pr)가 돈 적이 없다")
  })

  test("마무리 실행권이 남아 있으면 작업 폴더를 남기고 대기 실패 뒤 정리할 때 누락을 알린다", async () => {
    const path = mergedWorkerWithTerminal("wait-merge", "succeeded", "completed")
    const ps = { code: 0, stdout: "Mon Dec 15 10:00:00 2026 node finish-pr", stderr: "", timedOut: false }
    fx.answers.set(join(fx.bin, "ps"), (args) => (args.includes("lstart=") ? ps : null))
    const taken = inWorld(() => {
      markFinishStarted(fx.repo, 1, "queue")
      const file = claimFile(fx.repo, "finish", 1)
      return withRun(
        () => ps,
        () => takeClaim(file),
      )
    })
    assert.equal(taken.kind, "taken")
    const args = ["--run", "run_x", "--apply"]
    const waiting = await runSweep(args)
    exists(path, waiting)
    lacks(waiting, "FINISH-MISSING")
    inWorld(() => releaseClaim(taken.claim))
    const out = await runSweep(args)
    gone(path, out)
    has(out, "FINISH-MISSING #1 wait-merge")
  })

  test("큐 대기가 끝난 뒤 늦게 머지되면 시작 표시가 있어도 정리하며 누락을 알린다", async () => {
    const path = mergedWorkerWithTerminal("late-merge", "succeeded", "completed")
    inWorld(() => markFinishStarted(fx.repo, 1, "queue"))
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    has(out, "FINISH-MISSING #1 late-merge")
  })

  test("마무리가 돈 표시가 있으면 FINISH-MISSING 을 내지 않는다", async () => {
    const path = mergedWorkerWithTerminal("queued-merge", "succeeded", "completed")
    mkdirSync(join(fx.repo, ".orch/state/finish-started"), { recursive: true })
    writeFileSync(join(fx.repo, ".orch/state/finish-started/1"), "2026-11-02T00:00:00Z\n")
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    lacks(out, "FINISH-MISSING")
  })

  test("끝났고 reclaimable 인 dispatch 는 워크트리를 남겨도 반납한다", async () => {
    const path = worktree("kept-open")
    fx.prs["kept-open"] = ["OPEN", git("-C", path, "rev-parse", "HEAD")]
    fx.workers = [
      {
        dispatchId: "ctx_r",
        workerState: "succeeded",
        dispatchStatus: "completed",
        terminalState: "reclaimable",
        agentTerminalHandle: "structworker_r",
        resource: { worktreeId: `x::${path}`, releaseState: "not_requested" },
      },
      {
        dispatchId: "ctx_k",
        workerState: "succeeded",
        dispatchStatus: "completed",
        terminalState: "retained",
        agentTerminalHandle: "term_k",
        resource: { worktreeId: `x::${path}`, releaseState: "retained" },
      },
    ]
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(calls(), "orca orchestration worker-release --dispatch ctx_r")
    lacks(calls(), "worker-release --dispatch ctx_k")
  })

  test("PR 이 MERGED 여도 working worker 의 worktree 는 남긴다", async () => {
    const path = mergedWorkerWithTerminal("sensor-busy", "working", "dispatched")
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "살아 있는 worker ctx_s")
    lacks(calls(), "terminal close")
  })

  test("경로를 모르는 살아 있는 worker 가 그 워크트리의 터미널을 쓰면 머지됐어도 닫지 않고 남긴다", async () => {
    const path = worktree("busy-terminal")
    squashMerge("busy-terminal", path)
    fx.allWorkers = [{ runId: "run_other", dispatchId: "ctx_busy", dispatchStatus: "running", agentTerminalHandle: "term_busy" }]
    fx.terminals = [{ handle: "term_busy", worktreePath: path }]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "ctx_busy")
    lacks(calls(), "terminal close")
  })

  test("살아 있는 worker 의 터미널은 셸이 끝난 탭이어도 닫지 않고 워크트리를 남긴다", async () => {
    const path = worktree("live-tab")
    squashMerge("live-tab", path)
    fx.allWorkers = [{ runId: "run_other", dispatchId: "ctx_busy", dispatchStatus: "running", agentTerminalHandle: "term_dead" }]
    fx.terminals = [deadTab(path)]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "ctx_busy")
    lacks(calls(), "terminal close")
  })

  for (const [name, change, reason] of [
    ["셸이 다시 열려 있으면", revive, "확인하는 사이 끝난 탭에서 셸이 다시 열렸다(터미널 term_dead)"],
    ["목록을 읽지 못하면", () => "fail", "터미널 목록 조회 실패"],
  ] as [string, ListChange, string][])
    test(`머지된 워크트리도 끝난 탭을 닫기 앞의 조회에서 ${name} 아무 터미널도 닫지 않고 남긴다`, async () => {
      const path = worktree("merged-tab")
      squashMerge("merged-tab", path)
      fx.workers = [{ dispatchId: "ctx_s", workerState: "succeeded", dispatchStatus: "completed", agentTerminalHandle: "term_s", resource: { worktreeId: `x::${path}` } }]
      // 다른 표기의 경로로 열린 탭은 살아 있으면 닫지 않는 터미널이다
      symlinkSync(fx.wts, join(fx.tmp, "tabs"))
      fx.terminals = [{ handle: "term_s", worktreePath: path }, deadTab(join(fx.tmp, "tabs", "merged-tab"))]
      const kept = await sweepEachList(path, change, ["--run", "run_x", "--apply"])
      const stopped = kept.filter((out) => out.includes(`남김 ${path}: ${reason}`))
      assert.ok(stopped.length, kept.join("\n"))
      for (const part of ["터미널 닫음 term_s", "dispatch release"]) lacks(stopped[0], part)
      for (const handle of ["term_s", "term_dead"]) has(calls(), `terminal close --terminal ${handle}`)
    })

  test("머지된 워크트리의 끝난 탭을 닫은 뒤 새 터미널이 열려 있으면 지우지 않는다", async () => {
    const path = worktree("late-open")
    squashMerge("late-open", path)
    fx.workers = [{ dispatchId: "ctx_s", workerState: "succeeded", dispatchStatus: "completed", agentTerminalHandle: "term_s", resource: { worktreeId: `x::${path}` } }]
    fx.terminals = [deadTab(path)]
    atTerminalList(
      () => calls().includes("terminal close"),
      (state) => void state.terminals.push({ handle: "term_new", worktreePath: path }),
    )
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 끝난 탭을 닫은 뒤에도 Orca 터미널이 있다(term_new)`)
    lacks(calls(), "terminal close --terminal term_new")
  })

  test("cherry 로 판정한 워크트리에 셸이 끝난 탭만 있으면 터미널로 막지 않고 주인 없는 것의 판정에 맡긴다", async () => {
    const path = freshGoneBranch("fresh-tab")
    fx.terminals = [deadTab(path)]
    const out = await runSweep(["--apply"])
    lacks(out, "살아 있는 터미널")
    has(out, "주인 없는 것의 판정(--orphans)에 맡긴다")
    lacks(calls(), "terminal close")
  })

  test("cherry 로 판정한 워크트리에 연결만 끊긴 터미널이나 셸이 끝난 에이전트 터미널이 있으면 남긴다", async () => {
    const path = freshGoneBranch("fresh-cut")
    for (const terminal of [{ handle: "term_cut", worktreePath: path, connected: false }, deadTab(path, "term_cut", { agentIdentity: "claude" }), deadTab(path, "term_cut", { connected: true })]) {
      fx.terminals = [terminal]
      const out = await runSweep(["--apply"])
      exists(path, out)
      has(out, "살아 있는 터미널이 있다")
    }
    lacks(calls(), "terminal close")
  })

  test("cherry 로 판정한 브랜치는 completed dispatch 의 터미널이 있으면 남긴다", async () => {
    const path = freshGoneBranch("fresh-done")
    fx.workers = [{ dispatchId: "ctx_s", workerState: "succeeded", dispatchStatus: "completed", agentTerminalHandle: "term_s", resource: { worktreeId: `x::${path}` } }]
    fx.terminals = [{ handle: "term_s", worktreePath: path }]
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "살아 있는 worker ctx_s")
    lacks(calls(), "terminal close")
  })
})

// 머지 큐가 원격 PR 에 base 를 합치고(update-branch), 저장소가 merge commit 으로 머지한 상태를 만든다.
// PR HEAD 는 원격의 머지 커밋이라 로컬 브랜치 끝 커밋보다 앞서 가고, 머지 뒤 로컬 커밋은 모두 base 에 들어간다.
function updateBranchThenMergeCommit(name: string, path: string): void {
  const tip = git("-C", path, "rev-parse", "HEAD")
  writeFileSync(join(fx.repo, "other.txt"), "x")
  git("-C", fx.repo, "add", "-A")
  git("-C", fx.repo, "commit", "-q", "-m", "base moved")
  git("-C", fx.repo, "push", "-q", "origin", "main")
  const other = join(fx.tmp, "queue-clone")
  git("clone", "-q", "-b", name, join(fx.tmp, "repo-origin.git"), other)
  git("-C", other, "merge", "-q", "--no-ff", "-m", "update branch", "origin/main")
  git("-C", other, "push", "-q", "origin", name)
  const head = git("-C", other, "rev-parse", "HEAD")
  git("-C", fx.repo, "fetch", "-q", "origin")
  git("-C", fx.repo, "merge", "-q", "--no-ff", "-m", "merge pr", `origin/${name}`)
  git("-C", fx.repo, "push", "-q", "origin", "main")
  git("-C", fx.repo, "push", "-q", "origin", "--delete", name)
  fx.prs[name] = ["MERGED", head]
  fx.prCommits["1"] = [tip, head]
  assert.equal(git("-C", fx.repo, "rev-list", "--count", `origin/main..${name}`), "0")
}

describe("PR 커밋 목록으로 브랜치 인정", () => {
  const finished = (path: string) => {
    fx.workers = [{ dispatchId: "ctx_s", workerState: "succeeded", dispatchStatus: "completed", agentTerminalHandle: "term_s", resource: { worktreeId: `x::${path}` } }]
    fx.terminals = [{ handle: "term_s", worktreePath: path }]
  }

  test("update-branch 뒤 merge commit 으로 머지된 브랜치를 PR 커밋 목록으로 알아본다", async () => {
    const path = worktree("feat-um")
    updateBranchThenMergeCommit("feat-um", path)
    finished(path)
    const out = await runSweep(["--run", "run_x", "--apply"])
    has(out, "PR MERGED")
    gone(path, out)
    has(calls(), "terminal close --terminal term_s")
    assert.ok(!branches().has("feat-um"))
  })

  test("옛 같은 이름 PR 이 있는 막 만든 브랜치는 알아보지 않는다", async () => {
    const path = freshGoneBranch("feat-fresh")
    const oldHead = "0".repeat(40)
    fx.prs["feat-fresh"] = ["MERGED", oldHead]
    fx.prCommits["1"] = [oldHead]
    finished(path)
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "살아 있는 worker ctx_s")
    has(calls(), "pulls.viewJson 1 commits")
    lacks(calls(), "terminal close")
  })

  test("PR 커밋 목록을 읽지 못하면 막 만든 브랜치를 남긴다", async () => {
    const path = freshGoneBranch("feat-fresh2")
    fx.prs["feat-fresh2"] = ["MERGED", "0".repeat(40)]
    finished(path)
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    lacks(calls(), "terminal close")
  })

  test("다른 서비스의 몫 때문에 커밋 목록 조회를 쉬면 머지된 브랜치도 지우거나 터미널을 닫지 않고, 풀린 뒤에 정리한다", async (t) => {
    t.after(() => setMemoryReserve(null))
    const path = worktree("feat-held")
    updateBranchThenMergeCommit("feat-held", path)
    finished(path)
    fx.env[GH_CALLER_ENV] = "loop sweepRuns"
    setMemoryReserve({ until: Date.now() + 40 * 60_000, only: (_method, command) => command.includes("--json commits") })
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    assert.ok(branches().has("feat-held"), out)
    lacks(calls(), "terminal close")
    has(out, "건너뜀")
    setMemoryReserve(null)
    gone(path, await runSweep(["--run", "run_x", "--apply"]))
  })

  test("다른 서비스의 몫 때문에 조회를 모두 쉬면 워크트리, 로컬과 원격 브랜치를 하나도 지우지 않는다", async (t) => {
    t.after(() => setMemoryReserve(null))
    const path = worktree("feat-all-held")
    squashMerge("feat-all-held", path)
    fx.env[GH_CALLER_ENV] = "loop sweepRuns"
    const [local, remote] = [[...branches()], [...remoteBranches()]]
    setMemoryReserve({ until: Date.now() + 40 * 60_000 })
    await callIn(SCRIPT, ["--repo", fx.repo, "--trash", join(fx.tmp, "trash"), "--wait", "0.01", "--poll-interval", "0.01", "--apply"])
    exists(path, "")
    assert.deepEqual([...branches()], local)
    assert.deepEqual([...remoteBranches()], remote)
    lacks(calls(), "terminal close")
  })

  test("끝 커밋이 PR HEAD 와 같으면 커밋 목록을 읽지 않고 알아본다", async () => {
    const path = mergedWorkerWithTerminal("feat-same", "succeeded", "completed")
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    has(calls(), "terminal close --terminal term_s")
    lacks(calls(), "--json commits")
  })
})

// 머지된 워크트리에 다른 Run 의 worker 터미널이 붙어 있다. 이 Run 은 그 worker 를 모른다.
function foreignTerminalAt(name: string): string {
  const path = worktree(name)
  squashMerge(name, path, false)
  fx.terminals = [{ handle: "term_codex", worktreePath: path }]
  fx.allWorkers = [{ runId: "run_other", dispatchId: "ctx_o", agentTerminalHandle: "term_codex" }]
  return path
}

// 코디네이터 터미널에서 부른다. 범위 없는 worker-list 는 bound 만 주고, Run 은 run-list 로 하나씩 읽는다.
function boundToCoordinator(ownPath: string, other: Row[] = []): void {
  fx.env.ORCA_TERMINAL_HANDLE = "term_coordinator"
  fx.pageSize = 1
  const own = { dispatchId: "ctx_a", workerState: "succeeded", agentTerminalHandle: "term_mine", resource: { worktreeId: `x::${ownPath}`, terminalHandle: "term_mine" } }
  fx.workers = [own]
  fx.runs = { run_x: [own, { dispatchId: "ctx_old", workerState: "succeeded" }], run_other: other, run_idle: [] }
}

describe("다른 Run 의 터미널", () => {
  test("다른 Run 의 터미널은 닫지 않는다", async () => {
    const path = foreignTerminalAt("feat-o1")
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    exists(path, out)
    has(out, "이 Run 의 워크트리가 아니다")
    lacks(calls(), "terminal close")
    assert.ok(branches().has("feat-o1"))
  })

  test("다른 곳의 다른 Run worker 는 이 경로를 막지 않는다", async () => {
    const path = foreignTerminalAt("feat-o2")
    fx.workers = [{ dispatchId: "own", dispatchStatus: "completed", workerState: "succeeded", agentTerminalHandle: "term_mine", resource: { worktreeId: `repo::${path}` } }]
    fx.allWorkers.push({ runId: "run_x", dispatchId: "ctx_a", agentTerminalHandle: "term_mine" })
    fx.terminals = [
      { handle: "term_mine", worktreePath: path },
      { handle: "term_codex", worktreePath: join(fx.tmp, "elsewhere") },
    ]
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    has(calls(), "orca terminal close --terminal term_mine")
    lacks(calls(), "--terminal term_codex")
  })

  test("bound 범위면 Run 목록을 함께 쓰되 삭제 전에는 소유를 새로 확인한다", async () => {
    const path = worktree("feat-b1")
    squashMerge("feat-b1", path, false)
    fx.terminals = [
      { handle: "term_mine", worktreePath: path },
      { handle: "term_codex", worktreePath: join(fx.tmp, "elsewhere") },
    ]
    boundToCoordinator(path, [{ dispatchId: "ctx_o", agentTerminalHandle: "term_codex" }])
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    lacks(out, "터미널 소유 상태 조회 실패")
    has(calls(), "orca terminal close --terminal term_mine")
    // Run 갱신 시각이 없는 응답이라 삭제 전에도 모든 페이지와 Run 을 새로 확인한다.
    assert.equal(sweepCalls("run-list").length, Object.keys(fx.runs!).length * 2, calls())
    assert.equal(sweepCalls("--run run_other").length, 2, calls())
  })

  test("bound 범위에서도 다른 Run 의 터미널은 남긴다", async () => {
    const path = worktree("feat-b2")
    squashMerge("feat-b2", path)
    fx.terminals = [{ handle: "term_codex", worktreePath: path }]
    boundToCoordinator(path, [{ dispatchId: "ctx_o", agentTerminalHandle: "term_codex" }])
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "다른 Run 의 worker 터미널 term_codex")
    lacks(calls(), "terminal close")
  })

  test("bound 범위에서 다른 Run 의 사용자 보유 터미널은 남긴다", async () => {
    const path = worktree("feat-b3")
    squashMerge("feat-b3", path)
    fx.terminals = [{ handle: "term_user", worktreePath: path }]
    boundToCoordinator(path, [{ dispatchId: "ctx_o", agentTerminalHandle: "term_user", terminalState: "retained", resource: { terminalHandle: "term_user", ownershipState: "user_owned" } }])
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "남김: 사용자 보유 터미널")
    lacks(calls(), "terminal close")
  })

  test("bound 범위에서 Run 하나를 읽지 못하면 경로를 남긴다", async () => {
    const path = worktree("feat-b4")
    squashMerge("feat-b4", path)
    fx.terminals = [{ handle: "term_mine", worktreePath: path }]
    boundToCoordinator(path)
    ;(fx.runs as Record<string, Row[] | null>).run_other = null
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "터미널 소유 상태 조회 실패")
    lacks(calls(), "terminal close")
  })

  test("Run 목록을 읽지 못하면 모르는 터미널을 남긴다", async () => {
    const path = foreignTerminalAt("feat-o3")
    fx.workers = [{ dispatchId: "own", dispatchStatus: "completed", workerState: "succeeded", resource: { worktreeId: `repo::${path}` } }]
    fx.scope = "bound"
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "터미널 소유 상태 조회 실패")
    lacks(calls(), "terminal close")
  })

  test("--run 이 없으면 예전처럼 경로로 터미널을 찾는다", async () => {
    const path = launched(foreignTerminalAt("feat-o5"))
    const out = await runSweep(["--apply"])
    gone(path, out)
    has(calls(), "orca terminal close --terminal term_codex")
    has(calls(), "worker-list --limit 100")
  })

  test("머지 없이 닫은 내 PR 의 커밋이 base 에 있어도 worker 의 것이 아닌 터미널이 열려 있으면 남긴다", async () => {
    const path = worktree("closed-visited")
    const head = git("-C", path, "rev-parse", "HEAD")
    git("-C", fx.repo, "push", "-q", "origin", `${head}:refs/heads/main`)
    git("-C", fx.repo, "push", "-q", "origin", "--delete", "closed-visited")
    fx.prs["closed-visited"] = ["CLOSED", head]
    fx.prAuthors["closed-visited"] = "me"
    fx.ghUser = "me"
    fx.workers = [{ dispatchId: "ctx_c", workerState: "succeeded", dispatchStatus: "completed", agentTerminalHandle: "term_c", resource: { worktreeId: `x::${path}` } }]
    fx.terminals = ["term_c", "term_user"].map((handle) => ({ handle, worktreePath: path }))
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, `건너뜀 ${path}: 살아 있는 터미널이 있다`)
    lacks(calls(), "terminal close")
  })

  test("머지 없이 닫힌 내 PR 의 워크트리에 worker 터미널과 셸이 끝난 탭만 있으면 worker 터미널을 닫고 주인 없는 것의 판정에 맡긴다", async () => {
    const path = worktree("closed-tab")
    const head = git("-C", path, "rev-parse", "HEAD")
    git("-C", fx.repo, "push", "-q", "origin", `${head}:refs/heads/main`)
    git("-C", fx.repo, "push", "-q", "origin", "--delete", "closed-tab")
    fx.prs["closed-tab"] = ["CLOSED", head]
    fx.prAuthors["closed-tab"] = "me"
    fx.ghUser = "me"
    fx.workers = [{ dispatchId: "ctx_c", workerState: "succeeded", dispatchStatus: "completed", agentTerminalHandle: "term_c", resource: { worktreeId: `x::${path}` } }]
    fx.terminals = [{ handle: "term_c", worktreePath: path }, deadTab(path)]
    const out = await runSweep(["--run", "run_x", "--apply"])
    lacks(out, "살아 있는 터미널")
    has(out, "주인 없는 것의 판정(--orphans)에 맡긴다")
    has(calls(), "terminal close --terminal term_c")
    lacks(calls(), "terminal close --terminal term_dead")
  })

  test("머지 없이 닫힌 내 PR 의 워크트리를 지울 때 worker 의 터미널이 끝난 탭이면 닫기를 한 번만 요청한다", async () => {
    const path = worktree("closed-once")
    const head = git("-C", path, "rev-parse", "HEAD")
    git("-C", fx.repo, "push", "-q", "origin", `${head}:refs/heads/main`)
    git("-C", fx.repo, "push", "-q", "origin", "--delete", "closed-once")
    fx.prs["closed-once"] = ["CLOSED", head]
    fx.prAuthors["closed-once"] = "me"
    fx.ghUser = "me"
    const worker = (id: string) => ({ dispatchId: `ctx_${id}`, workerState: "succeeded", dispatchStatus: "completed", agentTerminalHandle: `term_${id}`, resource: { worktreeId: `x::${path}` } })
    fx.workers = [worker("dead"), worker("open")]
    fx.terminals = [deadTab(path), { handle: "term_open", worktreePath: path }]
    const out = await runSweep(["--run", "run_x", "--remove-kept", path, "--apply"])
    gone(path, out)
    const closes = sweepCalls("terminal close").map((call) => /--terminal (\S+)/.exec(call)?.[1])
    assert.deepEqual(closes, ["term_dead", "term_open"])
  })

  test("PR 이 MERGED 가 아니면 터미널을 닫지 않는다", async () => {
    const path = freshGoneBranch("fresh")
    fx.terminals = [{ handle: "term_f", worktreePath: path }]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "살아 있는 터미널")
    lacks(calls(), "terminal close")
  })

  test("터미널 목록을 읽지 못하면 아무것도 건드리지 않고 2 로 끝난다", async () => {
    const path = worktree("feat-x")
    squashMerge("feat-x", path)
    fx.orcaFail = true
    await runSweep(["--apply"], { code: 2 })
    assert.ok(existsSync(path))
  })
})

describe("PR 찾기", () => {
  test("PR HEAD 가 worktree HEAD 보다 앞서면 받아 와 merged-head 로 넘긴다", async () => {
    const path = launched(worktree("feat-j"))
    const other = join(fx.tmp, "other")
    git("clone", "-q", "-b", "feat-j", join(fx.tmp, "repo-origin.git"), other)
    writeFileSync(join(other, "update.txt"), "x")
    git("-C", other, "add", "-A")
    git("-C", other, "commit", "-q", "-m", "Merge branch main into feat-j")
    const ahead = git("-C", other, "rev-parse", "HEAD")
    git("-C", other, "push", "-q", "origin", `${ahead}:refs/pull/1/head`)
    git("-C", other, "push", "-q", "origin", ":feat-j")
    fx.prs["feat-j"] = ["MERGED", ahead]
    assert.notEqual(git("-C", path, "rev-parse", "HEAD"), ahead)
    const out = await runSweep(["--apply"])
    gone(path, out)
    assert.ok(!branches().has("feat-j"))
  })

  test("upstream 이름으로 PR 을 찾고 원격 브랜치를 지운다", async () => {
    const path = launched(renamedWorktree("dev/proj-topic", "proj/topic"))
    fx.prs["proj/topic"] = ["MERGED", git("-C", path, "rev-parse", "HEAD")]
    const out = await runSweep(["--apply"])
    gone(path, out)
    assert.ok(!branches().has("dev/proj-topic"))
    assert.ok(!remoteBranches().has("proj/topic"))
    // 이름별 조회는 GraphQL 한 번에 묶는다(lib/pr/pr-lookup.ts). 묶음이 답했으면 이름마다 --head 로 다시 묻지 않는다
    has(calls(), "pulls.byHeads")
    has(calls(), '["proj/topic"')
    lacks(calls(), 'pulls.list {"state":"all","head":')
    has(calls(), 'pulls.list {"state":"open","head":"dev/proj-topic"')
  })

  test("묶음 조회가 실패하면 이름마다 --head 로 읽고 upstream 이름에서 멈춘다", async () => {
    const path = launched(renamedWorktree("dev/proj-topic", "proj/topic"))
    fx.prs["proj/topic"] = ["MERGED", git("-C", path, "rev-parse", "HEAD")]
    fx.ghFailOn = ["graphql"]
    const out = await runSweep(["--apply"])
    gone(path, out)
    has(calls(), 'pulls.list {"state":"all","head":"proj/topic"')
    lacks(calls(), 'pulls.list {"state":"all","head":"dev/proj-topic"')
  })

  test("upstream 이 없으면 이름 변형으로 PR 을 찾는다", async () => {
    const path = launched(renamedWorktree("dev/proj-topic", "proj/topic", false))
    git("-C", fx.repo, "push", "-q", "origin", "--delete", "proj/topic")
    fx.prs["proj/topic"] = ["MERGED", git("-C", path, "rev-parse", "HEAD")]
    const out = await runSweep(["--apply"])
    gone(path, out)
  })

  test("브랜치를 담지 않은 이름 변형 PR 은 무시한다", async () => {
    const path = worktree("dev/topic")
    fx.prs.topic = ["MERGED", git("-C", fx.repo, "rev-parse", "origin/main")]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "남김")
  })

  test("새 커밋이 더해진 원격 브랜치는 남긴다", async () => {
    const path = renamedWorktree("dev/proj-b", "proj/b")
    const head = git("-C", path, "rev-parse", "HEAD")
    git("-C", fx.repo, "worktree", "remove", path)
    const other = join(fx.tmp, "other")
    git("clone", "-q", "-b", "proj/b", join(fx.tmp, "repo-origin.git"), other)
    writeFileSync(join(other, "more.txt"), "x")
    git("-C", other, "add", "-A")
    git("-C", other, "commit", "-q", "-m", "more")
    git("-C", other, "push", "-q", "origin", "proj/b")
    fx.prs["proj/b"] = ["MERGED", head]
    const out = await runSweep(["--apply"])
    assert.ok(!branches().has("dev/proj-b"), out)
    assert.ok(remoteBranches().has("proj/b"))
    has(out, "끝점이 머지된 커밋과 다르다")
  })

  test("fork 에서 온 PR 은 맞지 않는다", async () => {
    const path = worktree("feat-k")
    fx.prs["feat-k"] = ["MERGED", git("-C", path, "rev-parse", "HEAD"), true]
    const out = await runSweep(["--apply"])
    exists(path, out)
  })

  test("빈 PR 조회는 PR 없음이고 worktree 를 남긴다", async () => {
    const path = worktree("feat-l")
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "PR 없음")
    assert.ok(remoteBranches().has("feat-l"))
  })

  test("null 글자 조회는 머지가 아니다", async () => {
    const path = worktree("feat-m")
    for (const name of ["feat-m", "feat/m"]) fx.ghRaw[name] = "null"
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "조회 실패")
    assert.ok(branches().has("feat-m"))
  })

  test("gh 가 실패하면 worktree 와 브랜치를 남긴다", async () => {
    const path = worktree("feat-n")
    fx.ghFail = true
    await runSweep(["--apply"])
    assert.ok(existsSync(path))
    assert.ok(branches().has("feat-n"))
  })
})

describe("링크를 거친 경로로 터미널이 열린 워크트리", () => {
  for (const [what, make, reason] of [
    ["끝난 검증 워크트리", (name: string) => finishedVerify(join(fx.wts, name)), "Orca 터미널이 있다"],
    ["머지로 판정된 브랜치의 워크트리", freshGoneBranch, "살아 있는 터미널이 있다"],
  ] as const) {
    test(`${what}를 터미널이 있다며 남긴다`, async () => {
      const path = make("aliased")
      symlinkSync(fx.wts, join(fx.tmp, "alias"))
      fx.terminals = [{ handle: "term_user", worktreePath: join(fx.tmp, "alias", "aliased") }]
      const out = await runSweep(["--apply"])
      exists(path, out)
      has(out, reason)
      has(out, "다음: 쓰지 않는 터미널이면 닫는다. 닫으면 다음 실행에서 다시 보고 치운다")
      lacks(calls(), "terminal close")
    })
  }
})

describe("브랜치 없는 워크트리를 지우기 전의 확인", () => {
  const GIT_FAILED = { code: 128, stdout: "", stderr: "fatal: 실패\n", timedOut: false }

  // 조건에 맞는 git 명령만 실패하게 한다
  function failGit(hit: (args: string[]) => boolean): void {
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (hit(args) ? GIT_FAILED : run(args, call))
  }

  // 끝난 PR 전 검증 worker 가 verify/<이름> 브랜치로 만들어 원격에 있는 커밋을 detached 로 꺼낸 워크트리
  function verifyFromBranch(name: string): { path: string; origin: string } {
    const origin = `verify/${name}`
    const path = join(fx.wts, name)
    git("-C", fx.repo, "worktree", "add", "-q", "--no-track", "-b", origin, path, "origin/main")
    git("-C", path, "checkout", "-q", "--detach", "origin/main")
    const spec = join(fx.repo, ".orch", "specs", `spec-verify-${name}.md`)
    mkdirSync(join(fx.repo, ".orch", "specs"), { recursive: true })
    writeFileSync(spec, `# 인수 검증\n\nworker 역할: 검증\n브랜치: \`${origin}\`\n`)
    recordLaunch(fx.repo, { dispatch: `ctx_${name}`, terminal: null, worktree: path, run: null, spec })
    return { path, origin }
  }

  test("git 이 검증 워크트리를 지우지 못하면 지웠다고 알리지 않고 그것을 만든 브랜치도 남긴다", async () => {
    const { path, origin } = verifyFromBranch("stuck")
    failGit((args) => args.includes("remove") && args.includes(path))
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `건너뜀 검증 워크트리 ${path} (spec-verify-stuck.md): 삭제 실패: fatal: 실패`)
    lacks(out, "검증 워크트리 삭제")
    assert.ok(branches().has(origin), out)
  })

  test("그 경로를 쓰는 dispatch 가 있는지 조회하지 못하면 끝난 검증의 워크트리도 남긴다", async () => {
    const { path } = verifyFromBranch("unread-dispatch")
    fx.answers.set(join(fx.bin, "orca"), (args) => (args[1] === "worker-list" ? { code: 1, stdout: "", stderr: "orca: 응답 없음\n", timedOut: false } : null))
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 ${path}: dispatch 상태와 터미널 소유 상태 조회 실패`)
  })

  test("dispatch 를 조회하는 사이 worker 가 그 자리에서 띄우기를 기다리기 시작했으면 끝난 검증의 워크트리도 남긴다", async () => {
    const { path } = verifyFromBranch("requeued")
    const waits = join(fx.repo, ".orch", "queue", "launch-wait.json")
    mkdirSync(join(fx.repo, ".orch", "queue"), { recursive: true })
    fx.answers.set(join(fx.bin, "orca"), (args) => {
      if (args[1] === "worker-list") writeFileSync(waits, JSON.stringify([{ id: "wait-1", command: "resume", spec: null, args: [], cwd: fx.repo, worktree: path, registeredAt: Date.now() }]))
      return null
    })
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 ${path}: worker 띄우기 대기 중 (wait-1)`)
  })

  test("검증 워크트리를 만든 브랜치가 다른 열린 PR 의 base 면 워크트리만 지우고 브랜치는 남긴다", async () => {
    const { path, origin } = verifyFromBranch("stacked")
    fx.openBases = [origin]
    const out = await runSweep(["--apply"])
    gone(path, out)
    has(out, `검증 브랜치 남김 ${origin}: 다른 열린 PR 의 base`)
    assert.ok(branches().has(origin), out)
  })

  test("검증 브랜치의 커밋이 이번에 받지 못한 원격 브랜치에만 있으면 브랜치를 남긴다", async () => {
    const { path, origin } = verifyFromBranch("unseen")
    const tree = git("-C", fx.repo, "rev-parse", "origin/main^{tree}")
    const own = git("-C", fx.repo, "commit-tree", tree, "-p", "origin/main", "-m", "옛 원격 브랜치의 커밋")
    git("-C", fx.repo, "update-ref", `refs/heads/${origin}`, own)
    git("-C", fx.repo, "update-ref", "refs/remotes/origin/old", own)
    // 전체 fetch 는 실패하고 기준만 받는다. origin/old 는 원격에서 이미 지워졌을 수 있다
    failGit((args) => args.includes("--prune") && args.includes("fetch"))
    const out = await runSweep(["--apply"])
    gone(path, out)
    has(out, `검증 브랜치 남김 ${origin}: 원격 브랜치를 모두 받지 못해`)
    assert.equal(git("-C", fx.repo, "rev-parse", `refs/heads/${origin}`), own)
  })

  // push 하지 않은 커밋이 있는 끝난 리뷰의 워크트리
  function reviewWithOwnCommit(n: number, headRefOid: string): string {
    const path = join(fx.wts, `review-pr-${n}`)
    git("-C", fx.repo, "worktree", "add", "-q", "-b", `review/pr-${n}`, path, "origin/main")
    git("-C", path, "checkout", "-q", "--detach", "origin/main")
    git("-C", path, "commit", "-q", "--allow-empty", "-m", "리뷰하며 만든 커밋")
    fx.prViews[String(n)] = { state: "MERGED", headRefOid }
    return path
  }

  test("원격을 모두 받지 못한 회차에는 리뷰 워크트리를 직접 지우라고 안내하지 않는다", async () => {
    const path = reviewWithOwnCommit(61, git("-C", fx.repo, "rev-parse", "origin/main"))
    failGit((args) => args.includes("--prune") && args.includes("fetch"))
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `건너뜀 리뷰 워크트리 ${path} (#61): 원격 브랜치를 모두 받지 못해`)
    lacks(out, "직접 지운다")
  })

  test("강제 push 로 사라진 PR head 를 받지 못하면 리뷰하며 만든 커밋이 거기 있다고 보지 않고 남긴다", async () => {
    const path = reviewWithOwnCommit(62, "f".repeat(40))
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `건너뜀 리뷰 워크트리 ${path} (#62): HEAD 가 원격 브랜치나 PR head 에 있는지 확인하지 못했다`)
  })
})

describe("하위 에이전트가 만든 검증 워크트리를 일찍 지우는 판정", () => {
  // 만든 지 ageMs 가 지난 기록이 있는 검증 워크트리. 메모리 git 은 시각이 든 reflog 와 서브모듈 옵션을 모르므로 그 두 꼴만 여기서 답한다
  function recordedVerify(name: string, ageMs: number): string {
    const path = verifyPath(fx.repo, name)
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", path, "origin/main")
    const sha = git("-C", path, "rev-parse", "HEAD")
    const made = Date.now() - ageMs
    writeVerifyRecord(fx.repo, { name, path, sha, at: new Date(made).toISOString(), session: "sess-1" })
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) =>
      args.includes("--format=%H %gd") && args.includes(path)
        ? { code: 0, stdout: `${sha} HEAD@{${Math.floor(made / 1000)}}\n`, stderr: "", timedOut: false }
        : run(
            args.filter((arg) => arg !== "--ignore-submodules=none"),
            call,
          )
    return path
  }

  test("기준 브랜치를 받지 못하면 HEAD 가 머지됐는지 몰라 6시간이 지날 때까지 남긴다", async () => {
    const path = recordedVerify("unread-base", 2 * VERIFY_MERGED_MS)
    const run = fx.git.run
    fx.git.run = (args, call) => (args.includes("fetch") ? { code: 128, stdout: "", stderr: "fatal: unable to access\n", timedOut: false } : run(args, call))
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "6시간이 지나지 않았다")
    fx.git.run = run
    gone(path, await runSweep(["--apply"]))
  })

  test("같은 커밋의 결과가 두 브랜치에 있고 한쪽만 재검증 중이어도 그 결과로 일찍 지우지 않는다", async () => {
    const path = recordedVerify("two-branches", VERIFY_MERGED_MS / 2)
    const commit = git("-C", path, "rev-parse", "HEAD")
    const common = () => ({ id: randomUUID(), at: new Date(Date.now() - 1000).toISOString(), pr: null })
    const request = { type: "request", source: "command", key: "k", reason: "이유" } as const
    const assign = { type: "assign", assignee: { kind: "agent", run: "run_x" } } as const
    const result = { type: "result", commit, verdict: "pass", required: "all", blocking: "none", evidence: "근거" } as const
    const record = (branch: string, round: string, ...events: (typeof request | typeof assign | typeof result)[]) =>
      inWorld(() => withVerificationLock(fx.repo, branch, (saved) => saved.append(...events.map((event) => ({ ...common(), round, ...event })))))
    record("feat/done", "round-1", request, assign, result)
    record("feat/again", "round-2", request, assign, result)
    record("feat/again", "round-3", request)
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "그 브랜치에 끝나지 않은 검증이 있다")
  })

  test("겹친 것을 적지 못한 회차에는 먼저 사라진 상대의 기록을 남겨 다음 회차가 겹친 것을 알게 한다", async () => {
    const path = recordedVerify("left", VERIFY_MERGED_MS / 2)
    git("-C", fx.repo, "worktree", "remove", "--force", recordedVerify("vanished", VERIFY_MERGED_MS / 2))
    // 원자적 쓰기의 임시 파일 자리를 폴더로 막아 기록을 쓰지 못하게 한다
    const block = stateFile(fx.repo, "verify-worktrees", "left.json").write((file) => `${file}.${process.pid}.tmp`)
    mkdirSync(block)
    const out = await runSweep(["--apply"])
    exists(path, out)
    assert.ok(readVerifyRecord(fx.repo, "vanished"), out)
    rmdirSync(block)
    await runSweep(["--apply"])
    assert.deepEqual(readVerifyRecord(fx.repo, "left")?.shared, [git("-C", path, "rev-parse", "HEAD")])
    assert.equal(readVerifyRecord(fx.repo, "vanished"), null)
  })
})

describe("브랜치를 꺼낸 임시 워크트리", () => {
  // 머지로 판정되는 브랜치를 temp-add 로 만든 워크트리에서 꺼낸 상태
  const tempOnBranch = (name: string, until?: Parameters<typeof recordTemp>[1]) => recordTemp(freshGoneBranch(name), until)

  test("생성 기록이 깨져 끝났는지 모르면 머지로 판정돼도 남긴다", async () => {
    const path = tempOnBranch("feat-broken-temp")
    breakTempRecord()
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 읽지 못하는 생성 기록이 있다`)
    assert.ok(branches().has("feat-broken-temp"), out)
  })

  test("생성 기록의 dispatch 를 한 번 조회하지 못하면 바로 뒤의 조회가 되더라도 남긴다", async () => {
    const path = tempOnBranch("feat-temp-dispatch", { dispatch: "ctx_t" })
    fx.allWorkers = [{ runId: "run_other", dispatchId: "ctx_t", dispatchStatus: "dispatched", workerState: "working", resource: { worktreeId: "x::/elsewhere" } }]
    let failed = false
    fx.answers.set(join(fx.bin, "orca"), (args) => {
      if (failed || args[1] !== "worker-list") return null
      failed = true
      return { code: 1, stdout: "", stderr: "orca: 응답 없음\n", timedOut: false }
    })
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 모든 Run 의 dispatch 조회 실패`)
  })
})

describe("짧은 출력", () => {
  test("지운 것은 REMOVED, 끝 줄은 SWEEP <지운 수> <남긴 수> 다", async () => {
    const path = worktree("feat-a")
    squashMerge("feat-a", path)
    fx.terminals = [{ handle: "term_a", worktreePath: path }]
    fx.workers = [{ dispatchId: "ctx_a", workerState: "succeeded", resource: { worktreeId: `x::${path}`, releaseState: "retained" } }]
    fx.env.ORCH_OUTPUT = "short"
    const out = (await runSweep(["--run", "run_x", "--apply"])).trim().split("\n")
    assert.ok(out.includes(`REMOVED ${path}`), out.join("\n"))
    assert.ok(out.includes("REMOVED terminal:term_a"), out.join("\n"))
    assert.ok(
      out.every((l) => /^[A-Z]/.test(l)),
      out.join("\n"),
    )
    const removed = out.filter((l) => l.startsWith("REMOVED ")).length
    const kept = out.filter((l) => l.startsWith("KEPT ")).length
    assert.equal(out.at(-1), `SWEEP ${removed} ${kept}`)
  })

  test("dry-run 은 WOULD-REMOVE 와 SWEEP-DRY 이고 아무것도 바꾸지 않는다", async () => {
    const path = worktree("feat-a")
    squashMerge("feat-a", path)
    fx.env.ORCH_OUTPUT = "short"
    const out = (await runSweep()).trim().split("\n")
    assert.ok(out.includes(`WOULD-REMOVE ${path}`), out.join("\n"))
    assert.match(out.at(-1) ?? "", /^SWEEP-DRY [1-9]\d* \d+\. 다음: .*--apply/)
    exists(path, out.join("\n"))
  })

  test("sweepLine 은 공백이 든 워크트리 경로를 자르거나 앞 워크트리의 것으로 내지 않는다", async () => {
    const ctx: SweepContext = { path: "/w/first" }
    const path = "/w/My Work/second"
    for (const [line, want] of [
      [`정리 ${path} (feat-b, PR #1 MERGED)`, null],
      ["  건너뜀: 커밋 안 된 변경. 다음 실행에서 다시 시도한다", `KEPT ${path} 커밋 안 된 변경`],
      ["  worktree 와 로컬 브랜치를 지울 것 feat-b", `WOULD-REMOVE ${path}`],
      [`  removed ${path}`, `REMOVED ${path}`],
      [`  남김: 사용자 보유 터미널 (${path}). 근거: 화면이 작업 중이다`, `KEPT ${path} 사용자 보유 터미널 근거: 화면이 작업 중이다`],
      [`남김 ${path}: 끊긴 worker ctx_1`, `KEPT ${path} 끊긴 worker ctx_1`],
      [`건너뜀 ${path}: 커밋 안 된 변경`, `KEPT ${path} 커밋 안 된 변경`],
      [`건너뜀 리뷰 워크트리 ${path} (#3): gh 조회 실패`, `KEPT ${path} gh 조회 실패`],
      [`남김 검증 워크트리 ${path} (기록 a): 6시간이 지나지 않았다`, `KEPT ${path} 6시간이 지나지 않았다`],
      [`리뷰 워크트리 삭제 ${path} (#3)`, `REMOVED ${path}`],
      [`검증 워크트리를 지울 것 ${path} (기록 a)`, `WOULD-REMOVE ${path}`],
      [`남은 폴더 옮김 ${path} -> /t/second`, `REMOVED ${path}`],
      [`남은 폴더를 휴지통으로 옮길 것 ${path}`, `WOULD-REMOVE ${path}`],
      [`없음: ${path}`, `KEPT ${path} 없음`],
      [`남김: 남김 표시 (/mnt/a 에서 비교 중) (${path})`, `KEPT ${path} 남김 표시 (/mnt/a 에서 비교 중)`],
      ["검증 워크트리 삭제 /w/v (spec-a(1).md)", "REMOVED /w/v"],
      ["removed /w/app (copy)", "REMOVED /w/app (copy)"],
      ["정리 /w/app (copy)/b (feat-b, PR #1 MERGED)", null],
      ["  worktree 와 로컬 브랜치를 지울 것 feat-b", "WOULD-REMOVE /w/app (copy)/b"],
      [`  지시서를 남긴다 ${path}/spec-a.md: 살아 있는 dispatch 가 쓴다`, `KEPT ${path}/spec-a.md 살아 있는 dispatch 가 쓴다`],
      [`  지시서 옮김 ${path}/spec-a.md -> /t/spec-a.md`, `REMOVED ${path}/spec-a.md`],
      [`  지시서를 휴지통으로 옮길 것 ${path}/spec-a.md`, `WOULD-REMOVE ${path}/spec-a.md`],
      [`  지시서 첨부를 남긴다 ${path}/spec-a: 휴지통으로 옮기지 못했다`, `KEPT ${path}/spec-a 휴지통으로 옮기지 못했다`],
      [`  지시서 첨부 옮김 ${path}/spec-a -> /t/spec-a`, `REMOVED ${path}/spec-a`],
      [`  지시서 첨부를 휴지통으로 옮길 것 ${path}/spec-a`, `WOULD-REMOVE ${path}/spec-a`],
    ] as const)
      assert.equal(sweepLine(line, ctx), want, line)
  })

  test("sweepLine 은 실패 줄을 지움 줄보다 먼저 보고, 지시서 남김과 건너뜀을 KEPT 로 바꾼다", async () => {
    const ctx: SweepContext = { path: null }
    assert.equal(sweepLine("원격 브랜치 삭제 실패 b: e", ctx), "FAILED b e")
    assert.equal(sweepLine("  터미널 닫기 실패 term_x", ctx), "FAILED terminal:term_x")
    assert.equal(sweepLine("  지시서를 남긴다 s.md: 살아 있는 dispatch 가 쓴다", ctx), "KEPT s.md 살아 있는 dispatch 가 쓴다")
    assert.equal(sweepLine("정리 /w/a (feat-a, PR #1 MERGED)", ctx), null)
    assert.equal(sweepLine("  건너뜀: 커밋 안 된 변경. 다음 실행에서 다시 시도한다", ctx), "KEPT /w/a 커밋 안 된 변경")
    assert.equal(sweepLine("  Docker 컨테이너 남김 web: 삭제 실패 (busy)", ctx), "KEPT docker:web 삭제 실패 (busy)")
    assert.equal(sweepLine("남김 /w/b: PR 없음, upstream 이 남아 있다. 치우지 않는 이유: 조회 실패", ctx), "KEPT /w/b PR 없음, upstream 이 남아 있다. 치우지 않는 이유: 조회 실패")
    assert.equal(sweepLine("  남김: 사용자 보유 터미널 (/w/c). 근거: 화면이 작업 중이다", ctx), "KEPT /w/c 사용자 보유 터미널 근거: 화면이 작업 중이다")
    assert.equal(sweepLine("건너뜀 /w/e: 커밋 안 된 변경", ctx), "KEPT /w/e 커밋 안 된 변경")
    assert.equal(sweepLine("  거부: /w/a 에 원격에 없는 커밋 2 개", ctx), "KEPT /w/a 에 원격에 없는 커밋 2 개")
    assert.equal(sweepLine("  dispatch release 실패 ctx_1", ctx), "FAILED dispatch:ctx_1")
    assert.equal(sweepLine("  건너뜀 리뷰 워크트리 /w/r (#3): gh 조회 실패 (x)", ctx), "KEPT /w/r gh 조회 실패 (x)")
    assert.equal(sweepLine("cleanup-sweep apply: /r (base main)", ctx), null)
    assert.equal(sweepLine("FINISH-MISSING #1 feat-a: 마무리", ctx), "FINISH-MISSING #1 feat-a: 마무리")
  })
})
