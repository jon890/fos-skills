// 플러그인 설치 점검 명령(scripts/test-plugin-install)의 실행 불가 경로를 본다. 설치 자체는 명령을 실행하는 것이 점검이다.
// 프로세스를 띄우지 않는다. 실행 불가 경로는 자식을 띄우기 전에 끝나므로 main 을 직접 부른다.

import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { captureOutput } from "../../modules/testkit/capture.ts"
import { tempDir } from "../../modules/testkit/temp.ts"
import { main } from "./test-plugin-install.ts"

// main 을 부른다. path 를 주면 부르는 동안만 PATH 를 그 값으로 둔다
function run(args: string[], path?: string) {
  const saved = process.env.PATH
  if (path !== undefined) process.env.PATH = path
  try {
    const done = captureOutput(() => main(args))
    return { code: done.result, stdout: done.stdout, stderr: done.stderr }
  } finally {
    process.env.PATH = saved
  }
}

describe("test-plugin-install 의 실행 불가 경로", () => {
  for (const args of [["--nope"], ["--keep", "--nope"], ["--nope", "--keep"]]) {
    test(`모르는 인자(${args.join(" ")})는 2 다`, () => {
      const done = run(args)
      assert.equal(done.code, 2, done.stderr)
      assert.match(done.stderr, /알 수 없는 인자: --nope/)
    })
  }

  test("claude 가 없으면 2 다", (t) => {
    const bin = tempDir("plugin-install-bin-", t)
    // git 과 bash 는 있는 것으로 보이게 실행 권한이 있는 빈 파일을 둔다
    for (const tool of ["git", "bash"]) writeFileSync(join(bin, tool), "", { mode: 0o755 })
    const done = run([], bin)
    assert.equal(done.code, 2, done.stderr)
    assert.equal(done.stderr, "실행 불가: claude 없음\n")
  })
})
