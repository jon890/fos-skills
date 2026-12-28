// Bash 훅의 진입점(bash-gate.ts)이 규칙을 따로 등록했을 때와 같은 결과를 내는지 본다.
//
// 옛 방식은 모든 규칙의 main 을 차례로 부른 결과이고, 새 방식은 gate 가 사전 확인으로 고른 규칙만 부른 결과다.
// 자식 프로세스는 띄우지 않는다. gate 의 run 자리에 규칙의 main 을 이 프로세스에서 부르는 함수를 넣는다.
// 가짜 orca 는 이 터미널을 worker 로 답하고, GitHub 은 열린 PR 42 를 가진 메모리 모델이다.

import assert from "node:assert/strict"
import type { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { evalNodeBin } from "../../../modules/testkit/inproc-bin.ts"
import { withProbe } from "../scripts/lib/distribution/multi-mac-policy.ts"
import { withGitHub } from "../scripts/lib/github/port.ts"
import { codexWeekly } from "../tests/fixtures/codex-cap.ts"
import { fakeBin, type FakeBin } from "../tests/fixtures/fake-bin.ts"
import { memoryOf } from "../tests/fixtures/github-spec.ts"
import { makeFixture, probeOf, type Fixture } from "../tests/fixtures/multi-mac.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { repoRunner } from "../tests/helpers/repo-git.ts"
import { gate, RULE_LIMIT_MS, type RuleResult, type RunRule, spawnRule } from "./bash-gate.ts"
import { main as approvalPress } from "./block-approval-press.ts"
import { main as backgroundWait } from "./block-background-wait.ts"
import { main as brokenCommitSubject } from "./block-broken-commit-subject.ts"
import { hookOutput as crossMac } from "./block-cross-mac.ts"
import { main as directMerge } from "./block-direct-merge.ts"
import { main as ghPoll } from "./block-gh-poll.ts"
import { main as gitAfterCd } from "./block-git-after-cd.ts"
import { main as killByName } from "./block-kill-by-name.ts"
import { main as reviewCapComment } from "./block-review-cap-comment.ts"
import { main as sharedPrBody } from "./block-shared-pr-body.ts"
import { main as toolResults } from "./block-tool-results.ts"
import { main as unapproved } from "./block-unapproved.ts"
import { main as unqueuedHeavy } from "./block-unqueued-heavy.ts"
import { main as workerDone } from "./block-worker-done.ts"
import { main as workerTerminalSend } from "./block-worker-terminal-send.ts"
import { main as worktreePath } from "./block-worktree-path.ts"
import { main as codexExec } from "./block-codex-exec.ts"
import { main as codexWake } from "./block-codex-wake.ts"
import { main as zshFlags } from "./block-zsh-flags.ts"
import { BASH_RULES, matchingRules, type BashRule } from "./lib/bash-rules.ts"
import { main as requireSpecLine } from "./require-spec-line.ts"

const HANDLE = "term_worker"
const DISPATCH = "ctx_test"

const MAINS: Record<string, (readInput: () => string) => number | Promise<number>> = {
  "block-cross-mac.ts": (readInput) => {
    process.stdout.write(crossMac(readInput()))
    return 0
  },
  "block-shared-pr-body.ts": sharedPrBody,
  "block-background-wait.ts": backgroundWait,
  "block-git-after-cd.ts": gitAfterCd,
  // 미전송 커밋의 제목은 늘 깨져 있다고 답한다
  "block-broken-commit-subject.ts": (readInput) => brokenCommitSubject(readInput, () => ({ code: 0, stdout: "abc\0python3 fix.py\0" })),
  "block-worker-terminal-send.ts": workerTerminalSend,
  "block-worker-done.ts": workerDone,
  "block-approval-press.ts": approvalPress,
  "require-spec-line.ts": requireSpecLine,
  "block-review-cap-comment.ts": reviewCapComment,
  "block-worktree-path.ts": worktreePath,
  "block-direct-merge.ts": directMerge,
  "block-unqueued-heavy.ts": unqueuedHeavy,
  "block-kill-by-name.ts": killByName,
  "block-zsh-flags.ts": zshFlags,
  "block-tool-results.ts": toolResults,
  "block-gh-poll.ts": ghPoll,
  "block-codex-exec.ts": codexExec,
  "block-codex-wake.ts": codexWake,
  "block-unapproved.ts": unapproved,
}

// 규칙마다 걸리는 명령과, 비슷하지만 걸리지 않는 명령
const CASES: Record<string, { deny: string[]; pass: string[] }> = {
  "block-cross-mac.ts": {
    deny: [
      "orca terminal list --environment peer-mac --json",
      "ssh me@100.64.0.9 ls",
      "timeout 5 curl http://100.64.0.9/",
      "2>&1ssh me@100.64.0.9 ls",
      '"$ORCA" terminal list --on peer-mac',
      "bash -c 'orca terminal list --on peer-mac'",
      '"$ORCA" terminal list --on2>&1 peer-mac',
      "echo $(ssh me@100.64.0.9 $(sshx",
      "echo $(CLAUDE_CODE_SESSION_ID=x; $X a --onx",
      "export ORCH_MULTI_MAC_POLICY=/tmp/x",
      "CLAUDE_CODE_SESSION_ID=x",
      "read ORCH_SESSION_CWD",
      "echo $(echo $(echo $(echo $(echo $(echo $(echo a))))))",
      "cat <<EOF\n$(ssh me@100.64.0.9 ls)\nEOF",
    ],
    pass: ["orca terminal list --json", "ssh build.example ls", "echo 'ssh me@100.64.0.9'", "echo $(date) $(pwd)"],
  },
  "block-shared-pr-body.ts": {
    deny: ["gh pr create --title t --body-file /tmp/body.md", "gh pr edit 3 -F /tmp/body.md", "gh -R o/r pr new -dF/tmp/body.md"],
    pass: ["gh pr create --body-file docs/body.md", "gh pr view 3"],
  },
  "block-background-wait.ts": {
    deny: ["orca orchestration check --wait &", "nohup orca orchestration check --run r --wait", "(orca orchestration check --wait > out.txt) &"],
    pass: ["orca orchestration check --wait", "orca orchestration check &", "sleep 3 & wait", "orch wait &"],
  },
  "block-git-after-cd.ts": {
    deny: ["cd /x; git push", "pushd /x\ngit -c a=b commit -m x", "(cd /x; git reset --hard)", "time cd /x; git push", "if ! cd /x; then git push; fi", "case $x in a) cd /x; git push;; esac"],
    pass: ["cd /x && git push origin main:main --mirror", "cd /x; git status"],
  },
  "block-broken-commit-subject.ts": {
    deny: ["git commit -m 'a\\n\\nb'", "git push", "git -c a=b commit -m 'python3 fix.py'"],
    pass: ["git commit -m '제목을 고친다'", "git log --oneline"],
  },
  "block-worker-terminal-send.ts": {
    deny: [
      `orca terminal send --terminal ${HANDLE} --text hi`,
      'orca terminal send --terminal "$T" --enter',
      "orca terminal send --text hi",
      "$ORCA terminal send --text hi",
      `"or"ca 'terminal' send --text hi`,
    ],
    pass: ["echo 'orca terminal send --text hi'", "orca terminal list"],
  },
  "block-worker-done.ts": {
    deny: ["orca orchestration send --type worker_done --body x", `/opt/bin/orca orchestration send --type="worker_done" --dispatch-id ${DISPATCH}`],
    pass: ["orca orchestration send --type worker_done --outcome failed", "orca orchestration send --type status"],
  },
  "block-approval-press.ts": {
    deny: ["node bin/approvals.ts press", "cd /x && node \"$ROOT/approvals.ts\" --repo a 'press'"],
    pass: ["node bin/approvals.ts where", "grep press lib/board/approvals.ts"],
  },
  "require-spec-line.ts": {
    deny: ["orca orchestration worker-start --spec '고쳐라'", "orca orchestration worker-start --task task_1"],
    pass: ['orca orchestration worker-start --spec "$LINE"', "echo worker-start --task"],
  },
  "block-review-cap-comment.ts": {
    deny: [
      "gh pr comment 12 --body '<!-- orch-review-cap-confirm: x -->'",
      "gh api repos/o/r/issues/12/comments -f body='<!-- orch-review-cap-confirm: x -->'",
      "gh api -XPOST repos/o/r/pulls/12/comments -fbody='<!-- orch-review-cap-confirm: x -->'",
    ],
    pass: ["gh pr comment 12 --body '고쳤다'", "gh api repos/o/r/issues/12/comments"],
  },
  "block-worktree-path.ts": {
    deny: ["git worktree add ../elsewhere", "A=add; git worktree $A ../elsewhere", "git worktree move a ../elsewhere"],
    pass: ["git worktree list", "echo git worktree add ../elsewhere"],
  },
  "block-direct-merge.ts": {
    deny: ["gh pr merge 12 --merge", "if true; then /opt/bin/gh pr merge; fi"],
    pass: ["gh pr merge --help", "echo gh pr merge 12"],
  },
  // 무엇이 걸리는지는 아래 before 가 쓰는 설정이 정한다
  "block-unqueued-heavy.ts": {
    deny: ["./heavy-check all", "cd backend && ./heavy-check all", "bash -c './heavy-check all'", "PATH=/x ./heavy-check all"],
    pass: ["orch slot heavy -- ./heavy-check all", "./heavy-check --version", "grep heavy-check a.txt"],
  },
  "block-kill-by-name.ts": {
    deny: ["pkill -f vitest -n", "killall node", "cd /x && /usr/bin/pkill node", "bash -c 'pkill -f vitest'"],
    pass: ["rg pkill", "pgrep -f vitest", "echo 'pkill node'", "kill 1234"],
  },
  "block-zsh-flags.ts": {
    deny: ['for f in ${(f)"$(git ls-files)"}; do echo "$f"; done', 'echo "${(j:,:)names}"'],
    pass: ["echo '${(f)x}'", 'x=(a b); echo "${x[@]}" $((1 + 2))'],
  },
  "block-tool-results.ts": {
    deny: ['D="$HOME/.claude/projects/-repo/session/tool-results"; sed -n 1,40p "$D/abc.txt"', "grep -n x ~/.claude/projects/-repo/session/tool-results/abc.txt"],
    pass: ["cat .claude/projects/-repo/session/tool-results/abc.txt", "echo ~/.claude/projects/-repo/session/tool-results/abc.txt"],
  },
  "block-gh-poll.ts": {
    deny: [
      'for i in $(seq 1 180); do gh api "repos/o/r/commits/$H/check-runs" | grep -q x && break; sleep 15; done',
      'until [ "$(gh pr checks 27 | wc -l)" = 0 ]; do sleep 45; done',
      "while true; do gh run list; sleep 5; done",
      "gh pr checks 27 --watch",
      "gh run watch 5 --interval 30",
    ],
    pass: ["while true; do gh pr view 27; sleep 120; done", "until [ -f done ]; do sleep 5; done; gh pr view 27", "gh pr checks 27 --watch --interval 120", "echo 'gh run watch 5'"],
  },
  // 상한에 이른 사용량은 아래 before 가 놓는다
  "block-codex-exec.ts": {
    deny: ["codex exec 'diff 를 리뷰해라'", "cd /x && codex review --base main", "bash -c 'codex exec hi'"],
    pass: ["codex login status", "codex --version", "echo codex exec", "rg 'codex exec' docs"],
  },
  "block-codex-wake.ts": {
    deny: [`orca orchestration send --to dispatch:${DISPATCH} --body hi`, "cd /x && $ORCA orchestration reply --id msg_q --body hi"],
    pass: ["orca orchestration send --to run:r --body hi", "orca orchestration reply --id msg_other --body hi", "echo orca orchestration send --to dispatch:x"],
  },
  // 어떤 명령인지는 아래 before 가 쓰는 설정이 정한다. 이 터미널은 worker 라 승인이 있어도 막힌다
  "block-unapproved.ts": {
    deny: ["chat send --room 1 --text hi", "cd /x && chat send --room 1", "A=1 cloud deploy run api", "bash -c 'chat send --room 1'"],
    pass: ["chat list", "chat send --room 1 --dry-run", "echo 'chat send --room 1'", "cloud deploy status"],
  },
}

let fx: Fixture
let orca: FakeBin
let machine: { ORCH_MACHINE_DIR: string; ORCH_MACHINE_CONFIG: string }
before(() => {
  fx = makeFixture()
  mkdirSync(join(fx.repo, ".git"))
  const orch = join(fx.repo, ".orch")
  const spec = join(orch, "spec.md")
  mkdirSync(orch, { recursive: true })
  writeFileSync(join(orch, "config.json"), JSON.stringify({ heavy: { require_slot: ["^\\./heavy-check(\\s|$)"], light: ["--version$"] }, approval: { commands: ["chat send", "cloud deploy run"] } }))
  writeFileSync(spec, "허락: PR 을 연다.")
  const launches = join(orch, "state", "launched-workers")
  mkdirSync(launches, { recursive: true })
  const launch = { dispatch: DISPATCH, task: "task_test", terminal: HANDLE, branch: "fix/worker", spec, worktree: fx.repo }
  writeFileSync(join(launches, `${DISPATCH}.json`), JSON.stringify(launch))
  const listed = { ok: true, result: { workers: [{ agentTerminalHandle: HANDLE, dispatchId: DISPATCH, runId: "run" }], page: {}, scope: { source: "all" } } }
  machine = { ORCH_MACHINE_DIR: join(fx.root, "machine"), ORCH_MACHINE_CONFIG: join(fx.root, "machine.json") }
  codexWeekly(machine)
  orca = fakeBin(fx.root, "fake-orca", [
    { args: ["worker-list"], stdout: JSON.stringify(listed) },
    { args: ["worker-show"], stdout: JSON.stringify({ ok: true, result: { dispatch: { id: DISPATCH }, worker: { startOptions: { agent: "codex" } } } }) },
    { args: ["inbox"], stdout: JSON.stringify({ ok: true, result: { messages: [{ id: "msg_q", from_handle: `dispatch:${DISPATCH}` }] } }) },
  ])
})
after(() => rmSync(fx.root, { recursive: true, force: true }))

const inputOf = (command: string) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: fx.repo })

