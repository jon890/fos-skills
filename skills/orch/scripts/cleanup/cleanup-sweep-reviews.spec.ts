// cleanup-sweep.ts 테스트 가운데 리뷰 worker 의 흔적(pr-N, review/pr-N 브랜치와 리뷰 지시서) 정리를 본다.
// 가짜 실행 파일, 상태와 공통 도우미는 fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { atTerminalList, branches, calls, deadTab, fx, git, has, lacks, revive, runSweep, sweepCalls, sweepEachList, type ListChange } from "../../tests/fixtures/cleanup-sweep.ts"
import { breakLaunch } from "../../tests/fixtures/temp-worktrees.ts"
import { recordLaunch } from "../lib/launch/launched.ts"

// 원격에 PR head 를 올리고(refs/pull/<n>/head) 그 커밋을 돌려준다. fetch 는 하지 않는다
function prHead(n: number): string {
  const other = join(fx.tmp, `pr-${n}-clone`)
  git("clone", "-q", join(fx.tmp, "repo-origin.git"), other)
  git("-C", other, "commit", "-q", "--allow-empty", "-m", `pr ${n}`)
  git("-C", other, "push", "-q", "origin", `HEAD:refs/pull/${n}/head`)
  return git("-C", other, "rev-parse", "HEAD")
}

// 옛 리뷰 지시서처럼 `git fetch origin pull/N/head:pr-N` 으로 공유 저장소에 만든 브랜치
function fetchedBranch(n: number): string {
  const head = prHead(n)
  git("-C", fx.repo, "fetch", "-q", "origin", `refs/pull/${n}/head:pr-${n}`)
  return head
}

function specsDir(): string {
  const dir = join(fx.repo, ".orch", "specs")
  mkdirSync(dir, { recursive: true })
  return dir
}

