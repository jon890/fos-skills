import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { withRun } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { finishStarted, markFinishStarted, markMergedAt } from "./finish-marks.ts"

// 프로세스를 띄우지 않는다. 저장소는 `.git` 폴더 하나이고, orch 루트를 무시 목록에 넣는 git 은 tests/helpers/repo-git.ts 의 가짜가 답한다
const refuse = (argv: string[]): RunResult => {
  throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
}

const gitTest = (name: string, body: () => void) => test(name, () => withRun(repoGit(refuse), body))

let repo: string
const saved = process.env.ORCH_DIR

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "finish-marks-")))
  mkdirSync(join(repo, ".git"))
  delete process.env.ORCH_DIR
})
afterEach(() => {
  if (saved === undefined) delete process.env.ORCH_DIR
  else process.env.ORCH_DIR = saved
  rmSync(repo, { recursive: true, force: true })
})

describe("finish-marks", () => {
  gitTest("남긴 PR 만 마무리가 돈 것으로 본다", () => {
    assert.equal(finishStarted(repo, 12), false)
    markFinishStarted(repo, "12")
    assert.equal(finishStarted(repo, 12), true)
    assert.equal(finishStarted(repo, "13"), false)
    const file = join(repo, ".orch", "state", "finish-started", "12")
    assert.ok(existsSync(file))
    assert.match(readFileSync(file, "utf8"), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$/)
  })

  gitTest("큐가 시작 직후 종료되어 실행권만 사라져도 머지를 확인하기 전에는 누락을 알린다", () => {
    markFinishStarted(repo, 12, "queue")
    assert.equal(finishStarted(repo, 12), false)
    markFinishStarted(repo, 12, "queue")
    assert.equal(finishStarted(repo, 12), false)
    markMergedAt(repo, 12)
    assert.equal(finishStarted(repo, 12), true)
    assert.equal(existsSync(join(repo, ".orch/state/finish-wait/12")), false)
  })

  gitTest("머지를 확인했지만 시각 경로에 쓸 수 없으면 원래 오류를 내고 대기 표시만 없앤다", () => {
    markFinishStarted(repo, 12, "queue")
    const state = join(repo, ".orch/state")
    const blocked = join(state, "merged-at")
    writeFileSync(blocked, "폴더 자리를 막은 파일")
    assert.throws(() => markMergedAt(repo, 12), { code: "EEXIST", path: blocked })
    assert.equal(existsSync(join(state, "finish-wait/12")), false)
    assert.equal(finishStarted(repo, 12), true)
    assert.equal(readFileSync(blocked, "utf8"), "폴더 자리를 막은 파일")
  })

  gitTest("PR 번호가 아니면 남기지 않고 본 적 없는 것으로 본다", () => {
    assert.throws(() => markFinishStarted(repo, "../x"), /PR 번호가 아니다/)
    assert.equal(finishStarted(repo, "../x"), false)
  })

  gitTest("머지 시각은 처음 한 번만 남기고 나중에 다시 쓰지 않는다", () => {
    markMergedAt(repo, 16, new Date("2026-12-16T06:00:00Z"))
    markMergedAt(repo, "16", new Date("2026-12-17T06:00:00Z"))
    const file = join(repo, ".orch", "state", "merged-at", "16")
    assert.equal(readFileSync(file, "utf8"), "2026-12-16T06:00:00Z\n")
    assert.throws(() => markMergedAt(repo, "../x"), /PR 번호가 아니다/)
  })

  gitTest("시각을 쓰기 전에 죽어 빈 파일이나 깨진 내용이 남았으면 다시 돈 마무리가 시각을 채운다", () => {
    const dir = join(repo, ".orch", "state", "merged-at")
    mkdirSync(dir, { recursive: true })
    for (const [pr, left] of [
      [17, ""],
      [18, "2026-12-"],
    ] as const) {
      writeFileSync(join(dir, String(pr)), left)
      markMergedAt(repo, pr, new Date("2026-12-18T06:00:00Z"))
      markMergedAt(repo, pr, new Date("2026-12-19T06:00:00Z"))
      assert.equal(readFileSync(join(dir, String(pr)), "utf8"), "2026-12-18T06:00:00Z\n")
    }
    assert.deepEqual(readdirSync(dir).sort(), ["17", "18"])
  })
})