// 규칙 하나를 이 프로세스에서 부른다. gate 의 자식 실행 자리에 넣는다
const callRule: RunRule = async (file, input) => {
  const memory = memoryOf({ state: { prs: { 42: { state: "OPEN", headRefName: "fix/worker", isCrossRepository: false } } } })
  const done = await inProcess(() => withProbe(probeOf(fx), () => withGitHub(memory, () => MAINS[file](() => input))), {
    cwd: fx.repo,
    env: { ...fx.env, ...machine, ORCH_DIR: join(fx.repo, ".orch"), ORCA: orca.path, ORCA_TERMINAL_HANDLE: HANDLE },
    runner: (argv, opts, refuse) => (argv[0] === orca.path ? evalNodeBin(argv, { cwd: opts.cwd, env: opts.env, input: opts.input }) : repoRunner(argv, opts, refuse)),
  })
  return { code: done.code, stdout: done.stdout, stderr: done.stderr }
}

const reasonOf = (stdout: string): string => JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason
const denyText = (reason: string) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }) + "\n"

// 훅을 따로 등록했을 때의 결과. 규칙을 고르지 않고 모두 부른다
async function separately(input: string): Promise<{ file: string; result: RuleResult }[]> {
  const out: { file: string; result: RuleResult }[] = []
  for (const { file } of BASH_RULES) out.push({ file, result: await callRule(file, input, new AbortController().signal) })
  return out
}