describe("리뷰 흔적", () => {
  test("띄우기 기록을 읽지 못하면 머지된 PR 의 리뷰 브랜치와 worker 검사용 브랜치를 남긴다", async () => {
    fx.prViews["11"] = { state: "MERGED", headRefOid: fetchedBranch(11) }
    recordLaunch(fx.repo, { dispatch: "ctx_base", terminal: null, worktree: join(fx.wts, "base"), branch: "feat-base", run: null, spec: null } as Parameters<typeof recordLaunch>[1])
    git("-C", fx.repo, "branch", "feat-base-clean", "origin/main")
    const file = breakLaunch("ctx_other")
    const out = await runSweep(["--apply"])
    has(out, `리뷰 브랜치 남김 pr-11: 살아 있는 worker 가 있는지 모른다. 읽지 못한 기록이 있다: ${file}`)
    has(out, "건너뜀 브랜치 feat-base-clean: 살아 있는 worker 가 있는지 모른다")
    assert.ok(branches().has("pr-11") && branches().has("feat-base-clean"))
  })

  test("MERGED, CLOSED PR 의 pr-N 과 review/pr-N 브랜치를 지우고 OPEN PR 의 것은 남긴다", async () => {
    const merged = fetchedBranch(11)
    fx.prViews["11"] = { state: "MERGED", headRefOid: merged }
    git("-C", fx.repo, "branch", "review/pr-12", "origin/main")
    git("-C", fx.repo, "branch", "review/pr-12-3", "origin/main")
    fx.prViews["12"] = { state: "CLOSED", headRefOid: prHead(12) }
    git("-C", fx.repo, "branch", "review/pr-13", "origin/main")
    fx.prViews["13"] = { state: "OPEN" }
    const dry = await runSweep()
    has(dry, "리뷰 브랜치를 지울 것 pr-11 (#11 MERGED)")
    has(dry, "리뷰 브랜치를 지울 것 review/pr-12-3 (#12 CLOSED)")
    assert.ok(branches().has("pr-11"), "dry-run 이 지웠다")
    const out = await runSweep(["--apply"])
    has(out, "리뷰 브랜치 삭제 pr-11 (#11 MERGED)")
    has(out, "리뷰 브랜치 삭제 review/pr-12 (#12 CLOSED)")
    const left = branches()
    assert.deepEqual(
      ["pr-11", "review/pr-12", "review/pr-12-3", "review/pr-13"].filter((b) => left.has(b)),
      ["review/pr-13"],
    )
    lacks(out, "#13")
  })

  test("리뷰 지시서는 이름이나 리뷰 PR 줄로 찾아 지우고, 리뷰가 아닌 지시서는 남긴다", async () => {
    const dir = specsDir()
    fx.prViews["21"] = { state: "MERGED", headRefOid: prHead(21) }
    const named = join(dir, "spec-review-pr-21.md")
    const again = join(dir, "spec-review-pr-21-2.md")
    const lined = join(dir, "spec-recheck.md")
    const other = join(dir, "spec-feature.md")
    writeFileSync(named, "# 리뷰\n")
    writeFileSync(again, "# 다시 리뷰\n")
    writeFileSync(lined, "# 리뷰\n\n- **리뷰 PR:** #21\n")
    writeFileSync(other, "# 기능\n\n브랜치: `feat-x`\n")
    const dry = await runSweep(["--specs-dir", ".orch/specs"])
    for (const file of [named, again, lined]) {
      has(dry, `지시서를 휴지통으로 옮길 것 ${file}`)
      assert.equal(existsSync(file), true, file)
    }
    assert.equal(dry.includes(`지시서를 휴지통으로 옮길 것 ${other}`), false)
    const out = await runSweep(["--specs-dir", ".orch/specs", "--apply"])
    const moved = [...out.matchAll(/지시서 옮김 (\S+) -> (\S+)/g)]
    assert.deepEqual(moved.map((match) => match[1]).sort(), [named, again, lined].sort())
    for (const [, from, dest] of moved) {
      assert.equal(existsSync(from), false, from)
      assert.equal(existsSync(dest), true, dest)
    }
    assert.equal(existsSync(other), true)
  })

  test("살아 있는 dispatch 가 그 PR 의 리뷰 지시서를 쓰면 브랜치와 지시서를 모두 남긴다", async () => {
    const dir = specsDir()
    const head = fetchedBranch(31)
    fx.prViews["31"] = { state: "MERGED", headRefOid: head }
    const spec = join(dir, "spec-review-pr-31.md")
    writeFileSync(spec, "# 리뷰\n")
    fx.tasks = [{ id: "task_r", status: "running", spec: `지시서 ${spec} 를 끝까지 읽는다` }]
    const out = await runSweep(["--specs-dir", ".orch/specs", "--apply"])
    has(out, "리뷰 흔적 남김 #31: 리뷰 dispatch 가 살아 있다")
    assert.ok(branches().has("pr-31"))
    assert.ok(existsSync(spec))
  })

  test("살아 있는 지시서 목록을 읽지 못하면 남긴다", async () => {
    git("-C", fx.repo, "branch", "review/pr-41", "origin/main")
    fx.prViews["41"] = { state: "CLOSED" }
    fx.tasksFail = true
    const out = await runSweep(["--apply"])
    has(out, "리뷰 흔적 남김 #41: 살아 있는 지시서 목록을 읽지 못했다")
    assert.ok(branches().has("review/pr-41"))
  })

  test("PR 을 읽지 못하면 남긴다", async () => {
    git("-C", fx.repo, "branch", "review/pr-51", "origin/main")
    const out = await runSweep(["--apply"])
    has(out, "리뷰 흔적 남김 #51: PR 을 읽지 못했다")
    assert.ok(branches().has("review/pr-51"))
  })

  test("기준 브랜치에도 PR head 에도 없는 커밋이 있는 리뷰 브랜치는 남긴다", async () => {
    const head = fetchedBranch(61)
    fx.prViews["61"] = { state: "MERGED", headRefOid: head }
    const path = join(fx.wts, "scratch-61")
    git("-C", fx.repo, "worktree", "add", "-q", path, "pr-61")
    git("-C", path, "commit", "-q", "--allow-empty", "-m", "reviewer local commit")
    git("-C", fx.repo, "worktree", "remove", path)
    const out = await runSweep(["--apply"])
    has(out, "리뷰 브랜치 남김 pr-61: 기준 브랜치에도 PR head 에도 없는 커밋이 있다")
    assert.ok(branches().has("pr-61"))
  })

  // launch-worker 처럼 review/pr-<n> 브랜치로 워크트리를 만들고 PR head 를 detached 로 꺼낸다
  function reviewWorktree(n: number): string {
    const path = join(fx.wts, `review-pr-${n}`)
    git("-C", fx.repo, "worktree", "add", "-q", "-b", `review/pr-${n}`, path, "origin/main")
    git("-C", path, "fetch", "-q", "origin", `refs/pull/${n}/head`)
    git("-C", path, "checkout", "-q", "--detach", "FETCH_HEAD")
    return path
  }

  test("끝난 리뷰의 변경 없는 detached 워크트리를 지우고 그것을 만든 review/pr-N 브랜치도 지운다", async () => {
    fx.prViews["71"] = { state: "MERGED", headRefOid: prHead(71) }
    const path = reviewWorktree(71)
    const dry = await runSweep()
    has(dry, `리뷰 워크트리를 지울 것 ${path} (#71)`)
    assert.ok(existsSync(path), "dry-run 이 지웠다")
    const out = await runSweep(["--apply"])
    has(out, `리뷰 워크트리 삭제 ${path} (#71)`)
    has(out, "리뷰 브랜치 삭제 review/pr-71 (#71 MERGED)")
    lacks(out, "브랜치가 없다(detached)")
    assert.ok(!existsSync(path))
    assert.ok(!branches().has("review/pr-71"))
  })

  test("PR 이 열려 있어도 리뷰가 끝났으면 워크트리는 지우고 브랜치는 남긴다", async () => {
    fx.prViews["72"] = { state: "OPEN", headRefOid: prHead(72) }
    const path = reviewWorktree(72)
    const out = await runSweep(["--apply"])
    has(out, `리뷰 워크트리 삭제 ${path} (#72)`)
    assert.ok(branches().has("review/pr-72"))
  })

  // 다른 Run 의 살아 있는 dispatch 가 그 경로를 이어 쓴다. --run current 의 worker 목록에는 없다
  function reusedBy(path: string, row: Record<string, unknown>): void {
    const full = {
      runId: "run_other",
      taskId: "task_other",
      dispatchId: "ctx_other",
      dispatchStatus: "running",
      workerState: "working",
      resource: { ownershipState: "owned", worktreeId: `repo::${path}` },
      ...row,
    }
    fx.runs = { run_current: [], run_other: [full] }
    fx.allWorkers = [full]
  }

  test("다른 Run 의 살아 있는 dispatch 가 옛 리뷰 워크트리를 이어 쓰면 남긴다", async () => {
    const cases: [number, string, Record<string, unknown>, (path: string) => void][] = [
      // 다른 PR 의 리뷰가 옛 리뷰 워크트리를 재사용한다. 지시서 번호(77)로는 옛 리뷰가 리뷰가 끝난 것으로 보인다
      [
        76,
        "다른 PR 리뷰",
        { agentTerminalHandle: "term_other" },
        () => {
          const spec = join(specsDir(), "spec-review-pr-77.md")
          writeFileSync(spec, "# 리뷰\n\n리뷰 PR: #77\n")
          fx.tasks = [{ id: "task_other", status: "running", spec: `지시서 ${spec} 를 읽는다` }]
        },
      ],
      [78, "일반 작업", { agentTerminalHandle: "term_other" }, () => {}],
      // 터미널 없는 구조화 worker 라 터미널 목록으로는 보이지 않는다
      [79, "터미널 없는 구조화 worker", { agentTerminalHandle: "structworker_other" }, () => {}],
    ]
    for (const [n, name, row, prepare] of cases) {
      fx.prViews[String(n)] = { state: "MERGED", headRefOid: prHead(n) }
      const path = reviewWorktree(n)
      reusedBy(path, row)
      prepare(path)
      const out = await runSweep(["--run", "run_current", "--apply"])
      assert.ok(existsSync(path), `${name}: ${out}`)
      lacks(out, `리뷰 워크트리 삭제 ${path}`)
      assert.ok(branches().has(`review/pr-${n}`), name)
      fx.tasks = []
    }
  })

  test("브랜치 이름이 리뷰 꼴이 아니어도 띄우기 기록의 지시서가 리뷰 지시서면 리뷰 워크트리다", async () => {
    fx.prViews["75"] = { state: "MERGED", headRefOid: prHead(75) }
    const path = join(fx.wts, "check-75")
    git("-C", fx.repo, "worktree", "add", "-q", "-b", "check-75", path, "origin/main")
    git("-C", path, "checkout", "-q", "--detach", "origin/main")
    const spec = join(specsDir(), "spec-check.md")
    writeFileSync(spec, "# 리뷰\n\n리뷰 PR: #75\n")
    recordLaunch(fx.repo, { dispatch: "ctx_r75", terminal: null, worktree: path, run: null, spec })
    const out = await runSweep(["--apply"])
    has(out, `리뷰 워크트리 삭제 ${path} (#75)`)
  })

  // PR 전 검증 worker 가 구현 브랜치 커밋을 detached 로 읽은 워크트리(worktrees.ts 의 「검증 워크트리」)
  function verifyWorktree(name: string, spec: string): string {
    const path = join(fx.wts, name)
    git("-C", fx.repo, "worktree", "add", "-q", "--no-track", "-b", `verify/${name}`, path, "origin/main")
    git("-C", path, "checkout", "-q", "--detach", "origin/main")
    writeFileSync(spec, `# 인수 검증\n\nworker 역할: 검증\n보드 항목 id: ${name}\n브랜치: \`verify/${name}\`\n`)
    recordLaunch(fx.repo, { dispatch: `ctx_${name}`, terminal: null, worktree: path, run: null, spec })
    return path
  }

  test("리뷰 워크트리는 닫기 전 어느 조회에서든 끝난 탭의 셸이 다시 열려 있으면 닫지도 지우지도 않고 이유를 적는다", async () => {
    fx.prViews["82"] = { state: "MERGED", headRefOid: prHead(82) }
    const path = reviewWorktree(82)
    fx.terminals = [deadTab(path, "term_0")]
    const kept = await sweepEachList(path, revive)
    has(kept.at(-1)!, `건너뜀 리뷰 워크트리 ${path} (#82): 확인하는 사이 끝난 탭에서 셸이 다시 열렸다(터미널 term_0)`)
    assert.equal(sweepCalls("terminal close").length, 1, "지운 차례에만 닫는다")
  })

  test("리뷰 워크트리는 닫기 앞이나 닫은 뒤에 터미널 목록을 읽지 못하면 지우지 않고 이유를 적는다", async () => {
    fx.prViews["83"] = { state: "MERGED", headRefOid: prHead(83) }
    const path = reviewWorktree(83)
    fx.terminals = [deadTab(path, "term_0")]
    const kept = await sweepEachList(path, () => "fail")
    const unread = kept.filter((out) => out.includes(`건너뜀 리뷰 워크트리 ${path} (#83): 터미널 목록 조회 실패`))
    assert.deepEqual(
      unread.map((out) => out.includes("끝난 탭 닫음 term_0")),
      [false, true],
    )
  })

  test("리뷰 워크트리의 첫 끝난 탭을 닫는 동안 둘째 탭의 셸이 다시 열리면 둘째 탭은 닫지 않고 워크트리를 남긴다", async () => {
    fx.prViews["85"] = { state: "MERGED", headRefOid: prHead(85) }
    const path = reviewWorktree(85)
    fx.terminals = [deadTab(path, "term_0"), deadTab(path, "term_1")]
    atTerminalList(() => calls().includes("terminal close"), revive)
    const out = await runSweep(["--apply"])
    assert.ok(existsSync(path), out)
    has(out, `건너뜀 리뷰 워크트리 ${path} (#85): 확인하는 사이 끝난 탭에서 셸이 다시 열렸다(터미널 term_1)`)
    assert.equal(sweepCalls("terminal close").length, 1)
    lacks(calls(), "terminal close --terminal term_1")
  })

  const late: [string, (path: string) => ListChange, string][] = [
    ["다른 터미널이 열려 있으면", (path) => (state) => void state.terminals.push({ handle: "term_new", worktreePath: path }), "끝난 탭을 닫은 뒤에도 Orca 터미널이 있다(term_new)"],
    [
      "쓰는 프로세스가 생기면",
      (path) => (state) => void state.processes.push({ pid: 900_000_731, ppid: 1, cwd: path, command: "node work.js" }),
      "끝난 탭을 닫은 뒤 그 경로를 쓰는 프로세스 1 개(900000731 node)",
    ],
  ]
  for (const [name, change, reason] of late)
    test(`리뷰 워크트리의 끝난 탭을 닫은 뒤 ${name} 지우지 않고 이유를 적는다`, async () => {
      fx.prViews["84"] = { state: "MERGED", headRefOid: prHead(84) }
      const path = reviewWorktree(84)
      fx.terminals = [deadTab(path, "term_0")]
      atTerminalList(() => calls().includes("terminal close"), change(path))
      const out = await runSweep(["--apply"])
      assert.ok(existsSync(path), out)
      has(out, `건너뜀 리뷰 워크트리 ${path} (#84): ${reason}`)
    })

  test("끝난 PR 전 검증의 detached 워크트리를 지우고 그것을 만든 verify 브랜치도 지운다", async () => {
    const spec = join(specsDir(), "spec-verify-a.md")
    const path = verifyWorktree("va", spec)
    const dry = await runSweep()
    has(dry, `검증 워크트리를 지울 것 ${path} (spec-verify-a.md)`)
    assert.ok(existsSync(path))
    const out = await runSweep(["--apply"])
    has(out, `검증 워크트리 삭제 ${path} (spec-verify-a.md)`)
    has(out, "검증 브랜치 삭제 verify/va")
    assert.ok(!existsSync(path))
    assert.ok(!branches().has("verify/va"))
  })

  test("검증 dispatch 가 살아 있거나 검증 worker 가 원격에 없는 커밋을 남겼으면 검증 워크트리를 남긴다", async () => {
    const live = join(specsDir(), "spec-verify-b.md")
    const running = verifyWorktree("vb", live)
    const committed = verifyWorktree("vc", join(specsDir(), "spec-verify-c.md"))
    git("-C", committed, "commit", "-q", "--allow-empty", "-m", "verifier local commit")
    fx.tasks = [{ id: "task_v", status: "running", spec: `지시서 ${live} 를 끝까지 읽는다` }]
    const out = await runSweep(["--apply"])
    has(out, `건너뜀 검증 워크트리 ${running} (spec-verify-b.md): 검증 dispatch 가 살아 있다`)
    has(out, `건너뜀 검증 워크트리 ${committed} (spec-verify-c.md): HEAD 가 원격에 없다`)
    assert.ok(existsSync(running) && existsSync(committed))
    assert.ok(branches().has("verify/vb") && branches().has("verify/vc"))
  })

  test("커밋 안 된 변경이 있거나 리뷰 dispatch 가 살아 있으면 리뷰 워크트리와 브랜치를 남긴다", async () => {
    fx.prViews["73"] = { state: "MERGED", headRefOid: prHead(73) }
    const changed = reviewWorktree(73)
    writeFileSync(join(changed, "note.txt"), "메모\n")
    fx.prViews["74"] = { state: "MERGED", headRefOid: prHead(74) }
    const running = reviewWorktree(74)
    const spec = join(specsDir(), "spec-review-pr-74.md")
    writeFileSync(spec, "# 리뷰\n\n리뷰 PR: #74\n")
    fx.tasks = [{ id: "task_r", status: "running", spec: `지시서 ${spec} 를 끝까지 읽는다` }]
    const out = await runSweep(["--apply"])
    has(out, `건너뜀 리뷰 워크트리 ${changed} (#73): 커밋 안 된 변경`)
    has(out, `건너뜀 리뷰 워크트리 ${running} (#74): 리뷰 dispatch 가 살아 있다`)
    assert.ok(existsSync(changed) && existsSync(running))
    assert.ok(branches().has("review/pr-73") && branches().has("review/pr-74"))
  })

  test("리뷰와 검증 워크트리를 프로세스나 Orca 터미널이 쓰고 있으면 남기고, 셸이 끝난 탭만 남았으면 닫고 지운다", async () => {
    fx.prViews["81"] = { state: "MERGED", headRefOid: prHead(81) }
    const review = reviewWorktree(81)
    const verify = verifyWorktree("vd", join(specsDir(), "spec-verify-d.md"))
    const kept = (out: string, reason: string) => {
      has(out, `건너뜀 리뷰 워크트리 ${review} (#81): ${reason}`)
      has(out, `건너뜀 검증 워크트리 ${verify} (spec-verify-d.md): ${reason}`)
      assert.ok(existsSync(review) && existsSync(verify), out)
    }
    fx.held = [review, join(verify, "src")]
    kept(await runSweep(["--apply"]), "그 경로를 쓰는 프로세스 1 개")
    fx.held = []
    fx.terminals = [review, verify].map((path, i) => ({ handle: `term_${i}`, worktreePath: path }))
    kept(await runSweep(["--apply"]), "Orca 터미널이 있다")
    lacks(calls(), "terminal close")
    fx.terminals = [review, verify].map((path, i) => deadTab(path, `term_${i}`))
    const out = await runSweep(["--apply"])
    assert.ok(!existsSync(review) && !existsSync(verify), out)
    for (const handle of ["term_0", "term_1"]) has(calls(), `terminal close --terminal ${handle}`)
  })

  test("띄우기 기록의 지시서가 리뷰나 검증 지시서가 아니면 저장소 안의 detached 워크트리를 남긴다", async () => {
    const path = join(fx.repo, ".claude", "worktrees", "impl")
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", path, "origin/main")
    const spec = join(specsDir(), "spec-impl.md")
    writeFileSync(spec, "# 구현\n\nworker 역할: 구현\n브랜치: `impl`\n")
    recordLaunch(fx.repo, { dispatch: "ctx_impl", terminal: null, worktree: path, run: null, spec })
    const out = await runSweep(["--apply"])
    has(out, `건너뜀 ${path}: 브랜치가 없다(detached)`)
    assert.ok(existsSync(path), out)
  })

  test("살아 있는 지시서 목록을 읽지 못하면 리뷰와 검증 워크트리를 남긴다", async () => {
    fx.prViews["82"] = { state: "MERGED", headRefOid: prHead(82) }
    const review = reviewWorktree(82)
    const verify = verifyWorktree("ve", join(specsDir(), "spec-verify-e.md"))
    fx.tasksFail = true
    const out = await runSweep(["--apply"])
    has(out, `건너뜀 리뷰 워크트리 ${review} (#82): 살아 있는 지시서 목록을 읽지 못했다`)
    has(out, `건너뜀 검증 워크트리 ${verify} (spec-verify-e.md): 살아 있는 지시서 목록을 읽지 못했다`)
    assert.ok(existsSync(review) && existsSync(verify))
  })

  test("검증 브랜치에 원격에 없는 커밋이 있으면 검증 워크트리를 지워도 브랜치는 남긴다", async () => {
    const path = verifyWorktree("vf", join(specsDir(), "spec-verify-f.md"))
    const tree = git("-C", fx.repo, "rev-parse", "origin/main^{tree}")
    const own = git("-C", fx.repo, "commit-tree", tree, "-p", "origin/main", "-m", "브랜치에만 있는 커밋")
    git("-C", fx.repo, "update-ref", "refs/heads/verify/vf", own)
    const out = await runSweep(["--apply"])
    assert.ok(!existsSync(path), out)
    has(out, "검증 브랜치 남김 verify/vf: 원격에 없는 커밋 1 개")
    assert.equal(git("-C", fx.repo, "rev-parse", "refs/heads/verify/vf"), own)
  })

  test("PR head 를 받지 못해 커밋이 있는지 모르는 리뷰 브랜치와, 그 브랜치의 PR 을 읽지 못한 리뷰 브랜치는 남긴다", async () => {
    git("-C", fx.repo, "branch", "review/pr-83", "origin/main")
    fx.prViews["83"] = { state: "MERGED", headRefOid: prHead(83) }
    fx.ghRaw["review/pr-83"] = "null"
    fetchedBranch(84)
    fx.prViews["84"] = { state: "MERGED", headRefOid: "f".repeat(40) }
    const out = await runSweep(["--apply"])
    has(out, "리뷰 브랜치 남김 review/pr-83: 그 브랜치의 PR 을 읽지 못했다")
    has(out, "리뷰 브랜치 남김 pr-84: 기준 브랜치에도 PR head 에도 없는 커밋이 있다")
    assert.ok(branches().has("review/pr-83") && branches().has("pr-84"))
  })

  test("--run 이 달라도 다른 Run 에서 도는 리뷰의 지시서는 남긴다", async () => {
    const dir = specsDir()
    const spec = join(dir, "spec-review-pr-91.md")
    writeFileSync(spec, "# 리뷰\n브랜치: `review/pr-91`\n")
    const wt = join(fx.wts, "review-pr-91")
    git("-C", fx.repo, "worktree", "add", "-q", "-b", "review/pr-91", wt, "origin/main")
    git("-C", wt, "checkout", "-q", "--detach", "origin/main")
    const row = {
      runId: "run_other",
      taskId: "task_other",
      dispatchId: "ctx_other",
      dispatchStatus: "running",
      workerState: "working",
      agentTerminalHandle: "term_other",
      resource: { ownershipState: "owned", worktreeId: `repo::${wt}` },
    }
    fx.runs = { run_current: [], run_other: [row] }
    fx.allWorkers = [row]
    fx.terminals = [{ handle: "term_other", worktreePath: wt }]
    fx.prViews["91"] = { state: "MERGED" }
    const out = await runSweep(["--run", "run_current", "--specs-dir", ".orch/specs", "--apply"])
    has(out, "리뷰 흔적 남김 #91: 살아 있는 지시서 목록을 읽지 못했다")
    assert.ok(existsSync(spec), out)
    assert.ok(existsSync(wt))
  })

  test("모든 Run 의 지시서에서 다른 Run 의 살아 있는 리뷰를 찾으면 남긴다", async () => {
    const dir = specsDir()
    const spec = join(dir, "spec-review-pr-92.md")
    writeFileSync(spec, "# 리뷰\n")
    fx.prViews["92"] = { state: "MERGED" }
    fx.allWorkers = [{ runId: "run_other", taskId: "task_o", dispatchId: "ctx_o", dispatchStatus: "running" }]
    fx.tasks = [{ id: "task_o", status: "running", spec: `지시서 ${spec} 를 읽는다` }]
    const out = await runSweep(["--run", "run_current", "--specs-dir", ".orch/specs", "--apply"])
    has(out, "리뷰 흔적 남김 #92: 리뷰 dispatch 가 살아 있다")
    assert.ok(existsSync(spec))
  })

  test("다른 열린 PR 의 base 인 리뷰 브랜치는 남긴다", async () => {
    git("-C", fx.repo, "branch", "pr-81", "origin/main")
    fx.openBases = ["pr-81"]
    fx.prViews["81"] = { state: "CLOSED" }
    const out = await runSweep(["--apply"])
    has(out, "리뷰 브랜치 남김 pr-81: 다른 열린 PR 의 base")
    assert.ok(branches().has("pr-81"))
  })

  test("그 브랜치를 head 로 둔 열린 PR 이 있으면 이름의 PR 이 닫혀도 남긴다", async () => {
    git("-C", fx.repo, "branch", "pr-82", "origin/main")
    fx.prs["pr-82"] = ["OPEN", git("-C", fx.repo, "rev-parse", "origin/main")]
    fx.prViews["82"] = { state: "CLOSED" }
    const out = await runSweep(["--apply"])
    has(out, "리뷰 브랜치 남김 pr-82: 그 브랜치를 head 로 둔 열린 PR #1 가 있다")
    assert.ok(branches().has("pr-82"))
  })

  test("리뷰 이름 규칙에 맞지 않는 비슷한 브랜치는 건드리지 않는다", async () => {
    git("-C", fx.repo, "branch", "pr-81-fix", "origin/main")
    fx.prViews["81"] = { state: "CLOSED" }
    const out = await runSweep(["--apply"])
    lacks(out, "pr-81-fix")
    assert.ok(branches().has("pr-81-fix"))
  })
})
