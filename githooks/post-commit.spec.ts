import assert from "node:assert/strict"
import type { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { captureOutput } from "../modules/testkit/capture.ts"
import { inProcessSpawn } from "../modules/testkit/inproc.ts"
import { tempDir } from "../modules/testkit/temp.ts"
import { main } from "./post-commit.ts"

const SYNC = "scripts/team-export/export-to-team.ts"
const PENDING = "    수정 skills/alpha/SKILL.md\n"

function runHook(t: Parameters<typeof tempDir>[1], dir: string, code = 3) {
  const root = tempDir("post-commit-", t)
  const sync = join(root, SYNC)
  mkdirSync(dirname(sync), { recursive: true })
  writeFileSync(sync, "export const SHARED_SKILLS = ['alpha', 'beta', 'browser']\n")
  const calls: string[][] = []
  const run = inProcessSpawn((command) => {
    if (command === "git") {
      return (args) => {
        if (args[0] === "rev-parse") {
          assert.deepEqual(args, ["rev-parse", "--show-toplevel"])
          return { status: 0, stdout: root + "\n" }
        }
        assert.deepEqual(args, ["diff-tree", "--root", "--first-parent", "-m", "--no-commit-id", "--name-only", "-r", "-z", "HEAD"])
        return { status: 0, stdout: `${dir}/f.txt\0` }
      }
    }
    assert.equal(command, sync)
    return (args) => {
      calls.push(args)
      if (code === 2) return { status: code, stderr: "팀 변경을 대조한 기준을 확인할 수 없다\n" }
      return { status: code, stdout: PENDING }
    }
  }) as typeof spawnSync
  return { ...captureOutput(() => main([], run)), calls }
}

for (const dir of ["alpha", "skills/browser/browser-driver", "export-only-skills/beta"]) {
  test(`${dir} 변경 뒤 미반영 팀 변경 목록과 조회 명령을 보인다`, (t) => {
    const done = runHook(t, dir)
    assert.equal(done.result, 0)
    assert.ok(done.stdout.includes(PENDING), done.stdout)
    assert.match(done.stdout, /최신 팀 변경과 PR 조회: node .* --team-changes/)
    assert.deepEqual(done.calls, [["--team-changes", "--cached"]])
    assert.doesNotMatch(done.stdout, /--apply/)
  })
}

test("공용 스킬을 건드리지 않았거나 미반영 팀 변경이 없으면 조용하다", (t) => {
  const unrelated = runHook(t, "unrelated")
  assert.equal(unrelated.stdout, "")
  assert.deepEqual(unrelated.calls, [])
  assert.equal(runHook(t, "alpha", 0).stdout, "")
})

test("팀 기준을 확인하지 못하면 이유를 알리고 커밋은 성공한다", (t) => {
  const done = runHook(t, "alpha", 2)
  assert.equal(done.result, 0)
  assert.match(done.stdout, /팀 변경을 대조한 기준을 확인할 수 없다/)
  assert.doesNotMatch(done.stdout, /--apply/)
})

// 넘치면 diff-tree 가 실패로 끝나고 훅은 조용히 끝나 팀 변경을 알리지 못했다
test("커밋의 파일 목록이 1MB 를 넘어도 읽을 만큼 버퍼를 준다", (t) => {
  const root = tempDir("post-commit-", t)
  mkdirSync(dirname(join(root, SYNC)), { recursive: true })
  writeFileSync(join(root, SYNC), "export const SHARED_SKILLS = ['alpha']\n")
  const buffers: Record<string, number | undefined> = {}
  const run = ((_command: string, args: readonly string[], options: { maxBuffer?: number }) => {
    buffers[args[0]] = options.maxBuffer
    return { status: 0, stdout: args[0] === "rev-parse" ? `${root}\n` : "", stderr: "" }
  }) as unknown as typeof spawnSync
  assert.equal(captureOutput(() => main([], run)).result, 0)
  assert.ok((buffers["diff-tree"] ?? 0) >= 64 * 1024 * 1024)
})