describe("bash-gate 의 판정", () => {
  for (const { file } of BASH_RULES) {
    test(`${file}: 걸리는 명령과 걸리지 않는 명령의 판정, 안내 글, 종료 코드가 따로 부를 때와 같다`, async () => {
      const { deny, pass } = CASES[file]
      for (const command of [...deny, ...pass]) {
        const old = await separately(inputOf(command))
        const denied = old.filter(({ result }) => result.stdout !== "")
        assert.equal(
          denied.some((one) => one.file === file),
          deny.includes(command),
          `${file} 의 판정: ${command}`,
        )
        const got = await gate(inputOf(command), { run: callRule })
        assert.equal(got.code, 0, command)
        assert.deepEqual(
          old.map(({ result }) => result.code),
          old.map(() => 0),
          command,
        )
        if (denied.length <= 1) assert.equal(got.stdout, denied[0]?.result.stdout ?? "", command)
        else assert.equal(reasonOf(got.stdout), denied.map(({ result }) => reasonOf(result.stdout)).join("\n\n"), command)
      }
    })
  }

  test("두 규칙이 함께 걸리면 거절 하나에 두 안내 글을 규칙 순서대로 담는다", async () => {
    const got = await gate(inputOf("cd /x; git commit -m 'a\\n\\nb'"), { run: callRule })
    assert.match(reasonOf(got.stdout), /^orch: `cd X;`[^]*\n\norch: 커밋 제목에/)
  })

  test("특수 공백이 따옴표 밖에 있어도 다른 규칙의 거절을 낸다", async () => {
    for (const space of ["\u00a0", "\u202f", "\u3000"])
      for (const command of [`gh pr merge 5 --squash; sleep 5; for f in a; do echo${space}$f; done`, `cd . && echo a${space}b; gh pr merge 5`]) {
        const got = await gate(inputOf(command), { run: callRule })
        assert.match(reasonOf(got.stdout), /orch queue merge/, command)
      }
  })

  test("평소 명령은 어떤 규칙도 띄우지 않는다", () => {
    for (const command of [
      "ls",
      "git status",
      "git log --oneline -3",
      "cat a | sort",
      "npm test",
      "gh pr view 3",
      "sed -n 1,3p src/sync.ts",
      'x=(a b); echo "${x[@]}" $((1 + 2))',
      "gh run list",
      "for p in 1 2; do gh pr view $p; done",
      "until [ -f done ]; do sleep 5; done; gh pr view 27",
      "while true; do gh pr view 27; sleep 120; done",
      "gh pr checks 27 --watch --interval 120",
      "gh pr create --title 'feat: watch mode' --body x",
    ]) {
      assert.deepEqual(matchingRules(inputOf(command)), [], command)
    }
  })
})

