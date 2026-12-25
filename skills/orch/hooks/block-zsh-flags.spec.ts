// worker 와 메인 코디네이터 터미널의 zsh 괄호 플래그 확장만 막고, 셸이 펼치지 않는 글과 orch 를 쓰지 않는 세션은 통과시키는지 본다.
// 가짜 orca 는 이 프로세스에서 평가한다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, mock, test } from "node:test"
import { evalNodeBin } from "../../../modules/testkit/inproc-bin.ts"
import type { RunOptions, RunResult, Runner } from "../scripts/lib/proc.ts"
import { registerRun } from "../scripts/lib/coordinator/loop.ts"
import { fakeBin, type FakeBin } from "../tests/fixtures/fake-bin.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { repoRunner } from "../tests/helpers/repo-git.ts"
import { main } from "./block-zsh-flags.ts"

const WORKER = "term_worker"
let root: string
let orca: FakeBin
let broken: FakeBin
before(() => {
  // macOS 의 임시 폴더는 심볼릭 링크다. 풀지 않으면 orca 가 답한 터미널의 폴더가 작업 폴더와 달라 보인다
  root = realpathSync(mkdtempSync(join(tmpdir(), "zsh-flags-")))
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

  test("orch 를 쓰지 않는 세션과 worker 인지 확인하지 못한 세션은 막지 않는다", async () => {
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

describe("메인 코디네이터 터미널의 zsh 괄호 플래그 확장", () => {
  const MAIN = "term_main"
  const listOf = (...runs: [string, string][]) => [
    { args: ["worker-list"], stdout: JSON.stringify({ ok: true, result: { workers: [], page: {}, scope: { source: "all" } } }) },
    { args: ["run-list"], stdout: JSON.stringify({ ok: true, result: { runs: runs.map(([id, coordinator_handle]) => ({ id, coordinator_handle })) } }) },
  ]
  let count = 0

  // 등록 하나가 든 저장소와, 그 저장소를 보는 가짜 orca
  async function scene(registered: string | null, rules = listOf(["run_main", MAIN])) {
    const repo = join(root, `repo-${count++}`)
    mkdirSync(join(repo, ".git"), { recursive: true })
    const bin = fakeBin(repo, "orca", rules)
    const runner = (argv: string[], opts: RunOptions, refuse: Runner) =>
      argv[0] === bin.path ? evalNodeBin(argv, { cwd: opts.cwd, env: opts.env, input: opts.input }) : repoRunner(argv, opts, refuse)
    const env = { ORCH_DIR: undefined, CLAUDE_PROJECT_DIR: undefined, ORCA: bin.path, ORCA_TERMINAL_HANDLE: MAIN }
    if (registered !== null) {
      const { code, stderr } = await inProcess(() => (registerRun(repo, "run_main", null, false, registered), 0), { cwd: repo, env, runner })
      assert.equal(code, 0, stderr)
    }
    const deny = async (cwd = repo, extra: Record<string, string> = {}, command = FLAGGED) => {
      const input = JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd })
      const { code, stdout } = await inProcess(() => main(() => input), { cwd, env: { ...env, ...extra }, runner })
      assert.equal(code, 0)
      return stdout === "" ? "" : String(JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason)
    }
    return { repo, bin, deny }
  }

  test("등록과 orca 가 모두 이 터미널을 코디네이터라고 하면 worker 를 묻지 않고 막는다", async () => {
    const { bin, deny } = await scene(MAIN)
    const reason = await deny()
    assert.match(reason, /메인 코디네이터/)
    assert.match(reason, /while IFS= read -r/)
    assert.ok(!bin.calls().some((call) => call.argv.includes("worker-list")))
  })

  test("등록이 옛 터미널이어도 orca 가 그 Run 의 코디네이터라고 하면 막는다", async () => {
    const { bin, deny } = await scene("term_old")
    assert.match(await deny(), /메인 코디네이터/)
    // 실제 Orca 의 run-list 는 --from 을 받지 않는다
    const listed = bin
      .calls()
      .map((call) => call.argv)
      .filter((args) => args.includes("run-list"))
    assert.ok(listed.length > 0 && listed.every((args) => !args.includes("--from")))
  })

  test("코디네이터 조회가 거절되면 살아 있는 터미널이 있어도 Run 을 옮기거나 다시 묻지 않고 통과시킨다", async () => {
    const { repo, bin, deny } = await scene(MAIN)
    bin.setRules([
      { args: ["worker-list"], stdout: JSON.stringify({ ok: true, result: { workers: [], page: {}, scope: { source: "all" } } }) },
      { args: ["run-list"], stdout: JSON.stringify({ ok: false, error: { code: "no_active_sender_terminal", message: "stale" } }), code: 1 },
      { args: ["terminal", "list"], stdout: JSON.stringify({ ok: true, result: { terminals: [{ handle: "term_live", connected: true, worktreePath: repo }] } }) },
    ])
    assert.equal(await deny(), "")
    const verbs = bin.calls().map((call) => call.argv[1])
    assert.equal(verbs.filter((verb) => verb === "run-list").length, 1)
    assert.ok(!verbs.includes("run-use"), verbs.join(", "))
  })

  test("다른 폴더로 옮겨 가도 세션을 띄운 저장소의 메인이면 막는다", async () => {
    const { repo, deny } = await scene(MAIN)
    const elsewhere = join(root, "elsewhere")
    mkdirSync(elsewhere, { recursive: true })
    assert.match(await deny(elsewhere, { CLAUDE_PROJECT_DIR: repo }), /메인 코디네이터/)
  })

  test("등록된 Run 이 없으면 run-list 를 묻지 않고 통과시킨다", async () => {
    const { bin, deny } = await scene(null)
    assert.equal(await deny(), "")
    assert.ok(!bin.calls().some((call) => call.argv.includes("run-list")))
  })

  test("등록된 Run 의 코디네이터가 다른 터미널이면 통과시킨다", async () => {
    const { deny } = await scene("term_other", listOf(["run_main", "term_other"], ["run_unregistered", MAIN]))
    assert.equal(await deny(), "")
  })

  test("등록은 이 터미널이어도 orca 가 다른 터미널을 코디네이터라고 하면 통과시킨다", async () => {
    const { repo, deny } = await scene(MAIN, listOf(["run_main", "term_new"]))
    assert.equal(await deny(), "")
    const other = join(root, "other-session")
    mkdirSync(other, { recursive: true })
    assert.equal(await deny(repo, { CLAUDE_PROJECT_DIR: other }), "")
  })

  test("등록은 이 터미널이어도 orca 에 그 Run 이 없으면 통과시킨다", async () => {
    const { repo, deny } = await scene(MAIN, listOf())
    assert.equal(await deny(), "")
    const other = join(root, "other-session")
    mkdirSync(other, { recursive: true })
    assert.equal(await deny(repo, { CLAUDE_PROJECT_DIR: other }), "")
  })

  for (const registered of [MAIN, "term_old"]) {
    test(`코디네이터를 확인하지 못하면 통과시킨다: 등록 ${registered}`, async () => {
      const { deny } = await scene(registered, [
        { args: ["worker-list"], stdout: "", code: 1 },
        { args: ["run-list"], stdout: "", code: 1 },
      ])
      assert.equal(await deny(), "")
    })
  }

  test("메인 터미널이어도 걸리는 확장이 없으면 orca 를 부르지 않는다", async () => {
    const { bin, deny } = await scene(MAIN)
    assert.equal(await deny(undefined, {}, "git status && echo '${(f)x}'"), "")
    assert.equal(bin.calls().length, 0)
  })
})

// TERM 을 무시하는 프로그램은 KILL 로 끊어야만 시간 제한에 끝난다. 실제 실행에서 그 신호를 정하는 값(run 은 killSignal, runAsync 는 group)을 본다.
describe("부른 프로그램이 TERM 을 무시할 때", () => {
  const HANDLE = "term_stubborn"
  const KILLED: RunResult = { code: 124, stdout: "", stderr: "", timedOut: true }
  const REJECTED: RunResult = { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "consumer_fenced", message: "다른 터미널이 읽는다" } }), stderr: "", timedOut: false }
  let count = 0

  // answer 가 답하지 않은 orca 호출은 끝나지 않는 프로그램이다. KILL 이 아닌 방법으로 끊으려 하면 waited 에 남는다
  async function hang(registered: string | null, answer: (argv: string[]) => RunResult | null = () => null) {
    const repo = join(root, `stubborn-${count++}`)
    mkdirSync(join(repo, ".git"), { recursive: true })
    const env = { ORCH_DIR: undefined, CLAUDE_PROJECT_DIR: undefined, ORCA: "/stubborn/orca", ORCA_TERMINAL_HANDLE: HANDLE }
    const calls: { argv: string[]; timeoutMs: number | undefined }[] = []
    const waited: string[] = []
    const stubborn = (argv: string[], opts: RunOptions, kills: boolean): RunResult => {
      calls.push({ argv, timeoutMs: opts.timeoutMs })
      const quick = answer(argv)
      if (quick) return quick
      if (!kills || !opts.timeoutMs) waited.push(argv.slice(1, 3).join(" "))
      return KILLED
    }
    const runner = (argv: string[], opts: RunOptions, refuse: Runner) => (argv[0] === env.ORCA ? stubborn(argv, opts, opts.killSignal === "SIGKILL") : repoRunner(argv, opts, refuse))
    const asyncRunner = async (argv: string[], opts: RunOptions, sync: Runner) => (argv[0] === env.ORCA ? stubborn(argv, opts, opts.group === true) : sync(argv, opts))
    if (registered !== null) {
      const { code, stderr } = await inProcess(() => (registerRun(repo, "run_main", null, false, registered), 0), { cwd: repo, env, runner })
      assert.equal(code, 0, stderr)
    }
    const input = JSON.stringify({ tool_name: "Bash", tool_input: { command: FLAGGED }, cwd: repo })
    const { code, stdout } = await inProcess(() => main(() => input), { cwd: repo, env, runner, asyncRunner })
    assert.equal(code, 0)
    assert.ok(calls.length > 0)
    for (const { timeoutMs } of calls) assert.ok(timeoutMs !== undefined && timeoutMs > 0 && timeoutMs <= 7_000, `${timeoutMs}ms`)
    return { stdout, waited, asked: calls.map(({ argv }) => argv.slice(1, 3).join(" ")) }
  }

  test("worker 조회를 KILL 로 끊고 통과시킨다", async () => {
    assert.deepEqual(await hang(null), { stdout: "", waited: [], asked: ["orchestration worker-list"] })
  })

  test("남은 시간을 읽는 사이 시계가 넘어가도 Run 목록 조회를 KILL 로 끊고 통과시킨다", async () => {
    const now = Date.now
    let ticks = 0
    // 부를 때마다 1ms 씩 더 간다. 따로 계산한 남은 시간이 공유 한도보다 짧아지는 경우다
    const clock = mock.method(Date, "now", () => now() + ticks++)
    try {
      const { stdout, waited, asked } = await hang(HANDLE)
      assert.deepEqual({ stdout, waited }, { stdout: "", waited: [] })
      assert.ok(asked.includes("orchestration run-list"))
    } finally {
      clock.mock.restore()
    }
  })

  test("거절된 조회 뒤의 터미널 목록처럼 더 짧은 제한을 가진 호출도 KILL 로 끊는다", async () => {
    const { stdout, waited, asked } = await hang(HANDLE, (argv) => (argv.includes("run-list") ? REJECTED : null))
    assert.deepEqual({ stdout, waited }, { stdout: "", waited: [] })
    assert.ok(asked.includes("terminal list"))
  })
})
