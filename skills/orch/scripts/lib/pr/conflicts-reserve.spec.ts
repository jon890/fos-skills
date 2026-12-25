// 충돌 알림의 번호 재예약 안내가 저장소 설정 migrations.out_of_order 를 따르는지 본다. dryRun 이라 보내지 않는다

import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { withRun } from "../proc.ts"
import { resolveConflict } from "./conflicts.ts"

async function notice(t: TestContext, migrations: object): Promise<string> {
  const repo = tempDir("conflicts-reserve-", t)
  const previous = process.env.ORCH_DIR
  delete process.env.ORCH_DIR
  t.after(() => {
    if (previous !== undefined) process.env.ORCH_DIR = previous
  })
  mkdirSync(join(repo, ".orch"))
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ migrations: { dirs: { api: "db/api" }, ...migrations } }))
  const lines: string[] = []
  // 주 checkout 을 찾는 git 이 실패하면 저장소 폴더를 그대로 쓴다
  const failed = () => ({ code: 128, stdout: "", stderr: "", timedOut: false })
  const args = {
    repo,
    base: "main",
    baseSha: "a".repeat(40),
    pr: { number: 7, title: "x", headRefName: "feat", headRefOid: "b".repeat(40), isCrossRepository: false, isDraft: false, author: { login: "dev" }, url: "https://github.com/o/r/pull/7" },
    files: ["a.txt"],
    found: { path: repo, row: { dispatchId: "d1", dispatchStatus: "dispatched" } },
    run: null,
    dryRun: true,
    out: (line: string) => void lines.push(line),
  }
  await withRun(failed, () => resolveConflict(args))
  return lines.join("\n")
}

test("낮은 번호를 허용하는 저장소는 같은 번호가 겹칠 때만 새 번호를 받으라고 안내한다", async (t) => {
  const text = await notice(t, { out_of_order: true })
  assert.match(text, /같은 번호가 있을 때만 .*`orch queue reserve --again --rename`/)
  assert.match(text, /base 최고보다 낮기만 한 번호는 그대로 둔다/)
  assert.doesNotMatch(text, /을 다시 부른다/)
})

test("설정이 없거나 false 면 합친 뒤 늘 다시 부르게 한다", async (t) => {
  for (const migrations of [{}, { out_of_order: false }]) assert.match(await notice(t, migrations), /합친 뒤 같은 모듈과 이름으로 `orch queue reserve --again --rename` 을 다시 부른다/)
})
