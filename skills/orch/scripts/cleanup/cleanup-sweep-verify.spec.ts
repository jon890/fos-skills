// cleanup-sweep.ts 테스트 가운데 검증 하위 에이전트가 `orch worktree verify-add` 로 만든 워크트리의 정리를 본다.
// 스펙: docs/features/repo/verify-worktree/spec.md 의 REQ3, REQ4. 가짜 실행 파일과 공통 도우미는 fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { exists, fx, git, gone, has, lacks, runSweep, runSweepFull } from "../../tests/fixtures/cleanup-sweep.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { VERIFY_TTL_MS, readVerifyRecord, verifyPath, writeVerifyRecord } from "../lib/cleanup/verify-records.ts"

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
    const path = verifyWorktree("fresh", HOUR)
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
    const fresh = verifyWorktree("fresh-residue", HOUR)
    const out = await runSweep(["--apply"])
    exists(wt, out)
    exists(fresh, out)
    lacks(out, "워크트리 자리에 남은 폴더")
    lacks(out, "남은 폴더 옮김")
  })
})
