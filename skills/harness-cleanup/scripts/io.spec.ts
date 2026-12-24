// 파일이 많은 저장소에서 git 출력이 spawnSync 의 기본 한도(1MB)를 넘으면 검사가 던지고, 종료 코드 1 이 발견으로 읽히던 결함의 회귀 테스트.

import assert from "node:assert/strict"
import type { SpawnSyncOptions } from "node:child_process"
import { test } from "node:test"
import { Repo } from "../tests/helpers.ts"
import { main as checkReferences } from "./check_references.ts"
import { main as findTestRequirements } from "./find_test_requirements.ts"
import { withSeams } from "./io.ts"

const NODE_DEFAULT = 1024 * 1024

// 실제 spawnSync 처럼 한도를 넘은 출력은 잘라 ENOBUFS 로 낸다
function bigGit(_command: string, args: string[], options: SpawnSyncOptions) {
  const out = args[0] === "ls-files" ? Buffer.from("src/없는-파일.txt\0".repeat(60_000)) : Buffer.alloc(0)
  const over = out.length > (options.maxBuffer ?? NODE_DEFAULT)
  const error = over ? Object.assign(new Error("spawnSync git ENOBUFS"), { code: "ENOBUFS" }) : undefined
  return { pid: 0, output: [], stdout: options.encoding ? out.toString("utf8") : out, stderr: Buffer.alloc(0), status: over ? null : 0, signal: null, error }
}

test("추적 파일 목록이 1MB 를 넘는 저장소도 끝까지 검사한다", () => {
  const r = new Repo("hc-big-")
  r.file("AGENTS.md", "# 지침\n")
  const home = process.env.HOME
  process.env.HOME = r.root
  let stdout = ""
  try {
    withSeams({ write: (fd, text) => void (stdout += fd === 1 ? text : ""), spawn: bigGit as never }, () => {
      assert.equal(checkReferences([r.root]), 0)
      assert.equal(findTestRequirements([r.root, "지침"]), 0)
    })
  } finally {
    if (home === undefined) delete process.env.HOME
    else process.env.HOME = home
  }
  assert.ok(stdout.includes("깨진 참조 0건"), stdout)
})
