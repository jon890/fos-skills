// cleanup-sweep.ts 테스트 가운데 검증 하위 에이전트가 `orch worktree verify-add` 로 만든 워크트리의 정리를 본다.
// 스펙: docs/features/repo/verify-worktree/spec.md 의 REQ3, REQ4. 가짜 실행 파일과 공통 도우미는 fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { exists, fx, git, gone, has, inWorld, lacks, runSweep, runSweepFull, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { withVerificationLock, verificationFile } from "../lib/verification/store.ts"
import { VERIFY_MERGED_MS, VERIFY_TTL_MS, readVerifyRecord, verifyPath, writeVerifyRecord } from "../lib/cleanup/verify-records.ts"

const HOUR = 60 * 60 * 1000

// 검증 워크트리를 만든다. ageMs 가 있으면 그만큼 전에 만든 기록을 남긴다. null 이면 기록 없이 만든다(옛 워크트리)
function verifyWorktree(name: string, ageMs: number | null): string {
  const path = verifyPath(fx.repo, name)
  git("-C", fx.repo, "worktree", "add", "-q", "--detach", path, "origin/main")
  if (ageMs !== null) {
    const sha = git("-C", path, "rev-parse", "HEAD")
    writeVerifyRecord(fx.repo, { name, path, sha, at: new Date(Date.now() - ageMs).toISOString(), session: "sess-1" })
  }
  return path
}

