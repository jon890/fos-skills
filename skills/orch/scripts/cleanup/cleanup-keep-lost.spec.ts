// 재부팅으로 끊긴 worker 의 워크트리를 정리 도구가 남기는지 본다(docs/features/orch/cleanup-keep-lost/spec.md).
// PR 본문의 기능 완료 근거 블록으로는 남기지 않는다(사용자 결정 2026-11-24).
// 실제 Orca 와 워크트리는 건드리지 않는다. 가짜 orca·gh 와 임시 저장소는 fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { sweepLine } from "./cleanup-sweep.ts"
import { checkHeldWorktrees, HELD_NOTICE_MS } from "../doctor/orch-doctor.ts"
import { failedKind, heldDispatch, heldSince } from "../lib/worker/worker-state.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { type Row, branches, calls, exists, fx, git, gone, has, inWorld, lacks, runSweep, squashMerge, worktree } from "../../tests/fixtures/cleanup-sweep.ts"

// Orca 가 재시작 복구에서 터미널을 잃고 닫은 dispatch 행. 실측(2026-11-20) 모양을 줄였다
function lostRow(path: string, dispatch = "ctx_lost", over: Row = {}): Row {
  return {
    dispatchId: dispatch,
    taskId: "task_a",
    dispatchStatus: "failed",
    workerState: "abandoned",
    agentTerminalHandle: "term_lost",
    terminalState: "released",
    resource: { worktreeId: `x::${path}`, ownershipState: "released", releaseState: "released", releaseCompletedAt: "2026-11-20 07:07:47" },
    projection: { stage: { worker: "abandoned", dispatch: "failed", detail: "terminal_missing" } },
    ...over,
  }
}

function failedRow(path: string, detail: unknown, dispatch = "ctx_err"): Row {
  return lostRow(path, dispatch, { workerState: "failed", projection: detail === undefined ? {} : { stage: { detail } } })
}

function doneRow(path: string, dispatch = "ctx_new"): Row {
  return { dispatchId: dispatch, taskId: "task_a", dispatchStatus: "completed", workerState: "succeeded", terminalState: "released", resource: { worktreeId: `x::${path}`, releaseState: "released" } }
}

// 이 Run 의 행(--run)과 모든 Run 의 행(삭제 직전 소유 확인)을 같게 둔다. worker-list 처럼 최신 dispatch 가 앞이다
function rows(...list: Row[]): void {
  fx.workers = list
  fx.allWorkers = list.map((row) => ({ ...row }))
}

function mergedWorktree(name: string): string {
  const path = worktree(name)
  squashMerge(name, path)
  return path
}

describe("failed 의 이유", () => {
  test("terminal_missing 과 process_exited 는 끊김, 알려진 detail 은 오류, 모르는 것은 unknown 이다", async () => {
    assert.equal(failedKind(lostRow("/p")), "lost")
    assert.equal(failedKind(failedRow("/p", "process_exited")), "lost")
    for (const detail of ["settled", "process_stopped", "abandoned", "agent_readiness", "dispatch_input"]) {
      assert.equal(failedKind(failedRow("/p", detail)), "error", detail)
    }
    assert.equal(failedKind(failedRow("/p", "new_reason")), "unknown")
    assert.equal(failedKind(failedRow("/p", undefined)), "unknown")
    assert.equal(failedKind(doneRow("/p")), null)
  })

  test("가장 최근 행만 본다. 뒤에 뜬 dispatch 가 있으면 남기지 않는다", async () => {
    assert.equal(heldDispatch([lostRow("/p")])?.dispatch, "ctx_lost")
    assert.equal(heldDispatch([doneRow("/p"), lostRow("/p")]), null)
    assert.equal(heldDispatch([failedRow("/p", "settled")]), null)
    assert.equal(heldDispatch([failedRow("/p", undefined)])?.kind, "unknown")
    assert.equal(heldDispatch([]), null)
  })

  test("Run 사이의 순서는 믿지 않는다. 다른 Run 의 가장 최근 행이 끊겼으면 남긴다", async () => {
    assert.equal(
      heldDispatch([
        { ...doneRow("/p"), runId: "run_a" },
        { ...lostRow("/p"), runId: "run_b" },
      ])?.dispatch,
      "ctx_lost",
    )
    assert.equal(
      heldDispatch([
        { ...doneRow("/p"), runId: "run_b" },
        { ...lostRow("/p"), runId: "run_b" },
      ]),
      null,
    )
  })

  test("살아 있지도 끝나지도 않은 행은 끊김인지 몰라 남긴다", async () => {
    const held = heldDispatch([{ ...doneRow("/p"), dispatchStatus: "dispatched", workerState: "abandoned", terminalState: "active", resource: {} }])
    assert.equal(held?.kind, "unknown")
    assert.equal(held?.detail, "dispatched/abandoned")
  })

  test("끊긴 시각은 resource 의 반납 시각을 UTC 로 읽는다", async () => {
    assert.equal(heldSince(lostRow("/p")), Date.parse("2026-11-20T07:07:47Z"))
    assert.equal(heldSince(lostRow("/p", "ctx", { resource: {} })), null)
  })
})

