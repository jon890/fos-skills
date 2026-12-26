// 정리의 주인 없음 단계(--orphans)가 틀린 설정을 조용히 받아 판정하지 않는지 본다. 판정 규칙은 orphan-collect.spec.ts 가 본다.

import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { fx, has, inWorld, runSweep, squashMerge, worktree } from "../../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit } from "../../../tests/fixtures/orphan-git.ts"
import { loadEntries } from "../../lib/cleanup/orphan-record.ts"
import { dedicatedFolder } from "../../lib/cleanup/orphan-repos.ts"

beforeEach(() => {
  orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
})

function slowSec(value: unknown): void {
  mkdirSync(join(fx.repo, ".orch"), { recursive: true })
  writeFileSync(join(fx.repo, ".orch", "config.json"), JSON.stringify({ pipeline: { slow_sec: value } }))
}

// 커밋 안 된 파일이 있어 앞 단계가 지우지 않는 머지된 워크트리
function leftover(): string {
  const path = worktree("done")
  squashMerge("done", path)
  writeFileSync(join(path, "draft.txt"), "x")
  return path
}

const entries = () => Object.keys(inWorld(() => loadEntries(fx.repo)))

describe("주인 없음 단계의 확인 주기", () => {
  test("slow_sec 이 숫자면 판정하고 기록한다", async () => {
    const path = leftover()
    slowSec(3600)
    has(await runSweep(["--orphans", "--apply"]), "주인 없음 합계")
    assert.deepEqual(entries(), [path])
  })

  test("slow_sec 이 글자면 숫자로 바꿔 쓰지 않고 이유를 내고 기록하지 않는다", async () => {
    leftover()
    slowSec("3600")
    const out = await runSweep(["--orphans", "--apply"])
    assert.match(out, /주인 없음 건너뜀: .*slow_sec/)
    assert.deepEqual(entries(), [])
  })
})
