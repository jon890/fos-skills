// 워크트리 없는 지시서의 정리(specs.ts)가 읽지 못한 지시서를 지울 대상으로 보지 않는지 본다.
// 판정의 나머지는 cleanup-sweep-merge.spec.ts 가 본다. 가짜 실행 파일과 저장소는 fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { fx, has, lacks, runSweep } from "../../../tests/fixtures/cleanup-sweep.ts"

describe("읽지 못한 지시서", () => {
  const old = new Date(Date.now() - 30 * 86_400_000)
  const put = (name: string, text: string): string => {
    const dir = join(fx.repo, ".orch/specs")
    mkdirSync(dir, { recursive: true })
    const file = join(dir, name)
    writeFileSync(file, text)
    utimesSync(file, old, old)
    return file
  }
  const sweep = (...extra: string[]) => runSweep(["--run", "run_x", "--specs-dir", ".orch/specs", "--trash", join(fx.tmp, "trash"), ...extra])

  test("YAML 이 깨진 지시서를 브랜치 없는 지시서로 판정하지 않고 이유와 함께 남긴다", async () => {
    const file = put("spec-broken.md", "---\nversion: 1\nbranch: feat/x\n")
    for (const extra of [[], ["--apply"]]) {
      const out = await sweep(...extra)
      assert.ok(existsSync(file), out)
      has(out, `워크트리 없는 지시서 남김 ${file}: 지시서의 브랜치를 읽지 못했다`)
      lacks(out, "워크트리 없는 지시서 판정")
    }
  })

  test("브랜치 이름에 백틱이 없는 지시서는 브랜치 줄이 없는 지시서로 보고 옮기지 않는다", async () => {
    const file = put("spec-bare.md", "# 일\n\n브랜치: feat/x\n")
    const out = await sweep("--apply")
    assert.ok(existsSync(file), out)
    has(out, `워크트리 없는 지시서 남김 ${file}: 지시서의 브랜치를 읽지 못했다`)
  })

  test("브랜치 줄이 정말 없는 지시서는 전처럼 기한 뒤에 옮긴다", async () => {
    const file = put("spec-memo.md", "# 메모\n")
    const out = await sweep("--apply")
    assert.ok(!existsSync(file), out)
  })
})