describe("bash-gate 의 사전 확인", () => {
  // 셸이 같은 명령으로 읽는 꼴로 낱말을 하나씩 바꾼다
  function* variants(command: string): Generator<string> {
    yield `true; ${command}`
    yield `echo 'a; b' "c" &&\n${command}`
    yield `cat <<'EOF'\n본문 "\nEOF\n${command}`
    yield `(${command})`
    yield command.replaceAll(" ", " \\\n")
    for (const word of command.matchAll(/[A-Za-z][\w-]{1,}/g)) {
      const [head, tail] = [command.slice(0, word.index), command.slice(word.index + word[0].length)]
      const [first, rest] = [word[0][0], word[0].slice(1)]
      for (const changed of [`${first}"${rest}"`, `'${first}'${rest}`, `"${word[0]}"`, `$'${word[0]}'`, `${first}\\${rest}`, `${first}\\\n${rest}`]) yield head + changed + tail
    }
  }

  for (const rule of BASH_RULES) {
    test(`${rule.file}: 따옴표, 줄바꿈, 이어 쓴 명령에서 규칙이 거절할 것을 빠뜨리지 않는다`, async () => {
      for (const command of CASES[rule.file].deny) {
        assert.equal(matchingRules(inputOf(command), [rule]).length, 1, command)
        for (const variant of variants(command)) {
          if (matchingRules(inputOf(variant), [rule]).length === 1) continue
          const { stdout } = await callRule(rule.file, inputOf(variant), new AbortController().signal)
          assert.equal(stdout, "", `규칙은 거절하는데 사전 확인이 뺐다: ${variant}`)
        }
      }
      // 사전 확인이 늘 참이면 이 검사는 아무것도 보지 않는다
      assert.equal(matchingRules(inputOf("ls"), [rule]).length, 0)
    })
  }

  test("Bash 명령을 읽지 못한 입력과 아주 긴 명령은 모든 규칙에 넘긴다", () => {
    for (const input of [
      "",
      "not json",
      "null",
      JSON.stringify({ tool_name: "exec_command", tool_input: "ls" }),
      JSON.stringify({ tool_name: "Bash", tool_input: { cmd: "ls" } }),
      inputOf("a".repeat(200_001)),
    ]) {
      assert.equal(matchingRules(input).length, BASH_RULES.length, input.slice(0, 40))
    }
  })
})

