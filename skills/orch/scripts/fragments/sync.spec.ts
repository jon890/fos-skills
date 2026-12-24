// orch fragments sync(sync.ts)가 저장소 인자와 쓰기 실패를 다루는 방식을 같은 프로세스에서 본다. git 은 메모리 가짜다.
// 조각을 비교하고 맞추는 규칙은 lib/setup/shared-fragments.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { main as sync } from "./sync.ts"

const STALE = "<!-- orch-fragment: code-review begin -->\n옛 규칙\n<!-- orch-fragment: code-review end -->\n"

// AGENTS.md 와 다른 Markdown 하나에 낡은 조각이 든 저장소
function stale(t: TestContext, other = "docs/review.md") {
  const root = tempDir("fragments-sync-", t)
  const mem = new MemoryGit()
  mem.run(["init", "-q", root])
  mkdirSync(join(root, "docs"))
  for (const file of ["AGENTS.md", other]) writeFileSync(join(root, file), STALE)
  mem.run(["-C", root, "add", "AGENTS.md", other])
  const run = (args: string[]) => inProcess(() => sync(args), { cwd: root, runner: (argv, opts) => mem.run(argv.slice(1), { cwd: opts?.cwd ?? root }) })
  return { root, run }
}

test("빈 --repo 는 지금 폴더의 저장소를 고치지 않고 2 로 끝난다", async (t) => {
  const { root, run } = stale(t)
  for (const args of [
    ["--repo", "", "--apply"],
    ["--repo=", "--apply"],
  ]) {
    const got = await run(args)
    assert.equal(got.code, 2, got.stdout)
    assert.match(got.stderr, /--repo/)
    assert.equal(readFileSync(join(root, "AGENTS.md"), "utf8"), STALE)
  }
})

test("다른 Markdown 을 쓰지 못하면 AGENTS.md 가 아니라 그 파일을 오류에 적는다", async (t) => {
  // 이름이 길어 옆에 만드는 임시 파일이 파일 이름 한도를 넘는다. 한도를 리눅스는 바이트로, 맥은 글자로 세어 둘이 같은 ASCII 로 쓴다
  const other = `docs/${"a".repeat(250)}.md`
  const { root, run } = stale(t, other)
  const got = await run(["--repo", root, "--apply"])
  assert.equal(got.code, 2, got.stdout)
  assert.ok(got.stderr.startsWith(`FRAGMENT-INVALID ${join(root, other)} `), got.stderr)
})
