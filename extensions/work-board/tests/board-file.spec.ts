// bin/board-file.ts 가 창의 보드 파일을 orch 와 같은 규칙으로 정하는지 main 을 불러 본다. 프로세스를 띄우지 않는다.
// git 작업 트리 최상위는 withGitTop 으로 정해 넣는다
import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { withGitTop } from "../../../modules/work-board/path.ts"
import { main } from "../bin/board-file.ts"
import { callTool } from "./tool-io.ts"

test("창의 보드 파일은 orch 와 같이 finish.board, 기본 위치 순서로 정하고 repo 는 필수다", () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "board-file-")))
  const shared = join(repo, "shared", "board.json")
  const run = (args: string[]) =>
    withGitTop(
      () => repo,
      () => callTool(main, args, { env: { ORCH_DIR: join(repo, ".orch") } }),
    )
  try {
    mkdirSync(join(repo, ".orch"))
    assert.deepEqual(JSON.parse(run(["--repo", repo]).stdout), { path: join(repo, ".orch/board.json"), error: null })
    writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board: shared } }))
    assert.deepEqual(JSON.parse(run(["--repo", repo]).stdout), { path: shared, error: null })
    writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board: 3 } }))
    const invalid = run(["--repo", repo])
    assert.equal(invalid.code, 0)
    assert.equal(JSON.parse(invalid.stdout).path, null)
    assert.match(JSON.parse(invalid.stdout).error, /finish.board/)
    const usage = run([])
    assert.equal(usage.code, 2)
    assert.equal(usage.stderr, "사용법: board-file.ts --repo <폴더>\n")
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