describe("끊긴 worker 의 워크트리", () => {
  test("PR 이 MERGED 여도 워크트리, 터미널, 지시서를 남기고 미리 보기에도 지울 것으로 내지 않는다", async () => {
    const path = mergedWorktree("feat-lost")
    rows(lostRow(path))
    fx.terminals = [{ handle: "term_shell", worktreePath: path }]
    const specs = join(fx.repo, ".orch/specs")
    mkdirSync(specs, { recursive: true })
    writeFileSync(join(specs, "spec-feat-lost.md"), "브랜치: `feat-lost`\n")
    const dry = await runSweep(["--run", "run_x", "--specs-dir", ".orch/specs"])
    has(dry, `남김 ${path}: 끊긴 worker ctx_lost, 다시 띄우거나 직접 정리한다`)
    lacks(dry, "지울 것")
    const out = await runSweep(["--run", "run_x", "--specs-dir", ".orch/specs", "--apply"])
    has(out, `남김 ${path}: 끊긴 worker ctx_lost`)
    exists(path, out)
    assert.ok(branches().has("feat-lost"))
    assert.ok(existsSync(join(specs, "spec-feat-lost.md")))
    lacks(calls(), "terminal close")
    lacks(calls(), "worker-release")
  })

  test("Orca 가 거둘 수 있다고 적었어도 끊긴 worker 의 dispatch 는 반납하지 않는다", async () => {
    const path = mergedWorktree("feat-reclaimable")
    rows(lostRow(path, "ctx_lost", { terminalState: "reclaimable", resource: { worktreeId: `x::${path}`, ownershipState: "owned" } }))
    const out = await runSweep(["--run", "run_x", "--apply"])
    has(out, `남김 ${path}: 끊긴 worker ctx_lost`)
    lacks(calls(), "worker-release")
  })

  test("끝난 Run 의 워크트리도 기록한 dispatch 가 끊겼으면 남긴다", async () => {
    const path = mergedWorktree("feat-old-run")
    recordLaunch(fx.repo, { dispatch: "ctx_lost", branch: "feat-old-run", worktree: path, run: "old", terminal: null })
    fx.runs = { current: [], old: [lostRow(path)] }
    const out = await runSweep(["--run", "current", "--apply"])
    has(out, `남김 ${path}: 끊긴 worker ctx_lost`)
    exists(path, out)
  })

  test("--remove-kept 를 줘도 끝났는지 모르는 dispatch 가 있으면 detached 워크트리와 끝난 Run 의 워크트리를 남긴다", async () => {
    const unsure = (path: string, dispatch: string): Row => ({ dispatchId: dispatch, dispatchStatus: "dispatched", workerState: "abandoned", resource: { worktreeId: `x::${path}` } })
    const detached = join(fx.wts, "detached")
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", detached, "origin/main")
    const orphan = mergedWorktree("feat-unsure")
    recordLaunch(fx.repo, { dispatch: "ctx_o", branch: "feat-unsure", worktree: orphan, run: "old", terminal: null })
    fx.runs = { current: [unsure(detached, "ctx_d")], old: [unsure(orphan, "ctx_o")] }
    const out = await runSweep(["--run", "current", "--remove-kept", detached, "--remove-kept", orphan, "--apply"])
    for (const path of [detached, orphan]) {
      has(out, `남김 ${path}: 끝나지 않은 dispatch 상태를 확인하지 못했다`)
      exists(path, out)
    }
  })

  test("--run 없는 정리도 모든 Run 의 행으로 남긴다", async () => {
    const path = mergedWorktree("feat-lost")
    fx.allWorkers = [lostRow(path)]
    const out = await runSweep(["--apply"])
    has(out, `남김 ${path}: 끊긴 worker ctx_lost`)
    exists(path, out)
  })

  test("짧은 출력에서는 KEPT 줄이다", async () => {
    assert.equal(sweepLine("남김 /w/a: 끊긴 worker ctx_lost, 다시 띄우거나 직접 정리한다", { path: null }), "KEPT /w/a 끊긴 worker ctx_lost, 다시 띄우거나 직접 정리한다")
  })

  test("resume 이나 새 dispatch 가 뒤에 끝났으면 보통 규칙대로 지운다", async () => {
    const path = mergedWorktree("feat-resumed")
    rows(doneRow(path), lostRow(path))
    const out = await runSweep(["--run", "run_x", "--apply"])
    lacks(out, "끊긴 worker")
    gone(path, out)
  })

  test("resume 한 worker 가 아직 일하면 일하는 중으로 건너뛴다", async () => {
    const path = mergedWorktree("feat-resumed")
    rows({ ...doneRow(path), dispatchStatus: "dispatched", workerState: "ready" }, lostRow(path))
    const out = await runSweep(["--run", "run_x", "--apply"])
    has(out, `건너뜀 ${path}: 살아 있는 worker ctx_new`)
    exists(path, out)
  })

  test("오류로 끝난 failed 는 지금처럼 끝난 것으로 보고 지운다", async () => {
    const path = mergedWorktree("feat-error")
    rows(failedRow(path, "settled"))
    const out = await runSweep(["--run", "run_x", "--apply"])
    lacks(out, "끊긴 worker")
    gone(path, out)
  })

  test("기록으로 끊김인지 알 수 없는 failed 는 남긴다", async () => {
    const path = mergedWorktree("feat-unknown")
    rows(failedRow(path, undefined))
    const out = await runSweep(["--run", "run_x", "--apply"])
    has(out, `남김 ${path}: 끊김인지 확인하지 못한 failed dispatch ctx_err(없음), 다시 띄우거나 직접 정리한다`)
    exists(path, out)
  })
})

