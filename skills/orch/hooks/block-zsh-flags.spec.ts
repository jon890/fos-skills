// worker 세션의 zsh 괄호 플래그 확장만 막고, 셸이 펼치지 않는 글과 사람이 앞에 있는 세션은 통과시키는지 본다.
// 가짜 orca 는 이 프로세스에서 평가한다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { evalNodeBin } from "../../../modules/testkit/inproc-bin.ts"
import { fakeBin, type FakeBin } from "../tests/fixtures/fake-bin.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { repoRunner } from "../tests/helpers/repo-git.ts"
import { main } from "./block-zsh-flags.ts"

const WORKER = "term_worker"
let root: string
let orca: FakeBin
let broken: FakeBin
before(() => {
  root = mkdtempSync(join(tmpdir(), "zsh-flags-"))
  const listed = { ok: true, result: { workers: [{ agentTerminalHandle: WORKER, dispatchId: "ctx_test", runId: "run" }], page: {}, scope: { source: "all" } } }
  orca = fakeBin(root, "fake-orca", [{ args: ["worker-list"], stdout: JSON.stringify(listed) }])
  broken = fakeBin(root, "broken-orca", [{ args: ["worker-list"], stdout: "", code: 1 }])
})
after(() => rmSync(root, { recursive: true, force: true }))

const inputOf = (command: string, tool = "Bash") => JSON.stringify({ tool_name: tool, tool_input: { command }, cwd: root })

async function reasonOf(input: string, { handle = WORKER, bin = orca } = {}): Promise<string> {
  const { code, stdout } = await inProcess(() => main(() => input), {
    cwd: root,
    env: { ORCH_DIR: root, ORCA: bin.path, ORCA_TERMINAL_HANDLE: handle },
    runner: (argv, opts, refuse) => (argv[0] === bin.path ? evalNodeBin(argv, { cwd: opts.cwd, env: opts.env, input: opts.input }) : repoRunner(argv, opts, refuse)),
  })
  assert.equal(code, 0)
  if (stdout === "") return ""
  const { permissionDecision, permissionDecisionReason } = JSON.parse(stdout).hookSpecificOutput
  assert.equal(permissionDecision, "deny")
  return permissionDecisionReason
}

const FLAGGED = 'for f in ${(f)"$(git ls-files)"}; do echo "$f"; done'

describe("worker 의 zsh 괄호 플래그 확장", () => {
  for (const command of [
    FLAGGED,
    "echo ${(j:,:)names}",
    "print -l ${(@s: :)line}",
    'echo "${(U)name}"',
    `echo "it's \${(U)name}"`,
    "echo $(print -l ${(k)map})",
    'echo "$(print -l ${(k)map})"',
    "echo `print ${(k)map}`",
    'echo "${#${(f)out}}"',
    "echo ${x:-${(U)y}}",
    "x=(a b); y=(${(o)x})",
    "echo a # don't\necho ${(U)x}",
    "cat <<EOF\n${(U)name}\nEOF",
    "cat <<'EOF'\n본문\nEOF\necho ${(U)x}",
    "echo '${(f)x}' ${(U)y}",
    // 큰따옴표 안에 겹친 따옴표보다 앞에 있거나, 겹친 것이 확실히 닫힌 뒤의 확장
    'echo "${(f)"$(git ls-files)"}"',
    'echo "${${(f)"$(git ls-files)"}[1]}"',
    'echo "${x:-$(echo "a")}" ${(U)y}',
    'echo "${x:-a}" "b" ${(U)y}',
    "case $a in a) echo ${(U)x};; esac",
    // 구분자를 인용하지 않은 heredoc 은 끝 표지가 없어도 셸이 끝까지 펼친다
    "cat <<EOF\n${(U)name}",
  ]) {
    test(`막는다: ${command}`, async () => {
      const reason = await reasonOf(inputOf(command))
      assert.match(reason, /while IFS= read -r/)
      assert.match(reason, /파일마다/)
    })
  }

  for (const command of [
    "rg '${(f)x}' skills",
    "git commit -m 'fix: ${(f)x} 를 막는다'",
    `echo "$(rg '\${(f)x}' skills)"`,
    "echo $'${(f)x}'",
    "ls # ${(f)x}",
    "cat <<'EOF'\n${(f)x}\nEOF",
    'cat <<"EOF"\n${(f)x}\nEOF',
    "cat <<\\EOF\n${(f)x}\nEOF",
    "cat <<'EOF'\n끝 표지가 없다\n${(f)x}",
    'echo "\\${(f)x}"',
    "echo \\${(f)x}",
    'x=(a b); echo "${x[@]}" "${#x[@]}"',
    "echo $((1 + (2 * 3))) ${x:-(기본)}",
    "echo ${(",
    `echo "\${x//"'"/}" '\${(f)x}'`,
    `echo "\${x:-"it's"}" '\${(f)x}'`,
    `echo "\${x//'}'/"'"}" '\${(f)x}'`,
    `echo "$(case $a in a) echo '\${(f)x}';; esac)"`,
    `echo "$(echo $(case $a in a) echo b;; esac) '\${(f)x}')"`,
    "cat <<EOF\n$(case $a in a) echo '${(f)x}';; esac)\nEOF",
    // 따옴표를 잘못 읽은 뒤에 heredoc 처럼 보이는 글
    `echo "\${x:-"it's"}" '<<EOF\n\${(f)x}\nEOF\n'`,
  ]) {
    test(`막지 않는다: ${command}`, async () => assert.equal(await reasonOf(inputOf(command)), ""))
  }

  test("사람이 앞에 있는 세션과 worker 인지 확인하지 못한 세션은 막지 않는다", async () => {
    assert.equal(await reasonOf(inputOf(FLAGGED), { handle: "term_coordinator" }), "")
    assert.equal(await reasonOf(inputOf(FLAGGED), { handle: "" }), "")
    assert.equal(await reasonOf(inputOf(FLAGGED), { bin: broken }), "")
  })

  test("걸리는 확장이 없으면 orca 를 부르지 않는다", async () => {
    const calls = orca.calls().length
    await reasonOf(inputOf("echo '${(f)x}'"))
    assert.equal(orca.calls().length, calls)
  })

  test("닫히지 않은 확장이 많아도 시간이 길이의 제곱으로 늘지 않는다", async () => {
    const started = Date.now()
    assert.equal(await reasonOf(inputOf(`echo ${"${(".repeat(66_000)}`)), "")
    assert.ok(Date.now() - started < 2_000, `${Date.now() - started}ms`)
  })

  test("Bash 가 아닌 도구와 읽지 못한 입력은 막지 않는다", async () => {
    for (const input of [inputOf(FLAGGED, "Read"), "not json", "null", ""]) assert.equal(await reasonOf(input), "")
  })
})