// 되풀이하면 규칙이 끝나지 않거나 던지던 글. 시간이 길이의 제곱으로 늘거나 겹마다 두 배가 됐다.
// unit 이 두 칸이면 앞뒤로 겹친다. count 가 없으면 19만 자가 될 때까지 되풀이한다. 20만 자를 넘으면 사전 확인이 읽지 않고 모든 규칙에 넘긴다
// around 은 되풀이한 글의 앞뒤에 한 번씩 붙인다
type Long = { unit: string | [string, string]; count?: number; around?: [string, string] } | { each: (i: number) => string; count: number }
const of = (...units: (string | [string, string])[]): Long[] => units.map((unit) => ({ unit }))
const NESTED: Long[] = [...of(["$(", ")"], ["( ", " )"]), { unit: ['sh -c "$(', ')"'], count: 40 }]
const LONG: Record<string, Long[]> = {
  "block-cross-mac.ts": [
    ...of("1", "(", "{", "((", ["} ", " "], "$(cat <<A\n"),
    { each: (i) => (i === 0 ? "nc -" : "N"), count: 190_000 },
    { each: (i) => (i === 0 ? "nc -" : "N5"), count: 95_000 },
    { each: (i) => (i === 0 ? "scp a" : "$"), count: 190_000 },
    // 줄 끝까지 읽는 정규식은 뒤에 줄바꿈이 있으면 글자마다 다시 읽는다
    ...["curl --resolve 'a:1:", "curl '", "nc '", "ssh '"].map((head): Long => ({ unit: "%", around: [head, "\nx'"] })),
  ],
  "block-shared-pr-body.ts": [...of("1"), { each: (i) => (i === 0 ? "gh " : "-R=a "), count: 40 }],
  "block-background-wait.ts": [...of("1", '\\"'), { unit: "orchestration check ", count: 30_000 }],
  "block-git-after-cd.ts": [...of("1", "`", "{ ", "if ", "git -c ", "(a);", ["(a ", ")"]), { unit: "case a in ", count: 60_000 }],
  "block-broken-commit-subject.ts": of("1", "cd a;", "cd a && "),
  "block-worker-terminal-send.ts": of("1"),
  "block-worker-done.ts": of("1"),
  "block-approval-press.ts": [...of("1"), { unit: "node ", count: 160_000 }],
  "require-spec-line.ts": of("1", ")", "(("),
  "block-review-cap-comment.ts": of("1", ";", "a;", "cd a;"),
  "block-worktree-path.ts": of("x=$x$x;", "for i in 1; do ", "cd a;", "cd $x;", "cd -;"),
  "block-codex-wake.ts": [...NESTED, ...of("{ ", "env ")],
  "block-codex-exec.ts": [...NESTED, ...of("{ ", "env ")],
  "block-direct-merge.ts": [...of("1", ")", "((", "( ", "cd a;"), { each: (i) => `cd d${i};`, count: 40 }],
  "block-unqueued-heavy.ts": [...NESTED, ...of("{ ", ["${x:-", "}"], "env --watch ")],
  "block-unapproved.ts": [...NESTED, ...of("{ ", "env ", "cd .;", "function f { ", "chat list;", "chat --a b ", "chat send --room 1;"), { each: () => "bash -c 'chat list';", count: 9_000 }],
  // 백틱이 섞이면 바깥에서 읽은 명령 치환을 `sh -c` 의 글에서 다시 읽는다. 답을 기억하지 않으면 겹마다 두 배가 된다
  "block-kill-by-name.ts": [...NESTED, { unit: ['sh -c "$(echo `ls`; ', ')"'], count: 24 }, ...of("| a", "! ", "env ", "nohup ", "function f { ")],
  "block-tool-results.ts": [...NESTED, ...of("x=$x$x;", "{ "), { unit: ['x="$(sh -c "$(', ')")"'], count: 40 }],
  // 같은 조회를 하나씩 따로 적으면 뒤의 둘이 겹마다 는다
  "block-gh-poll.ts": [
    ...NESTED,
    ...of("if ", "fi ", "{ "),
    { unit: ['while a; do sh -c "$(gh pr view 3; ', ')"; done'], count: 24 },
    { unit: ["while a; do gh pr view 3; ", "; break 9999; done"], count: 2_400 },
  ],
}