describe("기록한 검증 워크트리", () => {
  test("기록이 있고 6시간이 지났고 쓰는 프로세스가 없으면 워크트리와 기록을 지운다", async () => {
    const path = verifyWorktree("old", VERIFY_TTL_MS + HOUR)
    const out = await runSweep(["--apply"])
    gone(path, out)
    has(out, `검증 워크트리 삭제 ${path}`)
    assert.equal(readVerifyRecord(fx.repo, "old"), null, "기록도 지워야 한다")
  })

  test("설치한 의존성이나 빌드 산출물이 있어도 지운다", async () => {
    const path = verifyWorktree("built", VERIFY_TTL_MS + HOUR)
    writeFileSync(join(path, "build-output.txt"), "x")
    const out = await runSweep(["--apply"])
    gone(path, out)
  })

  test("dry-run 은 지울 것만 내고 남긴다", async () => {
    const path = verifyWorktree("dry", VERIFY_TTL_MS + HOUR)
    const out = await runSweep()
    exists(path, out)
    has(out, `검증 워크트리를 지울 것 ${path}`)
    assert.ok(readVerifyRecord(fx.repo, "dry"))
  })

  test("6시간이 지나지 않았으면 남긴다", async () => {
    const path = verifyWorktree("fresh", HOUR / 2)
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 검증 워크트리 ${path}`)
    has(out, "6시간이 지나지 않았다")
    assert.ok(readVerifyRecord(fx.repo, "fresh"))
  })

  test("그 경로의 하위 폴더를 작업 폴더로 쓰는 프로세스가 있으면 남긴다", async () => {
    const path = verifyWorktree("held", VERIFY_TTL_MS + HOUR)
    const sub = join(path, "packages", "a")
    mkdirSync(sub, { recursive: true })
    fx.held = [sub]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "그 경로를 쓰는 프로세스 1 개")
  })

  test("--run 으로 돌린 정리에서도 worker 행 없이 지운다", async () => {
    const path = verifyWorktree("run", VERIFY_TTL_MS + HOUR)
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    lacks(out, `건너뜀 ${path}: 이 Run 의 워크트리가 아니다`)
  })

  test("같은 경로에 띄우기 기록(PR 전 검증 worker)이 있으면 기록으로 지우지 않는다", async () => {
    const path = verifyWorktree("worker", VERIFY_TTL_MS + HOUR)
    writeFileSync(join(path, "work.txt"), "x")
    recordLaunch(fx.repo, { dispatch: "ctx_v", terminal: null, worktree: path, run: null, spec: null })
    const out = await runSweep(["--apply"])
    exists(path, out)
    lacks(out, `검증 워크트리 삭제 ${path}`)
    lacks(out, `옛 검증 워크트리 ${path}`)
  })

  test("워크트리가 사라진 기록은 지운다", async () => {
    const path = verifyWorktree("vanished", HOUR)
    git("-C", fx.repo, "worktree", "remove", "--force", path)
    const out = await runSweep(["--apply"])
    has(out, "검증 워크트리 기록 정리 vanished")
    assert.equal(readVerifyRecord(fx.repo, "vanished"), null)
  })
})

describe("6시간을 기다리지 않는 정리", () => {
  const MINUTE = 60 * 1000

  // 원격에 있지만 기준 브랜치에는 없는 커밋으로 검증 워크트리를 만든다
  function branchVerify(name: string, ageMs: number): { path: string; sha: string } {
    const source = worktree(`feat-${name}`)
    const sha = git("-C", source, "rev-parse", "HEAD")
    const path = verifyPath(fx.repo, name)
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", path, sha)
    writeVerifyRecord(fx.repo, { name, path, sha, at: new Date(Date.now() - ageMs).toISOString(), session: "sess-1" })
    return { path, sha }
  }

  // `orch verification result` 가 남기는 결과 사건을 적는다
  function recordResult(commit: string, agoMs: number, verdict: "pass" | "fail" = "pass"): void {
    inWorld(() =>
      withVerificationLock(fx.repo, "feat/result", (record) =>
        record.append({
          id: `r-${commit}-${agoMs}`,
          at: new Date(Date.now() - agoMs).toISOString(),
          pr: null,
          type: "result",
          round: "round-1",
          commit,
          verdict,
          required: "all",
          blocking: verdict === "pass" ? "none" : "found",
          evidence: "근거",
        }),
      ),
    )
  }

  // 만든 커밋과 다른 커밋으로 HEAD 를 옮긴다. pushed 면 그 커밋이 원격에 있다
  function move(path: string, name: string, pushed: boolean): string {
    const next = worktree(`next-${name}`, { push: pushed })
    const sha = git("-C", next, "rev-parse", "HEAD")
    git("-C", path, "checkout", "-q", "--detach", sha)
    return sha
  }

  for (const verdict of ["pass", "fail"] as const) {
    test(`만든 뒤 HEAD 의 결과(${verdict})가 적혔으면 바로 지운다`, async () => {
      const { path, sha } = branchVerify("result", 10 * MINUTE)
      recordResult(sha, MINUTE, verdict)
      const dry = await runSweep()
      exists(path, dry)
      has(dry, `검증 워크트리를 지울 것 ${path}`)
      const out = await runSweep(["--apply"])
      gone(path, out)
      assert.equal(readVerifyRecord(fx.repo, "result"), null)
    })
  }

  test("만들기 전에 적힌 결과와 다른 커밋의 결과로는 지우지 않는다", async () => {
    const { path, sha } = branchVerify("stale", 10 * MINUTE)
    recordResult(sha, 20 * MINUTE)
    recordResult(git("-C", fx.repo, "rev-parse", "origin/main"), MINUTE)
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "6시간이 지나지 않았다")
  })

  test("검증 기록을 읽지 못하면 결과가 없는 것으로 보고 남긴다", async () => {
    const { path, sha } = branchVerify("broken", 10 * MINUTE)
    recordResult(sha, MINUTE)
    verificationFile(fx.repo, "feat/result").write((file) => writeFileSync(file, "{ 깨진 기록"))
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "6시간이 지나지 않았다")
    has(out, "읽지 못한 검증 기록 1개")
  })

  test("기준 브랜치에 들어간 HEAD 는 만든 지 1시간이 지나야 지운다", async () => {
    const before = verifyWorktree("merged-new", VERIFY_MERGED_MS - MINUTE)
    const after = verifyWorktree("merged-old", VERIFY_MERGED_MS + MINUTE)
    const out = await runSweep(["--apply"])
    exists(before, out)
    gone(after, out)
  })

  test("기준 브랜치에 없는 HEAD 는 결과가 없으면 1시간이 지나도 남긴다", async () => {
    const { path } = branchVerify("open", VERIFY_MERGED_MS + MINUTE)
    exists(path, await runSweep(["--apply"]))
  })

  test("움직인 HEAD 가 원격에 있으면 6시간 뒤에 지우고, 그 HEAD 의 결과가 있으면 바로 지운다", async () => {
    const old = branchVerify("moved-old", VERIFY_TTL_MS + HOUR)
    move(old.path, "moved-old", true)
    const fresh = branchVerify("moved-fresh", 10 * MINUTE)
    recordResult(move(fresh.path, "moved-fresh", true), MINUTE)
    const out = await runSweep(["--apply"])
    gone(old.path, out)
    gone(fresh.path, out)
  })

  test("움직인 HEAD 가 원격에 없으면 결과가 있어도 남긴다", async () => {
    const { path } = branchVerify("moved-local", 10 * MINUTE)
    recordResult(move(path, "moved-local", false), MINUTE)
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "로 움직였다")
  })

  test("일찍 지우거나 HEAD 가 움직였으면 추적 파일 변경은 남기고 산출물은 막지 않는다", async () => {
    const early = branchVerify("dirty-early", 10 * MINUTE)
    recordResult(early.sha, MINUTE)
    const moved = branchVerify("dirty-moved", VERIFY_TTL_MS + HOUR)
    move(moved.path, "dirty-moved", true)
    const built = branchVerify("built-early", 10 * MINUTE)
    recordResult(built.sha, MINUTE)
    // 6시간이 지났고 움직이지 않은 것은 예전처럼 추적 파일 변경도 막지 않는다
    const expired = branchVerify("dirty-expired", VERIFY_TTL_MS + HOUR)
    writeFileSync(join(early.path, "feat-dirty-early0.txt"), "고침")
    writeFileSync(join(moved.path, "next-dirty-moved0.txt"), "고침")
    writeFileSync(join(expired.path, "feat-dirty-expired0.txt"), "고침")
    writeFileSync(join(built.path, "build-output.txt"), "x")
    const out = await runSweep(["--apply"])
    exists(early.path, out)
    exists(moved.path, out)
    has(out, `남김 검증 워크트리 ${early.path} (기록 dirty-early): git 이 추적하는 파일에 변경이 있다`)
    has(out, `남김 검증 워크트리 ${moved.path} (기록 dirty-moved): git 이 추적하는 파일에 변경이 있다`)
    gone(built.path, out)
    gone(expired.path, out)
  })

  test("결과가 있어도 그 경로를 쓰는 프로세스가 있으면 남긴다", async () => {
    const { path, sha } = branchVerify("busy", 10 * MINUTE)
    recordResult(sha, MINUTE)
    fx.held = [path]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "그 경로를 쓰는 프로세스 1 개")
  })
})

describe("기록 없는 옛 검증 워크트리", () => {
  test("경로를 알리고 디스크에 남긴다", async () => {
    const path = verifyWorktree("legacy", null)
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `옛 검증 워크트리 ${path}`)
  })

  test("--run 으로 돌린 정리에서도 알린다", async () => {
    const path = verifyWorktree("legacy-run", null)
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, `옛 검증 워크트리 ${path}`)
  })

  test("verify- 로 시작하지 않는 저장소 안 detached 워크트리는 옛 검증 워크트리로 알리지 않는다", async () => {
    const path = join(fx.repo, "worktrees", "repo", "tmp-check")
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", path, "origin/main")
    const out = await runSweep(["--apply"])
    exists(path, out)
    lacks(out, "옛 검증 워크트리")
    assert.ok(existsSync(path))
  })
})

describe("워크트리 자리에 남은 폴더", () => {
  // 워크트리를 지운 뒤 같은 자리에 산출물이 다시 써진 폴더를 만든다. files 는 폴더 안 상대 경로다
  function residue(name: string, files: string[]): string {
    const path = join(fx.repo, "worktrees", "repo", name)
    for (const file of files) {
      mkdirSync(join(path, file, ".."), { recursive: true })
      writeFileSync(join(path, file), "x")
    }
    return path
  }

  test("git 워크트리도 기록도 아닌 폴더에 .gradle 과 build 만 있으면 휴지통으로 옮기고 짧은 출력에 REMOVED 로 낸다", async () => {
    const path = residue("verify-memory-pr1a", ["backend/.gradle/8.5/file.lock", "backend/build/test-browser-profiles-1/Default/x", ".DS_Store"])
    const trash = join(fx.tmp, "trash")
    const out = await runSweepFull(["--apply", "--trash", trash])
    gone(path, out.stdout)
    has(out.stdout, `남은 폴더 옮김 ${path} -> `)
    assert.deepEqual(readdirSync(join(trash, "worktree-residue")), ["verify-memory-pr1a"], "휴지통의 worktree-residue 아래로 옮겨야 한다")
  })

  test("dry-run 은 옮길 것만 내고 폴더를 남긴다", async () => {
    const path = residue("verify-login-tab", ["backend/.gradle/x"])
    const out = await runSweep()
    exists(path, out)
    has(out, `남은 폴더를 휴지통으로 옮길 것 ${path}`)
  })

  test("빌드 산출물 밖의 파일이 있으면 지우지 않고 남은 폴더로 알린다", async () => {
    const path = residue("old-work", ["node_modules/a/index.js", "notes.md"])
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 워크트리 자리에 남은 폴더다. 빌드 산출물`)
  })

  test("그 폴더를 작업 폴더로 쓰는 프로세스가 있으면 산출물만 있어도 남긴다", async () => {
    const path = residue("held-residue", ["build/x"])
    fx.held = [path]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 워크트리 자리에 남은 폴더다. 그 경로를 쓰는 프로세스 1 개`)
  })

  test("어느 Run 이든 살아 있는 dispatch 가 그 경로를 쓰면 산출물만 있어도 남긴다", async () => {
    const path = residue("live-residue", ["build/x"])
    fx.allWorkers = [{ dispatchId: "ctx_live", dispatchStatus: "dispatched", workerState: "running", resource: { worktreeId: `repo::${path}` } }]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 워크트리 자리에 남은 폴더다. 살아 있는 dispatch 가 경로를 쓴다 (ctx_live)`)
  })

  test("git 워크트리와 검증 기록이 가리키는 폴더는 남은 폴더로 보지 않는다", async () => {
    const wt = join(fx.repo, "worktrees", "repo", "tmp-check")
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", wt, "origin/main")
    const fresh = verifyWorktree("fresh-residue", HOUR / 2)
    const out = await runSweep(["--apply"])
    exists(wt, out)
    exists(fresh, out)
    lacks(out, "워크트리 자리에 남은 폴더")
    lacks(out, "남은 폴더 옮김")
  })
})