// PR 전 검증 worker 가 구현 커밋을 detached 로 읽은 워크트리(worktrees.ts 의 「검증 워크트리」). HEAD 는 원격에 있다
function verifyWorktree(name: string): string {
  const path = join(fx.wts, name)
  git("-C", fx.repo, "worktree", "add", "-q", "--no-track", "-b", `verify/${name}`, path, "origin/main")
  git("-C", path, "checkout", "-q", "--detach", "origin/main")
  const specs = join(fx.repo, ".orch/specs")
  mkdirSync(specs, { recursive: true })
  const spec = join(specs, `spec-verify-${name}.md`)
  writeFileSync(spec, `# 인수 검증\n\nworker 역할: 검증\n보드 항목 id: ${name}\n브랜치: \`verify/${name}\`\n`)
  recordLaunch(fx.repo, { dispatch: `ctx_${name}`, terminal: null, worktree: path, run: null, spec })
  return path
}

// 2026-12-06 끊긴 worker 의 워크트리를 다시 띄우기 전에 정리가 지운 사고(fb-stage-line-error, fb-worker-default-ids)의 두 빈틈.
// 확인은 종료 코드와 문구가 아니라 워크트리가 디스크에 남았는지로 본다
describe("끊긴 worker 의 워크트리(PR 없음, 브랜치 없음)", () => {
  test("PR 없이 base 보다 앞선 커밋이 0 개여도 가장 최근 dispatch 가 끊겼으면 워크트리와 브랜치를 남긴다", async () => {
    const path = worktree("meas-lost", { commits: 0 })
    rows(lostRow(path))
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    assert.ok(branches().has("meas-lost"))
    lacks(calls(), "worker-release")
  })

  test("PR 없이 앞선 커밋이 0 개이고 에이전트 프로세스가 끝나 failed 로 닫힌(process_exited) worker 의 워크트리를 남긴다", async () => {
    const path = worktree("meas-exited", { commits: 0 })
    rows(failedRow(path, "process_exited", "ctx_exited"))
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 끊긴 worker ctx_exited, 다시 띄우거나 직접 정리한다`)
  })

  test("PR 이 MERGED 면 process_exited 로 닫힌 worker 는 사람이 터미널을 닫은 것과 구분하지 못해 지금처럼 지운다", async () => {
    const path = mergedWorktree("feat-exited-merged")
    rows(failedRow(path, "process_exited", "ctx_exited"))
    const out = await runSweep(["--run", "run_x", "--apply"])
    lacks(out, "끊긴 worker")
    gone(path, out)
  })

  test("끊긴 PR 전 검증 worker 의 detached 워크트리는 깨끗하고 HEAD 가 원격에 있어도 남긴다", async () => {
    const name = "vlost"
    const path = verifyWorktree(name)
    rows(lostRow(path))
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 끊긴 worker ctx_lost, 다시 띄우거나 직접 정리한다`)
    assert.ok(branches().has(`verify/${name}`))
  })

  test("PR 전 검증 worker 가 실패를 보고하거나 멈추거나 버려 닫혔으면 detached 워크트리를 지금처럼 지운다", async () => {
    for (const detail of ["settled", "process_stopped", "abandoned"]) {
      const name = `vend-${detail.replace("_", "-")}`
      const path = verifyWorktree(name)
      rows(failedRow(path, detail, `ctx_${name}`))
      const out = await runSweep(["--apply"])
      gone(path, out)
    }
  })

  test("끊긴 리뷰 worker 의 detached 워크트리도 남긴다", async () => {
    const path = join(fx.wts, "rlost")
    git("-C", fx.repo, "worktree", "add", "-q", "-b", "review/pr-61", path, "origin/main")
    git("-C", path, "checkout", "-q", "--detach", "origin/main")
    fx.prViews["61"] = { state: "MERGED" }
    rows(lostRow(path))
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 끊긴 worker ctx_lost`)
  })

  test("끊긴 검증 worker 도 --remove-kept 로 준 경로는 보통 규칙대로 지운다", async () => {
    const name = "vkept"
    const path = verifyWorktree(name)
    rows(lostRow(path))
    const out = await runSweep(["--remove-kept", path, "--apply"])
    gone(path, out)
  })
})

describe("PR 본문의 완료 근거", () => {
  test("기능 PR 의 본문에 후속 검증 대기가 있어도 워크트리와 지시서를 지운다", async () => {
    const name = "feat-follow"
    const path = mergedWorktree(name)
    const head = String(fx.prs[name][1])
    fx.prViews["1"] = {
      state: "MERGED",
      headRefOid: head,
      headRefName: name,
      body: `<!-- fos-feature-evidence -->
검증 커밋: ${head}
후속 검증: 대기 | 배포 후 smoke
<!-- /fos-feature-evidence -->`,
    }
    const specs = join(fx.repo, ".orch/specs")
    mkdirSync(specs, { recursive: true })
    const spec = join(specs, `spec-${name}.md`)
    writeFileSync(spec, `브랜치: \`${name}\`\n## 할 일 · 기능\n1. 루프를 쓴다(스펙: 새로 쓴다)\n`)
    const out = await runSweep(["--specs-dir", ".orch/specs", "--apply"])
    lacks(out, "후속 검증")
    gone(path, out)
    assert.ok(!existsSync(spec))
  })
})