describe("긴 명령에서 규칙이 끝나는 시간", () => {
  const LENGTH = 190_000
  // 고친 뒤에는 거의 모두 1초 안에 끝난다. 느린 CI 에서도 흔들리지 않게 규칙의 제한 시간(RULE_LIMIT_MS)의 절반으로 둔다
  const LIMIT_MS = RULE_LIMIT_MS / 2

  const repeated = (long: Long, count = long.count): string => {
    if ("each" in long) return Array.from({ length: count ?? 0 }, (_, i) => long.each(i)).join("")
    const [head, tail] = typeof long.unit === "string" ? [long.unit, ""] : long.unit
    const times = count ?? Math.floor(LENGTH / (head.length + tail.length))
    const [before, after] = long.around ?? ["", ""]
    return `${before}${head.repeat(times)}${tail === "" ? "" : "x"}${tail.repeat(times)}${after}`
  }

  for (const [file, longs] of Object.entries(LONG))
    for (const long of longs)
      test(`${file}: ${JSON.stringify("each" in long ? long.each(1) : (long.around?.join(String(long.unit)) ?? long.unit))} 을 되풀이해도 제한 시간 안에 짧을 때와 같은 판정을 낸다`, async () => {
        const { deny, pass } = CASES[file]
        let took = 0
        for (const place of [(text: string) => `${pass[0]}; ${text}`, (text: string) => `${text}\n${deny[0]}`]) {
          const ask = async (count?: number) => (await callRule(file, inputOf(place(repeated(long, count))), new AbortController().signal)).stdout !== ""
          const short = await ask(10)
          const started = performance.now()
          assert.equal(await ask(), short)
          took += performance.now() - started
        }
        assert.ok(took < LIMIT_MS, `${Math.round(took)}ms`)
      })

  // 진입점은 이 확인을 제 프로세스에서 한다. 여기서 멈추면 모든 규칙의 거절이 사라진다
  test("사전 확인이 되풀이한 글에서도 제한 시간 안에 끝난다", () => {
    for (const long of [...of("{ ", "if ", "! ", "env ", "env --watch ", ["$(", ")"]), { unit: ['x="$(sh -c "$(', ')")"'] as [string, string], count: 40 }]) {
      const command = `gh pr merge 12 --merge; ${repeated(long)}`
      const started = performance.now()
      assert.ok(matchingRules(inputOf(command)).some(({ file }) => file === "block-direct-merge.ts"))
      const took = performance.now() - started
      assert.ok(took < LIMIT_MS, `${JSON.stringify(long.unit)} ${Math.round(took)}ms`)
    }
  })
})

