// worker 와 메인 코디네이터 터미널이 Claude 가 저장한 도구 출력을 셸로 읽는 것만 막고, 글로 나온 경로와 저장소 안의 같은 이름 폴더와 사람이 앞에 있는 터미널은 통과시키는지 본다.
// 가짜 orca 는 이 프로세스에서 평가한다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { evalNodeBin } from "../../../modules/testkit/inproc-bin.ts"
import { registerRun } from "../scripts/lib/coordinator/loop.ts"
import type { RunOptions, Runner } from "../scripts/lib/proc.ts"
import { fakeBin, type FakeBin } from "../tests/fixtures/fake-bin.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { repoRunner } from "../tests/helpers/repo-git.ts"
import { main } from "./block-tool-results.ts"

const WORKER = "term_worker"
const MAIN = "term_main"
const SESSION = "projects/-work-repo/0000-session"
let root: string
let home: string
let repo: string
// 설정 폴더의 projects 가 가리키는 실제 폴더
let shared: string
let orca: FakeBin
let broken: FakeBin

const workersOf = (...handles: string[]) => ({
  args: ["worker-list"],
  stdout: JSON.stringify({ ok: true, result: { workers: handles.map((agentTerminalHandle) => ({ agentTerminalHandle, dispatchId: "ctx_test", runId: "run" })), page: {}, scope: { source: "all" } } }),
})
const runsOf = (...runs: [string, string][]) => ({ args: ["run-list"], stdout: JSON.stringify({ ok: true, result: { runs: runs.map(([id, coordinator_handle]) => ({ id, coordinator_handle })) } }) })

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tool-results-")))
  home = join(root, "home")
  repo = join(root, "repo")
  shared = join(root, "shared-history")
  mkdirSync(join(home, ".claude"), { recursive: true })
  mkdirSync(join(shared, "-work-repo/0000-session/tool-results"), { recursive: true })
  symlinkSync(shared, join(home, ".claude/projects"))
  mkdirSync(join(repo, ".git"), { recursive: true })
  orca = fakeBin(root, "fake-orca", [workersOf(WORKER), runsOf(["run_main", MAIN])])
  broken = fakeBin(root, "broken-orca", [
    { args: ["worker-list"], stdout: "", code: 1 },
    { args: ["run-list"], stdout: "", code: 1 },
  ])
})
after(() => rmSync(root, { recursive: true, force: true }))

const inputOf = (command: string, tool = "Bash") => JSON.stringify({ tool_name: tool, tool_input: { command }, cwd: repo })

type Scene = { handle?: string; bin?: FakeBin; env?: Record<string, string | undefined> }

function sceneOf({ handle = WORKER, bin = orca, env = {} }: Scene) {
  const runner = (argv: string[], opts: RunOptions, refuse: Runner) => (argv[0] === bin.path ? evalNodeBin(argv, { cwd: opts.cwd, env: opts.env, input: opts.input }) : repoRunner(argv, opts, refuse))
  return { cwd: repo, env: { HOME: home, CLAUDE_CONFIG_DIR: undefined, CLAUDE_PROJECT_DIR: undefined, ORCH_DIR: undefined, ORCA: bin.path, ORCA_TERMINAL_HANDLE: handle, ...env }, runner }
}

async function reasonOf(input: string, scene: Scene = {}): Promise<string> {
  const { code, stdout } = await inProcess(() => main(() => input), sceneOf(scene))
  assert.equal(code, 0)
  if (stdout === "") return ""
  const { permissionDecision, permissionDecisionReason } = JSON.parse(stdout).hookSpecificOutput
  assert.equal(permissionDecision, "deny")
  return permissionDecisionReason
}

// 명령 속 <설정> 은 설정 폴더, <출력> 은 그 아래 tool-results, <실제> 는 심볼릭 링크를 푼 projects 로 바꾼다
const fill = (command: string) => command.replaceAll("<출력>", `<설정>/${SESSION}/tool-results`).replaceAll("<설정>", join(home, ".claude")).replaceAll("<실제>", shared)

const STUCK = 'D="<출력>"; sed -n \'1,40p\' "$D/abc.txt"'