describe("직접 정리(--remove-kept)", () => {
  test("끊긴 worker 의 남김을 넘어 워크트리와 지시서를 지운다", async () => {
    const path = mergedWorktree("feat-lost")
    rows(lostRow(path))
    const specs = join(fx.repo, ".orch/specs")
    mkdirSync(specs, { recursive: true })
    writeFileSync(join(specs, "spec-feat-lost.md"), "브랜치: `feat-lost`\n")
    const out = await runSweep(["--run", "run_x", "--specs-dir", ".orch/specs", "--remove-kept", path, "--apply"])
    lacks(out, "끊긴 worker")
    gone(path, out)
    assert.ok(!existsSync(join(specs, "spec-feat-lost.md")))
  })

  test("커밋 안 된 변경은 그대로 막는다", async () => {
    const path = mergedWorktree("feat-lost")
    rows(lostRow(path))
    writeFileSync(join(path, "dirty.txt"), "x")
    const out = await runSweep(["--run", "run_x", "--remove-kept", path, "--apply"])
    has(out, `건너뜀 ${path}: 커밋 안 된 변경`)
    exists(path, out)
  })

  test("준 경로만 넘어선다", async () => {
    const kept = mergedWorktree("feat-lost")
    const other = mergedWorktree("feat-other")
    rows(lostRow(kept), lostRow(other, "ctx_other"))
    const out = await runSweep(["--run", "run_x", "--remove-kept", kept, "--apply"])
    gone(kept, out)
    has(out, `남김 ${other}: 끊긴 worker ctx_other`)
  })
})

