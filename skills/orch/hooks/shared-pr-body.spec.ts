// 공유 임시 폴더 바로 아래의 PR 본문을 막는 훅(block-shared-pr-body.ts)과, 그 안내가 권하는 `orch paths tmp` 를 본다. 프로세스를 띄우지 않는다.
// 훅과 orch_paths 의 main 은 이 프로세스에서 부르고(tests/helpers/in-process.ts) stdin 대신 입력 글을 넘긴다.
// 진입점이 `orch paths tmp` 를 orch_paths 로 넘기는지는 진입점 main 을 함수로 불러 본다(tests/helpers/entry-start.ts).
import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { main as orch } from "../bin/orch.ts"
import { main as orchPaths } from "../scripts/paths/orch_paths.ts"
import { throughEntry } from "../tests/helpers/entry-start.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { main } from "./block-shared-pr-body.ts"
import { BASH_RULES } from "./lib/bash-rules.ts"

test("진입점은 orch paths tmp 를 orch_paths 스크립트로 넘긴다", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "orch-test-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const r = await throughEntry((start) => orch(["paths", "tmp"], start), root)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [["paths/orch_paths.ts", ["tmp"]]],
  )
})

const tmpAt = async (root: string, env: Record<string, string>) => {
  const r = await inProcess(() => orchPaths(["tmp"]), { cwd: root, env: { TMPDIR: root, ...env } })
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(r.spawned, [])
  const directory = r.stdout.trim()
  assert.equal(dirname(directory), root)
  assert.ok(statSync(directory).isDirectory())
  assert.equal(statSync(directory).mode & 0o077, 0)
  return directory
}

test("orch paths tmp 는 터미널 핸들이 없으면 호출마다 다른 폴더를 만든다", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orch-test-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { ORCA_TERMINAL_HANDLE: "" }
  assert.notEqual(await tmpAt(root, env), await tmpAt(root, env))
})

test("orch paths tmp 는 같은 터미널에서 부르면 늘 같은 폴더를 돌려주고 터미널이 다르면 다른 폴더를 준다", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orch-test-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const first = await tmpAt(root, { ORCA_TERMINAL_HANDLE: "term_a" })
  writeFileSync(join(first, "pr-body-x.md"), "본문")
  const again = await tmpAt(root, { ORCA_TERMINAL_HANDLE: "term_a" })
  assert.equal(again, first)
  assert.equal(readFileSync(join(again, "pr-body-x.md"), "utf8"), "본문")
  assert.notEqual(await tmpAt(root, { ORCA_TERMINAL_HANDLE: "term_b" }), first)
})

test("orch paths tmp 는 같은 이름을 심볼릭 링크나 느슨한 권한으로 먼저 만들어 둔 곳을 쓰지 않고 새 폴더를 만든다", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orch-test-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { ORCA_TERMINAL_HANDLE: "term_a" }
  const stable = await tmpAt(root, env)
  chmodSync(stable, 0o755)
  const loose = await tmpAt(root, env)
  assert.notEqual(loose, stable)
  rmSync(stable, { recursive: true })
  symlinkSync(root, stable)
  const linked = await tmpAt(root, env)
  assert.notEqual(linked, stable)
  assert.notEqual(linked, root)
})

test("Bash 훅은 공유 임시 폴더 바로 아래의 PR 본문만 막는다", async () => {
  const invoke = async (command: string, cwd = "/tmp/shared temp/worktree") => {
    const input = JSON.stringify({ cwd, tool_name: "Bash", tool_input: { command } })
    const r = await inProcess(() => main(() => input), { env: { TMPDIR: "/tmp/shared temp" } })
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(r.spawned, [])
    return r.stdout
  }
  for (const command of [
    'gh pr create --body-file "$TMPDIR/pr-body.md"',
    'git status && gh pr edit 42 --body-file="${TMPDIR}"/body.md',
    'gh pr edit -F "/tmp/shared temp/pr-body.md"',
    "gh pr create -F/tmp/body.md",
    "gh pr create -dF/tmp/body.md",
    "gh pr new --body-file /tmp/body.md",
    'gh pr create -deF "/tmp/shared temp/body.md"',
    "gh -R owner/repo pr create --body-file /tmp/body.md",
    "gh pr --repo=owner/repo edit 42 --body-file /tmp/body.md",
    'gh pr edit 42 -F"$TMPDIR/pr-body.md"',
    "gh pr create --body-file /tmp/body.md",
    "gh pr create --body-file ../body.md",
    "cd /tmp && gh pr create --body-file body.md",
    ...(process.platform === "darwin" ? ["gh pr create --body-file /private/tmp/body.md"] : []),
    "gh pr create \\\n --body-file /tmp/body.md",
    "url=$(gh pr create --body-file /tmp/body.md)",
    "if gh pr create --body-file /tmp/body.md; then echo ok; fi",
    "(gh pr create --body-file /tmp/body.md)",
    // 대입의 명령 치환이 닫힌 뒤의 명령
    "GH_TOKEN=$(token) gh pr create --body-file /tmp/body.md",
    "N=$((1+2)) A=$(pwd)/x B=1 gh pr create --body-file /tmp/body.md",
    "A=$(gh auth token) gh pr create --body-file /tmp/body.md",
    "url=$(gh pr create --body-file /tmp/body.md) 2>/dev/null",
    "{ gh pr create --body-file /tmp/body.md; }",
    "! gh pr create --body-file /tmp/body.md",
    "time gh pr create --body-file /tmp/body.md",
    "for n in 1 2; do gh pr edit $n --body-file /tmp/body.md; done",
    "# don't\ngh pr create --body-file /tmp/body.md\necho 'x'",
  ]) {
    const output = JSON.parse(await invoke(command)).hookSpecificOutput
    assert.equal(output.permissionDecision, "deny", command)
    assert.match(output.permissionDecisionReason, /orch paths tmp/)
  }
  for (const command of [
    'gh pr create --body-file "$scratch/pr-body.md"',
    "gh pr create --body-file body.md",
    'gh pr create -F"$TMPDIR/orch-abcdef/pr-body.md"',
    'gh pr create -dF"$TMPDIR/orch-abcdef/pr-body.md"',
    'gh pr new --body-file "$TMPDIR/orch-abcdef/pr-body.md"',
    "gh pr create -tF/tmp/body.md",
    'gh pr edit --body-file "$TMPDIR/orch-abcdef/pr-body.md"',
    "gh pr create --body-file -",
    "gh pr edit --base main",
    "(gh pr create --body-file body.md)",
    'gh pr create --title "사용법 --body-file /tmp/body.md"',
    'echo "gh pr edit --body-file /tmp/body.md"',
    "gh pr create --body-file '$TMPDIR/body.md'",
    "orca orchestration send --body-file /tmp/body.md",
  ])
    assert.equal(await invoke(command), "", command)
  assert.equal(await invoke(`cd "${process.cwd()}" && gh pr create --body-file body.md`, "/tmp"), "")
})

test("PR 본문 검사가 Bash 규칙 목록에 있다", () => {
  assert.ok(BASH_RULES.some((rule) => rule.file === "block-shared-pr-body.ts"))
})