describe("bash-gate 의 실패 처리", () => {
  const rules: BashRule[] = ["bad.ts", "deny.ts"].map((file) => ({ file, needs: () => true }))
  const denial = denyText("막는다")
  const denies: RuleResult = { code: 0, stdout: denial, stderr: "" }

  test("한 규칙이 예외나 0 이 아닌 종료 코드로 끝나도 다른 규칙의 거절을 낸다", async () => {
    const failures: RunRule[] = [
      () => Promise.reject(new Error("spawn EAGAIN")),
      () => {
        throw new Error("바로 던진 예외")
      },
      () => Promise.resolve({ code: 1, stdout: "", stderr: "TypeError: x\n" }),
    ]
    for (const bad of failures) {
      const got = await gate(inputOf("ls"), { rules, run: (file, ...rest) => (file === "bad.ts" ? bad(file, ...rest) : Promise.resolve(denies)) })
      assert.deepEqual({ code: got.code, stdout: got.stdout }, { code: 0, stdout: denial })
    }
  })

  test("호출 스택보다 깊이 겹친 명령에서도 사전 확인이 끝나고 다른 규칙의 거절을 낸다", async () => {
    const command = `gh pr merge 12 --merge; echo ${"$(".repeat(20_000)}x${")".repeat(20_000)}`
    assert.ok(matchingRules(inputOf(command)).some(({ file }) => file === "block-direct-merge.ts"))
    const got = await gate(inputOf(command), { run: (file) => Promise.resolve(file === "block-direct-merge.ts" ? denies : { code: 1, stdout: "", stderr: "" }) })
    assert.deepEqual({ code: got.code, stdout: got.stdout }, { code: 0, stdout: denial })
  })

  test("제한 시간을 넘긴 규칙은 끄고 다른 규칙의 거절을 낸다", async () => {
    let stopped = false
    const run: RunRule = (file, _input, signal) => {
      if (file === "deny.ts") return Promise.resolve(denies)
      signal.addEventListener("abort", () => (stopped = true))
      return new Promise(() => {})
    }
    const got = await gate(inputOf("ls"), { rules, run, limitMs: 20 })
    assert.deepEqual({ code: got.code, stdout: got.stdout, stopped }, { code: 0, stdout: denial, stopped: true })
  })

  test("거절이 없고 실패한 규칙이 있으면 막지 않는 오류로 알린다", async () => {
    const run: RunRule = (file) => (file === "bad.ts" ? new Promise(() => {}) : Promise.resolve({ code: 0, stdout: "", stderr: "" }))
    const got = await gate(inputOf("ls"), { rules, run, limitMs: 20 })
    assert.equal(got.code, 1)
    assert.equal(got.stdout, "")
    assert.match(got.stderr, /bad\.ts .*20ms/)
  })

  // Node 의 spawn 은 파일을 더 열 수 없으면(EMFILE) 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤, 다음 틱에 error 와 close 를 낸다
  const starved = (() => {
    const child = new EventEmitter()
    process.nextTick(() => {
      child.emit("error", Object.assign(new Error("spawn node EMFILE"), { code: "EMFILE" }))
      child.emit("close", -24, null)
    })
    return child
  }) as unknown as typeof spawn

  test("파일을 더 열 수 없어 규칙을 띄우지 못하면(EMFILE) 돌리지 못한 규칙으로 알리고, 다른 규칙의 거절은 그대로 낸다", async () => {
    const run: RunRule = (file, input, signal) => spawnRule(file, input, signal, starved)
    const stderr = "orch: bad.ts 를 돌리지 못했다: spawn node EMFILE\n"
    assert.deepEqual(await gate(inputOf("ls"), { rules: rules.slice(0, 1), run }), { code: 1, stdout: "", stderr })
    const got = await gate(inputOf("ls"), { rules, run: (file, ...rest) => (file === "bad.ts" ? run(file, ...rest) : Promise.resolve(denies)) })
    assert.deepEqual(got, { code: 0, stdout: denial, stderr })
  })
})