describe("worker 가 저장된 도구 출력을 셸로 읽는 명령", () => {
  for (const [name, command] of [
    ["폴더를 변수에 넣고 이어 쓴 sed", STUCK],
    ["파일을 변수에 넣은 grep", 'f="<출력>/abc.txt"; grep -n x "$f"'],
    ["경로를 그대로 적은 cat", "cat <출력>/abc.txt"],
    ["물결표로 적은 경로", `head -5 ~/.claude/${SESSION}/tool-results/abc.txt`],
    ["HOME 으로 적은 경로", `tail "\${HOME}/.claude/${SESSION}/tool-results/abc.txt"`],
    ["이어 붙인 변수", 'f=<출력>; f+=/abc.txt; wc -l "$f"'],
    ["export 로 대입한 변수", "export D=<출력>\nls $D"],
    ["폴더 전체 검색", "rg -n x <출력>"],
    ["glob 으로 고른 세션", "grep x <설정>/projects/*/*/tool-results/*.txt"],
    ["표준 입력으로 받은 파일", "wc -l < <출력>/abc.txt"],
    ["반복문에 물린 표준 입력", 'f=<출력>/abc.txt; while read -r l; do echo "$l"; done <"$f"'],
    ["큰따옴표 속 명령 치환", 'echo "$(sed -n 1p <출력>/abc.txt)"'],
    ["sh -c 의 글", 'f=<출력>/abc.txt; bash -c "sed -n 1p $f"'],
    ["파이프의 앞", "cat <출력>/abc.txt | sort"],
    ["이어 쓴 뒤 명령", "git status && timeout 5 jq . <출력>/abc.json"],
    ["옵션에 붙은 경로", "sort --files0-from=<출력>/abc.txt"],
    ["for 의 목록", 'for f in <출력>/*.txt; do head "$f"; done'],
    ["세션 폴더로 옮긴 뒤의 상대 경로", `cd <설정>/${SESSION} && cat tool-results/abc.txt`],
    ["심볼릭 링크를 푼 경로", "cat <실제>/-work-repo/0000-session/tool-results/abc.txt"],
    ["커밋 메시지 파일로 읽는 경로", "git commit -F <출력>/abc.txt"],
    ["heredoc 뒤의 명령", "cat <<'EOF'\n본문\nEOF\ncat <출력>/abc.txt"],
  ]) {
    test(`막는다: ${name}`, async () => {
      const reason = await reasonOf(inputOf(fill(command)))
      assert.match(reason, /Read 도구/)
      assert.match(reason, /offset 과 limit/)
      assert.match(reason, /세션 임시 폴더/)
    })
  }

  for (const [name, command] of [
    ["저장소 안의 이름이 같은 폴더", `cat .claude/${SESSION}/tool-results/abc.txt tool-results/abc.txt`],
    ["저장소 안의 폴더를 넣은 변수", 'D="$PWD/tool-results"; sed -n 1p "$D/abc.txt"'],
    ["다른 값으로 다시 대입한 변수", 'f=<출력>/abc.txt; f=/tmp/abc.txt; cat "$f"'],
    ["저장된 출력이 아닌 대화 기록", `ls <설정>/${SESSION}/subagents # tool-results`],
    ["커밋 메시지", 'git commit -m "fix: <출력>/abc.txt 를 막는다"'],
    ["경로뿐인 커밋 메시지", "git commit -am '<출력>/abc.txt'"],
    ["PR 본문", "gh pr create --title t --body '<출력>/abc.txt'"],
    ["인용한 heredoc 본문", "cat > note.md <<'EOF'\nsed -n 1p <출력>/abc.txt\nEOF"],
    ["echo 의 인자", "echo <출력>/abc.txt; printf '%s\\n' \"<출력>/abc.txt\""],
    ["주석", "ls # cat <출력>/abc.txt"],
    ["작은따옴표 안의 변수", "D=<출력>; rg '$D/abc.txt' docs"],
    ["변수에 넣기만 한 경로", 'D=<출력>; echo "$D"'],
    ["이름만 찾는 검색", "rg -n tool-results skills"],
    ["닫히지 않은 따옴표", "cat '<출력>/abc.txt"],
  ]) {
    test(`막지 않는다: ${name}`, async () => assert.equal(await reasonOf(inputOf(fill(command))), ""))
  }

  test("CLAUDE_CONFIG_DIR 로 옮긴 설정 폴더의 출력도 막는다", async () => {
    const env = { CLAUDE_CONFIG_DIR: join(root, "profile") }
    const command = `cat "$CLAUDE_CONFIG_DIR/${SESSION}/tool-results/abc.txt"`
    assert.match(await reasonOf(inputOf(command), { env }), /Read 도구/)
    assert.match(await reasonOf(inputOf(fill(STUCK)), { env }), /Read 도구/)
  })

  test("사람이 앞에 있는 세션과 worker 인지 확인하지 못한 세션은 막지 않는다", async () => {
    const input = inputOf(fill(STUCK))
    assert.equal(await reasonOf(input, { handle: "term_person" }), "")
    assert.equal(await reasonOf(input, { handle: "" }), "")
    assert.equal(await reasonOf(input, { bin: broken }), "")
  })

  test("걸리는 경로가 없으면 orca 를 부르지 않는다", async () => {
    const calls = orca.calls().length
    await reasonOf(inputOf("rg -n tool-results skills"))
    assert.equal(orca.calls().length, calls)
  })

  test("Bash 가 아닌 도구와 읽지 못한 입력은 막지 않는다", async () => {
    for (const input of [inputOf(fill(STUCK), "Read"), "not json", "null", ""]) assert.equal(await reasonOf(input), "")
  })
})

describe("메인 코디네이터가 저장된 도구 출력을 셸로 읽는 명령", () => {
  test("등록된 Run 의 코디네이터 터미널이면 막고, 다른 터미널이거나 확인하지 못하면 통과시킨다", async () => {
    const input = inputOf(fill(STUCK))
    assert.equal(await reasonOf(input, { handle: MAIN }), "", "등록 전")
    const { code, stderr } = await inProcess(() => (registerRun(repo, "run_main", null, false, MAIN), 0), sceneOf({ handle: MAIN }))
    assert.equal(code, 0, stderr)
    assert.match(await reasonOf(input, { handle: MAIN }), /메인 코디네이터/)
    assert.equal(await reasonOf(input, { handle: "term_person" }), "")
    assert.equal(await reasonOf(input, { handle: MAIN, bin: broken }), "")
  })
})