describe("doctor 의 KEPT-LOST", () => {
  function fakeOrca(list: Row[]): void {
    const file = join(fx.tmp, "doctor-orca")
    writeFileSync(
      file,
      `#!/usr/bin/env node
const a = process.argv.slice(2)
if (a.includes('worker-list')) console.log(JSON.stringify({ ok: true, result: { workers: ${JSON.stringify(list)}, page: { nextCursor: null } } }))
else if (a.includes('worker-show')) console.log(JSON.stringify({ ok: true, result: { dispatch: { completedAt: '2026-11-18T01:00:00.000Z' } } }))
else process.exit(1)
`,
    )
    chmodSync(file, 0o755)
    process.env.ORCA = file
  }

  test("끊긴 지 하루가 넘은 남긴 워크트리마다 경로, dispatch, 시각과 직접 정리 명령을 낸다", async () => {
    const old = process.env.ORCA
    try {
      const path = worktree("feat-lost")
      const fresh = worktree("feat-fresh")
      const gone = worktree("feat-done")
      fakeOrca([
        { ...lostRow(path), runId: "run_x" },
        { ...lostRow(fresh, "ctx_fresh"), runId: "run_x" },
        { ...doneRow(gone), runId: "run_x" },
      ])
      const since = Date.parse("2026-11-20T07:07:47Z")
      const lines = inWorld(() => checkHeldWorktrees(null, fx.repo, since + HELD_NOTICE_MS + 1))
      const text = lines.join("\n")
      has(text, `KEPT-LOST ${path} ctx_lost 2026-11-20T07:07:47Z`)
      has(text, `cleanup sweep --repo ${fx.repo} --run run_x --remove-kept ${path} --apply`)
      lacks(text, "ctx_new")
      // 하루가 지나지 않았으면 내지 않는다
      assert.deepEqual(
        inWorld(() => checkHeldWorktrees(null, fx.repo, since + 1000)),
        [],
      )
    } finally {
      if (old === undefined) delete process.env.ORCA
      else process.env.ORCA = old
    }
  })

  test("반납 시각이 없으면 worker-show 의 끝난 시각을 쓴다", async () => {
    const old = process.env.ORCA
    try {
      const path = worktree("feat-lost")
      fakeOrca([{ ...lostRow(path, "ctx_lost", { resource: { worktreeId: `x::${path}` } }), runId: "run_x" }])
      const lines = inWorld(() => checkHeldWorktrees("run_x", fx.repo, Date.parse("2026-11-20T00:00:00Z")))
      has(lines.join("\n"), `KEPT-LOST ${path} ctx_lost 2026-11-18T01:00:00Z`)
    } finally {
      if (old === undefined) delete process.env.ORCA
      else process.env.ORCA = old
    }
  })
})