describe("승인을 쓰는 규칙(last)", () => {
  const on: BashRule[] = [
    { file: "last.ts", needs: () => true, last: () => true },
    { file: "deny.ts", needs: () => true },
  ]
  const silent: RuleResult = { code: 0, stdout: "", stderr: "" }

  test("다른 규칙이 거절하면 부르지 않고, 모두 통과시킨 뒤에만 부른다", async () => {
    const order: string[] = []
    const run =
      (other: RuleResult): RunRule =>
      (file) => {
        order.push(file)
        return Promise.resolve(file === "deny.ts" ? other : silent)
      }
    const denied = await gate(inputOf("ls"), { rules: on, run: run({ code: 0, stdout: denyText("막는다"), stderr: "" }) })
    assert.equal(reasonOf(denied.stdout), "막는다")
    assert.deepEqual(order.splice(0), ["deny.ts"])
    assert.deepEqual(await gate(inputOf("ls"), { rules: on, run: run(silent) }), silent)
    assert.deepEqual(order, ["deny.ts", "last.ts"])
  })

  test("켜진 폴더에서 실패하거나 시간을 넘기면 거절하고, 꺼진 폴더에서는 다른 규칙처럼 막지 않는 오류로 알린다", async () => {
    const off: BashRule[] = [{ file: "last.ts", needs: () => true, last: () => false }]
    const failures: RunRule[] = [() => Promise.resolve({ code: 1, stdout: "", stderr: "TypeError: x\n" }), () => new Promise(() => {})]
    for (const run of failures) {
      const got = await gate(inputOf("ls"), { rules: on.slice(0, 1), run, limitMs: 20 })
      assert.equal(got.code, 0)
      assert.match(reasonOf(got.stdout), /사용자 승인 기록을 확인하는 규칙이 끝나지 않아 막았다/)
      assert.deepEqual({ ...(await gate(inputOf("ls"), { rules: off, run, limitMs: 20 })), stderr: "" }, { code: 1, stdout: "", stderr: "" })
    }
  })
})

describe("옮겨 간 저장소에서 승인 확인의 실패", () => {
  const rule = BASH_RULES.filter(({ file }) => file === "block-unapproved.ts")
  const failures: RunRule[] = [() => Promise.resolve({ code: 1, stdout: "", stderr: "TypeError: x\n" }), () => new Promise(() => {})]
  const at = (command: string, cwd: string) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd })

  test("옮겨 간 저장소만 켰어도 규칙이 실패하거나 시간을 넘기면 거절하고, 꺼진 저장소로 옮기면 막지 않는다", async () => {
    const plain = join(fx.root, "plain")
    mkdirSync(join(plain, ".git"), { recursive: true })
    for (const run of failures) {
      const got = await gate(at(`cd ${fx.repo} && chat send --room 1`, plain), { rules: rule, run, limitMs: 20 })
      assert.equal(got.code, 0)
      assert.match(reasonOf(got.stdout), /끝나지 않아 막았다/)
      const off = await gate(at(`cd ${plain} && chat send --room 1`, plain), { rules: rule.map((one) => ({ ...one, needs: () => true })), run, limitMs: 20 })
      assert.deepEqual({ ...off, stderr: "" }, { code: 1, stdout: "", stderr: "" })
    }
  })
})

describe("bash-gate 의 등록", () => {
  const HOOKS = import.meta.dirname

  test("PreToolUse(Bash) 규칙 파일은 모두 목록에 있고 목록의 파일이 있다", () => {
    const written = readdirSync(HOOKS).filter(
      (file) => file.endsWith(".ts") && !file.endsWith(".spec.ts") && file !== "bash-gate.ts" && readFileSync(join(HOOKS, file), "utf8").startsWith("// PreToolUse(Bash)"),
    )
    const files = BASH_RULES.map((rule) => rule.file)
    assert.deepEqual(
      written.filter((file) => !files.includes(file)),
      [],
    )
    for (const file of files) assert.ok(existsSync(join(HOOKS, file)), file)
    assert.deepEqual(Object.keys(CASES), files)
  })

  test("훅의 제한 시간이 규칙의 제한 시간 둘(먼저 도는 규칙과 last)보다 3초 넘게 길다", () => {
    const { hooks } = JSON.parse(readFileSync(join(HOOKS, "hooks.json"), "utf8"))
    assert.ok(hooks.PreToolUse[0].hooks[0].timeout * 1000 >= 2 * RULE_LIMIT_MS + 3_000)
  })
})
