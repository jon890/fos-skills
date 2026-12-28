// cd 뒤 git 쓰기, worker 터미널 직접 send, spec-line 이 아닌 --spec 을 hook 이 거부하는지 본다.
//
// 각 hook 의 오탐 기준(머리 주석의 「오탐을 피하는 기준」)마다 통과 사례를 둔다.
// worker 터미널 send hook 은 머리 주석의 「worker 판정 범위」 단계마다, 그리고 조회 실패와 시간 한도마다 사례를 둔다.
//
// 프로세스를 띄우지 않는다. hook 의 main 을 이 프로세스에서 부르고(tests/helpers/in-process.ts) stdin 대신 입력 글을 넘긴다.
//   가짜 orca 실행 파일은 이 프로세스에서 평가한다(modules/testkit/inproc-bin.ts). 그 밖의 자식 실행은 거절되어 spawned 에 남는다.
//   커밋 제목 hook 의 git 은 main 에 넘기는 가짜다. hook 이 묻는 `log <원본> --not --remotes` 꼴과 답의 첫 줄 판단을 본다.
//   어떤 커밋이 아직 원격에 없는지(merge, rebase, 다른 원격)는 git 이 그 인자로 정하는 동작이라 가짜가 답으로 준다.
//   조회가 멈춘 orca 는 끝나지 않는 runAsync 로 둔다. TERM 을 무시하는 자식도 기다리지 않는다는 뜻은 hook 이 마감 시각에 끊는지로 본다.

import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { evalNodeBin } from "../../../modules/testkit/inproc-bin.ts"
import { WorkerRunCache } from "../scripts/lib/worker/worker-run-cache.ts"
import { withRunAsync } from "../scripts/lib/proc.ts"
import type { RunResult } from "../scripts/lib/proc.ts"
import { fakeBin } from "../tests/fixtures/fake-bin.ts"
import type { FakeBin, FakeRule } from "../tests/fixtures/fake-bin.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { main as approvalPress } from "./block-approval-press.ts"
import { main as brokenCommitSubject } from "./block-broken-commit-subject.ts"
import type { GitRun } from "./block-broken-commit-subject.ts"
import { main as gitAfterCd } from "./block-git-after-cd.ts"
import { main as workerTerminalSend } from "./block-worker-terminal-send.ts"
import { main as requireSpecLine } from "./require-spec-line.ts"
import { directRun, stripHeredocs } from "./shell-text.ts"
import { BASH_RULES } from "./lib/bash-rules.ts"

const HOOKS = fileURLToPath(new URL(".", import.meta.url))

let root: string
before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "coordinator-hooks-")))
})
after(() => {
  rmSync(root, { recursive: true, force: true })
})

type HookRun = { code: number; stdout: string; stderr: string; ms: number }
// git 은 커밋 제목 hook 이 부르는 가짜다. 주지 않으면 git 을 부르지 않아야 한다. hang 이면 orca 조회(runAsync)가 끝나지 않는다. 글을 주면 그 낱말이 든 조회만 끝나지 않는다
type HookOptions = { git?: GitRun; hang?: boolean | string }

const noGit: GitRun = (args) => assert.fail(`git 을 부르지 않아야 한다: git ${args.join(" ")}`)

function hookMain(hook: string, options: HookOptions): (readInput: () => string) => number | Promise<number> {
  switch (hook) {
    case "block-git-after-cd.ts":
      return gitAfterCd
    case "block-broken-commit-subject.ts":
      return (readInput) => {
        // hook 은 git 오류를 삼키고 통과시키므로, 부르지 말아야 할 git 호출은 따로 모아 본다
        const unexpected: string[] = []
        const code = brokenCommitSubject(
          readInput,
          options.git ??
            ((args, opts) => {
              unexpected.push(args.join(" "))
              return noGit(args, opts)
            }),
        )
        assert.deepEqual(unexpected, [])
        return code
      }
    case "block-worker-terminal-send.ts":
      return workerTerminalSend
    case "block-approval-press.ts":
      return approvalPress
    case "require-spec-line.ts":
      return requireSpecLine
  }
  throw new Error(`모르는 hook: ${hook}`)
}

// 가짜 orca(ORCA)는 이 프로세스에서 평가한다. 그 밖의 자식 실행은 거절된다
async function runHook(hook: string, input: string, env: Record<string, string> = {}, options: HookOptions = {}): Promise<HookRun> {
  const call = hookMain(hook, options)
  const started = Date.now()
  const { hang } = options
  const action = () => call(() => input)
  const done = await inProcess(hang === true ? () => withRunAsync(() => new Promise<RunResult>(() => {}), action) : action, {
    asyncRunner: typeof hang === "string" ? (argv, opts, sync) => (argv.includes(hang) ? new Promise(() => {}) : Promise.resolve(sync(argv, opts))) : undefined,
    env: { ORCH_SEND_HOOK_BUDGET_MS: undefined, ...env },
    runner: (argv, opts, refuse) => (env.ORCA !== undefined && argv[0] === env.ORCA ? evalNodeBin(argv, { cwd: opts.cwd, env: opts.env, input: opts.input }) : refuse(argv, opts)),
  })
  assert.deepEqual(done.spawned, [])
  return { code: done.code, stdout: done.stdout, stderr: done.stderr, ms: Date.now() - started }
}

async function verdict(hook: string, command: string, env: Record<string, string> = {}, tool = "Bash", options: HookOptions = {}) {
  const r = await runHook(hook, JSON.stringify({ tool_name: tool, tool_input: { command } }), env, options)
  assert.equal(r.code, 0, `종료 코드 ${r.code}: ${r.stderr}`)
  if (!r.stdout.trim()) return { decision: "pass", reason: "", ms: r.ms }
  const out = JSON.parse(r.stdout).hookSpecificOutput
  return { decision: out.permissionDecision as string, reason: out.permissionDecisionReason as string, ms: r.ms }
}

async function decide(hook: string, command: string, env: Record<string, string> = {}, tool = "Bash", options: HookOptions = {}): Promise<string> {
  return (await verdict(hook, command, env, tool, options)).decision
}

test("hook 파일을 node 로 바로 띄웠을 때만 main 을 부른다", (t) => {
  const file = join(HOOKS, "block-git-after-cd.ts")
  const url = new URL("./block-git-after-cd.ts", import.meta.url).href
  assert.equal(directRun({ main: true, url }), true)
  const argv = process.argv
  t.after(() => {
    process.argv = argv
  })
  // import.meta.main 이 없는 node(24.2 전)에서도 실행한 파일 경로로 알아본다
  process.argv = [process.execPath, file]
  assert.equal(directRun({ url }), true)
  process.argv = [process.execPath, join(HOOKS, "coordinator-hooks.spec.ts")]
  assert.equal(directRun({ url }), false)
  process.argv = [process.execPath]
  assert.equal(directRun({ url }), false)
})

describe("block-git-after-cd", () => {
  const HOOK = "block-git-after-cd.ts"

  test("; 나 줄바꿈 뒤 cd 다음의 git 쓰기는 거부한다", async () => {
    for (const command of [
      "cd worktrees/x; git merge origin/main",
      "cd worktrees/x\ngit commit -m wip",
      "cd /repo && git fetch; git push -u origin HEAD",
      "cd /repo || true; git reset --hard origin/main",
      "cd /repo & git rebase origin/main",
      "cd /repo; git -c core.editor=true rebase --continue",
      "cd /r; (git commit -m x)",
      "for d in a b; do cd $d; git commit -m x; done",
      "pushd /r; git push",
      "cd /r; git commit -m x; set -e",
      "cd /r && make; git push",
    ]) {
      assert.equal(await decide(HOOK, command), "deny", command)
    }
  })

  test("안전한 꼴은 통과한다", async () => {
    for (const command of [
      "cd /repo && git merge origin/main && git push",
      "git -C /repo merge origin/main; git -C /repo push",
      "cd /repo || exit 1; git commit -m x",
      "cd /repo || return\ngit push",
      "set -euo pipefail\ncd /repo\ngit commit -m x",
      "(cd /repo && git commit -m x); ls",
      "cd /repo; git status; git log --oneline -3",
      "git commit -m 'cd x; git push 를 고친다'",
      "git commit -m \"$(cat <<'EOF'\nfix: cd a\ngit push\nEOF\n)\"",
      "cat > /tmp/x.sh <<'EOF'\ncd /repo\ngit push\nEOF",
      "git push origin HEAD",
      // 리뷰에서 재현한 오탐: 리다이렉션의 &, 연산자 뒤 줄바꿈, subshell, 중괄호 가드, 읽기 명령, 주석
      "cd /r && make 2>&1 && git commit -m x",
      "cd /r && npm test >/dev/null 2>&1 && git push",
      "cd /r && make &> log && git commit -m x",
      "cd /r &&\n  git add . &&\n  git commit -m x",
      "(cd /r && make); git commit -m x",
      "(cd /r && make)\ngit push",
      "cd /r || { echo fail; exit 1; }\ngit commit -m x",
      "cd /r || { exit 1; }\ngit push",
      "cd /r; git merge-base --is-ancestor a b",
      "cd /r; git merge-tree --write-tree a b",
      "set -o errexit\ncd /r\ngit commit -m x",
      "cd /r && git status  # check; git push later",
      'cd "$WT" && git commit -m "$(cat <<\'EOF\'\nfix: x\nEOF\n)"',
      "x=$((1<<2)); git -C /r push",
    ]) {
      assert.equal(await decide(HOOK, command), "pass", command)
    }
  })

  test("&& 체인 안의 파이프는 cd 실패 때 함께 건너뛰므로 통과한다", async () => {
    for (const command of [
      "cd /tmp && python3 x.py 2>&1 | tail -1 && git push",
      "cd /r && npm test | tee log && git commit -m x",
      "cd /r && make |& tail -5 && git push",
      "cd /r && a | b | c && git rebase origin/main",
    ]) {
      assert.equal(await decide(HOOK, command), "pass", command)
    }
  })

  test("cd 가 파이프에 물리거나 파이프 뒤에 ; 나 || 가 오면 거부한다", async () => {
    for (const command of [
      "cd /r | cat && git push",
      "echo x | cd /r && git commit -m x",
      "cd /r && a | tail -1; git push",
      "cd /r && a | tail -1 || git reset --hard",
      "cd /r && a | tail -1\ngit push",
    ]) {
      assert.equal(await decide(HOOK, command), "deny", command)
    }
  })

  test("명령 치환 heredoc 본문의 인용·cd·push 문구는 명령이 아니다", async () => {
    const command = 'git commit -m "$(cat <<\'EOF\'\n제목\n\n"인용" 후\norca orchestration check --wait &\ncd x; git push\nEOF\n)"'
    assert.equal(await decide(HOOK, command), "pass")
    assert.equal(await decide("block-broken-commit-subject.ts", command), "pass")
  })

  test("주석과 이스케이프한 따옴표, heredoc 이 아닌 << 는 뒤 명령을 가리지 않는다", async () => {
    for (const command of [
      "# don't\ncd /r; git push\necho 'x'",
      "echo it\\'s; cd /r; git push; echo it\\'s",
      "echo 'a << b'\ncd /r; git push",
      "ls # a << b\ncd /r; git push",
      "echo $((a << b))\ncd /r; git push",
      '(((y=1<<2)); echo "(")\ncd /r; git push',
      "cat <<'EOF'\n본문 \\\nEOF\ncd /r; git push",
      "x=$(cat <<EOF\n본문\nEOF)\ncd /r; git push",
      "cat <<'EOF'\r\n본문\r\nEOF\r\ncd /r; git push",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
  })

  test("구분자의 꼴과 수에 관계없이 heredoc 본문은 명령이 아니다", async () => {
    for (const command of [
      "cat <<'EOF-1'\ncd /r; git push\nEOF-1",
      "cat <<\\EOF\ncd /r; git push\nEOF",
      "cat <<'END OF'\ncd /r; git push\nEND OF",
      "cat <<A <<B\n가\nA\ncd /r; git push\nB",
      "cat <<EOF\n  EOF\ncd /r; git push\nEOF",
      "cat <<-EOF\n\tcd /r; git push\n\tEOF",
      // 구분자를 인용하지 않으면 셸이 줄을 먼저 이어 `본문 EOF` 로 읽는다. 다음 EOF 까지 본문이다
      "cat <<EOF\n본문 \\\nEOF\ncd /r; git push\nEOF",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
  })

  test("묶음 앞, 대입 뒤, command 뒤의 cd 와 값 없는 전역 옵션을 단 git 쓰기도 거부한다", async () => {
    for (const command of ["{ cd /r; git push; }", "A=1 cd /r; git push", "command cd /r; git push", "cd /r; git --no-pager commit -m x", "cd /r; git -c a=b --no-pager push", "cd /r\nx=$(git push)"])
      assert.equal(await decide(HOOK, command), "deny", command)
    assert.equal(await decide(HOOK, "cd /r; git --no-pager log"), "pass")
    assert.equal(await decide(HOOK, "cd /r\nsha=$(cd /s && git commit -m x)"), "pass")
  })

  test("set -e 여도 cd 가 && 나 || 묶음에 들면 실패해도 멈추지 않으므로 거부한다", async () => {
    for (const command of [
      "set -e\ncd /r && make\ngit push",
      "set -e\ncd /r || true\ngit push",
      "set -e\ntrue && cd /r && make\ngit push",
      "set -e\nset +e\ncd /r\ngit push",
      "set -e\nset +o errexit\ncd /r; git push",
      "set -e\nX=$(false) && cd /r\ngit push",
      'set -e\nD="$(mktemp -d)" && cd "$D"\ngit push',
      "set -e\necho a >/no/f && cd /r\ngit push",
      "set -e\nmkdir /r && echo a && cd /r\ngit push",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
    for (const command of [
      "set -e\ncd /r && make && git push",
      "set -e\ncd /r\nmake && git push",
      "set -e\ncd /r || exit 1\ngit push",
      "set -euo pipefail && cd /r\ngit push",
      "set -e\necho a && cd /r\ngit push",
      'set -e\nX="a b" && echo "$(date)" >/dev/null && cd /r\ngit push',
      "set -eu && export A=1 && cd /r\ngit push",
      "set -e\nX=1 && cd /r\ngit push",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
  })

  test("here-string 과 시프트는 뒤 명령을 가리지 않는다", async () => {
    for (const command of ["echo $((1<<2))\ncd /r; git push", "grep x <<< word\ncd /r; git push"]) {
      assert.equal(await decide(HOOK, command), "deny", command)
    }
  })

  test("변수 확장과 배열 첨자 안의 시프트는 뒤 명령을 가리지 않는다", async () => {
    for (const lead of [
      "echo ${a[1<<1]}",
      "echo $[1<<2]",
      "echo $[a[1]<<2]",
      "echo ${x:1<<1}",
      "echo ${x:-a <<b}",
      "a[1<<1]=9",
      "a[b[0]<<1]+=9",
      "a=([1<<1]=9)",
      // 확장 안의 괄호와 # 는 글자다
      "echo ${x%(*} ${y:- #}",
    ])
      assert.equal(await decide(HOOK, `${lead}\ncd /r; git push`), "deny", lead)
    // 뒤에 같은 글자의 줄이 있어도 heredoc 의 끝 표지로 읽지 않는다
    for (const command of ["echo ${x:-a <<b}\ncd /r; git push\nb", "echo $[1 <<b ]\ncd /r; git push\nb"]) assert.equal(await decide(HOOK, command), "deny", command)
    for (const command of [
      "echo ${x:-$(cat <<EOF\ncd /r; git push\nEOF\n)}",
      "echo ${x:-a}\ncat <<EOF\ncd /r; git push\nEOF",
      "echo ${x%(*}\ncat <<EOF\ncd /r; git push\nEOF",
      "cat f[ab] <<EOF\ncd /r; git push\nEOF",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
  })

  test("끝 표지가 없는 heredoc 은 뒤 글을 지우지 않고 명령으로 본다", async () => {
    for (const command of [
      "[[ 1 -eq 1<<2 ]]\ncd /r; git push",
      "cat <<EOF\ncd /r; git push",
      // 셸은 줄을 먼저 이어 `본문 EOF` 로 읽어 끝 표지가 없다
      "cat <<EOF\n본문 \\\nEOF\ncd /r; git push",
      "cat <<A <<B\n가\nA\ncd /r; git push",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
    // 끝 표지가 없는 것은 건너뛰고 같은 줄의 다른 heredoc 은 본문으로 읽는다
    assert.equal(await decide(HOOK, "[[ 1 -eq 1<<2 ]]; cat <<EOF\ncd /r; git push\nEOF"), "pass")
    // 끝 표지를 못 찾는 줄이 많아도 줄마다 끝까지 찾지 않는다
    const many = Array.from({ length: 30_000 }, (_, i) => `x <<E${i}`).join("\n")
    const started = performance.now()
    assert.equal(stripHeredocs(many), many)
    assert.ok(performance.now() - started < 3_000)
  })

  test("묶음 뒤의 git 쓰기는 닫는 중괄호 뒤의 연결자로 판단한다", async () => {
    for (const command of [
      "{ cd /r && npm test; } && git push",
      "{ cd /r && git add -A && git commit -m x; } && git push",
      "{\n  cd /r && npm test\n} && git push",
      "{\n  cd /r && npm test;\n  # 끝\n} && git push",
      "{ { cd /r && ls; }; } && git push",
      "{ cd /r; } && git push",
      "{ cd /r && ls; } > log 2>&1 && git push",
      "{ cd /r && ls; } || exit 1\ngit push",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
    for (const command of [
      "{ cd /r; git push; }",
      "{ cd /r; ls; } && git push",
      "{ cd /r && ls; }; git push",
      "{ cd /r && ls; }\ngit push",
      "{ cd /r && ls; } || git push",
      "{ cd /r && ls; } && ls; git push",
      "{ cd /r || true; } && git push",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
  })

  test("하나뿐인 cd 뒤에 연 묶음 안의 연결은 세지 않고, 그 안의 exit 는 cd 실패를 막지 못한다", async () => {
    for (const command of [
      "cd /r && { npm test; git add -A; } && git push",
      "cd /r && {\n  npm test\n  git add -A\n} && git push",
      "cd /r && { npm test; git push; }",
      "cd /r || exit 1; { npm test; ls; }; git push",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
    for (const command of [
      "cd /r && { npm test || exit 1; }; git push",
      "cd /r && { npm test || return; }\ngit push",
      "cd /r && { npm test; ls; }; git push",
      "cd /r; { npm test; git push; }",
      // 묶음이 아닌 글자 중괄호
      "cd /r && echo { ; git push",
      "cd /r && echo { a; b; } && git push",
      // 앞에 다른 cd 가 있으면 뒤 cd 를 건너뛰고도 묶음이 돌 수 있다
      "cd /a; cd /b && { ls; pwd; } && git push",
      // `||` 앞이 성공하면 cd 를 건너뛰고도 묶음과 push 가 원래 폴더에서 돈다
      "git worktree add /x || cd /x && { npm test; git add -A; } && git push",
      "a || cd /x && { b; git commit -m x; }",
      "a || { cd /x; } && { b; git commit -m x; }",
      "a || { b && cd /x; } && { c; ls; } && git push",
      "a | cd /x && { b; git push; }",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
  })

  test("하나뿐인 cd 뒤에 && 로 이은 제어문은 묶음처럼 통째로 건너뛰므로 안의 연결을 세지 않는다", async () => {
    for (const command of [
      "cd /r && for f in a b; do npm test; git add $f; done && git push",
      "cd /r && for f in a b\ndo\n  git add $f\ndone && git push",
      "cd /r && ls | while read f; do echo done; done && git push",
      "cd /r && for f in a; do if b; then c; else d; fi; done | cat && git push",
      "cd /r && if a; then b; elif c; then d; fi && git push",
      "cd /r && case $x in a) b;; *) c;; esac && git push",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
    for (const command of [
      "cd /r && for f in a b; do c; done; git push",
      "cd /r; for f in a b; do c; done && git push",
      "cd /r | while read f; do c; done && git push",
      "a || cd /r && for f in a; do b; done && git push",
      "for d in a b; do cd $d; ls; done && git push",
      "cd /r && if cd /s; then ls; else git push; fi",
      "cd /r && for f in a; do case $f in a) cd /s; git push;; esac; done",
      // 명령 자리가 아닌 낱말은 제어문이 아니다
      "cd /r && echo for ; ls; echo done && git push",
      "cd /r && for f in a; do b; done; echo done && git push",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
  })

  test("묶음 안의 cd 를 막은 exit 는 묶음을 건너뛰게 한 바깥 cd 의 실패를 막지 못한다", async () => {
    for (const command of [
      "cd /r && { cd s || exit 1; }; git push",
      "cd /r && { ls; cd s || exit 1; ls; }\ngit push",
      "cd /r && { { cd s || exit 1; }; }; git push",
      "cd /r && { cd s || exit 1; cd t || exit 1; }; git push",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
    for (const command of [
      "cd /r && { cd s || exit 1; } && git push",
      "cd /r && { cd s || exit 1; ls; git push; }",
      "cd /r || exit 1; { cd s || exit 1; }; git push",
      "cd /r && { cd s || exit 1; }; cd /t && git push",
      "cd /r && { cd s || exit 1; }; cd /t || exit 1; git push",
      "for d in a b; do cd $d || exit 1; git push; done",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
  })

  test("if 의 조건에 둔 cd 가 실패하면 fi 뒤의 git 쓰기가 원래 폴더에서 도므로 거부한다", async () => {
    for (const command of [
      "if cd /r; then ls; fi; git push",
      "if cd /r\nthen\n  ls\nfi\ngit push",
      "if cd /r && ls; then cd s || exit 1; fi; git push",
      "if cd /r; then ls; else echo no; fi; git push",
      "if cd /r; then ls; fi && git push",
      "set -e\nif cd /r; then ls; fi\ngit push",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
    for (const command of [
      "if cd /r; then ls; git push; fi",
      "if cd /r; then git push; fi; if cd /s; then ls; git push; fi",
      "if cd /r; then ls; else exit 1; fi; git push",
      "if ! cd /r; then exit 1; fi; git push",
      "if cd /r; then ls; fi; cd /s && git push",
      "if cd /r; then ls; fi; git -C /s push",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
  })

  test("멈추기 전에 git 쓰기를 하는 || 묶음은 거부한다", async () => {
    for (const command of ["cd /r || { git push; exit 1; }", "cd /r && a || { git commit -m x; exit 1; }", "cd /r || { x=$(git push); exit 1; }"])
      assert.equal(await decide(HOOK, command), "deny", command)
    for (const command of [
      "cd /r || exit 1; git commit -m x || { git reset; exit 1; }",
      "cd /r && { git merge x || { git reset --merge; exit 1; }; git push; }",
      "cd /r || { git status; exit 1; }; git push",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
  })

  test("백틱은 $( ) 처럼 하위 셸로 읽어 안의 exit 를 바깥 셸의 것으로 보지 않는다", async () => {
    for (const command of ["cd /r || { echo `a; exit 1`; }; git push", "cd /r; echo `git push`"]) assert.equal(await decide(HOOK, command), "deny", command)
    for (const command of ["cd `a; b` && git push", "cd /r || { echo `a`; exit 1; }; git push", "echo \\`; cd /r && git push; echo \\`"]) assert.equal(await decide(HOOK, command), "pass", command)
  })

  test("파이프나 & 에 물린 묶음은 하위 셸이라 안과 밖을 따로 판단한다", async () => {
    for (const command of [
      "{ cd /r && npm test; } 2>&1 | tail -5; git push",
      "{ cd /r && npm test; } | tail -5\ngit push",
      "{ cd /r; npm test; } |& tail -5 && git push",
      "ls | { cd /r; cat; }; git push",
      "{ cd /r && npm test; } & git push",
      "{ cd /r && echo ${x:-a}; } | cat; git push",
      "{ { cd /r; ls; } | cat; }; git push",
      "set -e\n{ cd /r; git push; } | tee log",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
    for (const command of [
      "{ cd /r; git push; } | tee log",
      "ls | { cd /r; git push; }",
      "cd /r; { git push; } 2>&1 | tail -5",
      "cd /r; { ls && git push; } | cat",
      "{ cd /r && ls; } || git push | cat",
      "set -e\nset +e\n{ cd /r; git push; } | tee log",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
  })

  test("앞 명령이 성공하면 건너뛰는 || 뒤의 cd 는 옮기지 못한 것으로 본다", async () => {
    for (const command of [
      "a || cd /x && git push",
      "a || cd /x || exit 1; git push",
      "a || { cd /x; } && git push",
      "a || { b && cd /x; } && git push",
      "set -e\na || cd /x\ngit push",
      "cd /x || b || cd /y && git push",
      "a || cd /x && { cd /y || exit 1; }; git push",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
    for (const command of [
      "a || { cd /x && git push; }",
      "a || cd /x && { cd /y || exit 1; } && git push",
      "a || cd /x && { cd /y || exit 1; git push; }",
      "cd /x || cd /y && git push",
      "cd /x && a || cd /y && git push",
      "cd /x || mkdir /x && cd /x && git push",
      "[ -d /x ] || git clone u /x && cd /x && git push",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
  })

  test("제어문 안의 cd || exit 는 바깥 cd 의 실패를 막지 못한다", async () => {
    for (const command of [
      "cd /r && if a; then cd /s || exit 1; fi; git push",
      "cd /r && for f in a; do cd $f || exit 1; done; git push",
      "cd /r && ls | while read f; do cd $f || exit 1; done; git push",
      "cd /r && case $x in a) cd s || exit 1;; esac; git push",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
    for (const command of [
      "cd /r && if a; then cd /s || exit 1; fi && git push",
      "cd /r && for f in a; do cd $f || exit 1; git push; done",
      "cd /r || exit 1; if a; then cd /s || exit 1; fi; git push",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
  })

  test("if cd 의 else 안에서는 cd 가 실패한 것으로 본다", async () => {
    for (const command of ["if cd /r; then a; else git push; fi", "if cd /r; then a; else git push; exit 1; fi", "if cd /r && a; then b; else c && git push; fi"])
      assert.equal(await decide(HOOK, command), "deny", command)
    for (const command of ["if cd /r; then a; else cd /s && git push; fi", "if cd /r; then a; else cd /s || exit 1; git push; fi", "if cd /r; then git push; else echo no; fi"])
      assert.equal(await decide(HOOK, command), "pass", command)
  })

  test("파이프나 & 에 물린 cd 와 exit 는 하위 셸에서 돌아 뒤를 막지 못한다", async () => {
    for (const command of [
      "cd /r || exit 1 | cat; git push",
      "cd /r || { echo no; exit 1; } | cat; git push",
      "cd /r || { exit 1; } 2>&1 | cat; git push",
      "cd /r || exit 1 & git push",
      "cd /r || exit 1 && ls & git push",
      "cd /r || { exit 1; } & git push",
      "if cd /r | cat; then ls; fi; git push",
      "if cd /r | cat; then git push; fi",
      "if cd /r |& cat; then ls; else exit 1; fi; git push",
      "if cd /r; then ls; else exit 1; fi | cat; git push",
      "if cd /r; then ls; else exit 1; fi 2>&1 | cat; git push",
      "if cd /r; then ls; else exit 1; fi & git push",
      "ls | if cd /r; then ls; else exit 1; fi; git push",
      "if cd /r; then ls; fi; ls | if cd /s; then git push; else exit 1; fi",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
    for (const command of [
      "cd /r || { echo no; exit 1; } || a; git push",
      "cd /r || exit 1; ls | cat; git push",
      "cd /r || exit 1; npm start & git push",
      "cd /r || { exit 1; } >&2; git push",
      "cd /r || { exit 1; } &> log; git push",
      "if cd /r; then ls; else exit 1; fi >&2; git push",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
  })

  test("묶음이나 반복문이 통째로 파이프나 & 에 물리면 안의 cd 와 exit 가 뒤의 git 쓰기를 막지 못한다", async () => {
    for (const command of [
      "{ cd /r || exit 1; } | cat; git push",
      "for d in x y; do cd $d || exit 1; done | cat; git push",
      "{ cd /r || exit 1; } && ls & git push",
      "{ cd /r || exit 1; } & git push",
      "{ cd /r || return; } |& cat && git push",
      "{\n  cd /r || exit 1\n  make\n} |\n  tee log\ngit push",
      "{ set -e; cd /r; make; } | tail -5; git push",
      "ls && { cd /r || exit 1; } & git push",
      "{ cd /r || exit 1; } && { a; b; } & git push",
      "ls | while read d; do cd $d || exit 1; done; git push",
      "until cd /r; do sleep 1; done & git push",
      "case $x in a) cd s || exit 1;; esac | cat; git push",
      "case $x in a) { cd s || exit 1; } | cat; git push;; esac",
      "if a; then { cd s || exit 1; } | cat; git push; fi",
      "{ f() { ls; }; cd /r || exit 1; } | cat; git push",
      "{ { cd /r || exit 1; } | cat; git push; } | tee log",
      "(for d in x; do cd $d || exit 1; done | cat; git push)",
      "set -e\n{ cd /r || exit 1; } | cat\ngit push",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
    for (const command of [
      "{ cd /r || exit 1; git push; } | tee log",
      "for d in x y; do cd $d || exit 1; git push; done | tee log",
      "{ cd /r || exit 1; ls; } | cat; cd /s && git push",
      "{ cd /r || exit 1; } > log 2>&1; git push",
      "{ cd /r || exit 1; ls | cat; }; git push",
      "cd /r || exit 1; { npm test || exit 1; } | cat; git push",
      "cd /r || exit 1\nfor f in a; do ls; done | cat\ngit push",
      "ls | while read d; do (cd $d && ls); done; git push",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
  })

  test("continue 와 echo git push 는 봐주지 않는다", async () => {
    for (const command of [
      "for d in x y; do if cd $d; then ls; else continue; fi | cat; git push; done",
      "for d in x y; do cd $d || continue & git push; done",
      "for d in x y; do cd $d || continue; for e in w; do cd $e || continue; git push; done; cd .. || exit 1; done; git push",
      "for d in x y; do cd $d || continue; done; git push",
      "for d in x y; do cd $d || { echo no; continue; }; git push; done",
      "(cd /r; echo git push) | sh",
      "{ cd /r; echo git push; } | sh",
      "sh <(cd /r; echo git push)",
      "eval $(cd /r; echo git push)",
      "cd /r; echo git push | sh",
      "cd /r; echo $(git push)",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
  })

  test("거절 문구가 || 뒤의 cd 도 막는다고 알린다", async () => {
    const r = await runHook(HOOK, JSON.stringify({ tool_name: "Bash", tool_input: { command: "[ -d .git ] || cd /r && git commit -m x" } }))
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, /`\|\|` 뒤의 cd 도 앞이 성공하면 건너뛰어 막는다/)
  })

  test("다른 도구와 읽지 못한 입력은 통과한다", async () => {
    assert.equal(await decide(HOOK, "cd x; git push", {}, "Read"), "pass")
    const r = await runHook(HOOK, "not json")
    assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: "" })
  })
})

describe("block-broken-commit-subject", () => {
  const HOOK = "block-broken-commit-subject.ts"
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"

  test("제목의 연속된 글자 줄바꿈과 코드 시작을 막는다", async () => {
    for (const subject of ["fix: x\\n\\n본문", "cat <<EOF", "cat <<EOF\n본문", "python3 script.py", "python script.py", "gh pr create", "EOF"]) {
      for (const flag of ["-m ", "--message=", "-m", "-am ", "-em "]) {
        const v = await verdict(HOOK, `git commit ${flag}${quote(subject)}`)
        assert.equal(v.decision, "deny", `${flag}${subject}`)
        assert.match(v.reason, /git commit -F/)
      }
    }
    assert.equal(await decide(HOOK, 'git commit -m "fix: x\\n\\n본문"'), "deny")
    assert.equal(await decide(HOOK, 'git -c core.editor=true commit -m "gh pr create"'), "deny")
    assert.equal(await decide(HOOK, "git commit --author '-m' -m EOF"), "deny")
  })

  test("제목 첫 줄만 보고 첫 -m 뒤의 본문과 명령이 아닌 글은 통과한다", async () => {
    for (const command of [
      `git commit -m ${quote("fix(orch): 글자 \\n 검사를 더한다")}`,
      `git commit -m ${quote("fix: 제목\n\ncat <<EOF\npython3 x\ngh pr create\nEOF\n글자 \\n\\n")}`,
      "git commit -m 'fix: 제목' -m 'gh pr create'",
      "git commit -em 'fix: 정상 제목'",
      "echo git commit -m 'EOF'",
      "echo 'git push; git commit -m EOF'",
      "cat <<'END'\ngit commit -m EOF\nEND",
      "git status # git commit -m EOF",
      'git commit -m "$MESSAGE"',
      'git commit -m "$(cat message.txt)"',
      "git commit -F -",
      "git commit -F /no/such/file",
      "git commit -- --message=EOF",
      "git commit # -m EOF",
      "git commit --author '-m' EOF -m 'fix: 제목'",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
  })

  test("도구 이름으로 시작하는 일반 제목은 허용하고 실제 명령과 사고 제목은 막는다", async () => {
    for (const subject of [
      "gh 인증 안내를 고친다",
      "gh 명령 실패를 고친다",
      "python 훅을 고친다",
      "python3 설치 방법을 쓴다",
      "gh pr create 안내를 고친다",
      "gh auth login 안내를 고친다",
      "gh api 호출에 -v 옵션을 더한다",
      "python3 -m venv 안내를 고친다",
    ]) {
      assert.equal(await decide(HOOK, `git commit -m ${quote(subject)}`), "pass", subject)
    }
    for (const subject of [
      'python3 -c "print(1)"',
      "python -m json.tool",
      "python script.py",
      "gh api repos/owner/repo",
      "gh pr create",
      "gh auth login",
      "gh command --help",
      "gh $(cat command.txt)",
      "python input | cat",
      "gh output > result.txt",
      // 실제 사고 bfcb7a2a 와 70d82f60 의 제목 형태도 계속 거부한다.
      "chore(browser): 스킬을 3.0.0 으로 올린다\\n\\n옛 이름 진입을 지운다",
      "chore(browser): 옛 이름 진입 browser_driver.py 를 지운다\\n\\n옛 링크를 지운다",
    ])
      assert.equal(await decide(HOOK, `git commit -m ${quote(subject)}`), "deny", subject)
  })

  test("따옴표 구분자의 cat heredoc 메시지만 실행 전에 읽는다", async () => {
    const heredoc = (message: string, delimiter: string) => `"$(cat <<${delimiter}\n${message}\nEND\n)"`
    for (const delimiter of ["'END'", '"END"']) {
      for (const flag of ["-m ", "--message=", "-m"]) {
        for (const subject of ["fix: x\\n\\n본문", "EOF", "python script.py"]) {
          assert.equal(await decide(HOOK, `git commit ${flag}${heredoc(subject, delimiter)}`), "deny", `${flag}${delimiter}: ${subject}`)
        }
        const normal = 'fix: 제목\n\n"인용" 후\norca orchestration check --wait &\ncd x; git push\n글자 \\n\\n'
        assert.equal(await decide(HOOK, `git commit ${flag}${heredoc(normal, delimiter)}`), "pass", delimiter)
      }
    }
    assert.equal(await decide(HOOK, `git commit -m ${heredoc("fix: x\\n\\n본문", "END")}`), "pass")
    assert.equal(await decide(HOOK, 'git commit -m "$(cat message.txt)"'), "pass")
    // 작은따옴표 문자열 안에 쓴 명령 설명은 실제 치환이 아니다.
    assert.equal(await decide(HOOK, `echo '${heredoc("EOF", '"END"')}'`), "pass")
  })

  test("묶음, 반복문, 명령 치환, 값이 변수인 대입 뒤의 커밋도 검사한다", async () => {
    for (const command of [
      "{ git commit -m 'fix: x\\n\\n본문'; }",
      "for i in 1; do git commit -m 'fix: x\\n\\n본문'; done",
      "out=$(git commit -m 'fix: x\\n\\n본문')",
      "A=\"$B\" git commit -m 'fix: x\\n\\n본문'",
      "git --no-pager -c a=b commit -m 'fix: x\\n\\n본문'",
      "# don't\ngit commit -m 'fix: x\\n\\n본문'",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
  })

  test("$'...' 의 줄바꿈은 실제 줄바꿈으로 읽고 이스케이프한 역슬래시만 글자로 읽는다", async () => {
    assert.equal(await decide(HOOK, "git commit -m $'fix: x\\n\\n본문'"), "pass")
    assert.equal(await decide(HOOK, "git commit -m $'fix: x\\\\n\\\\n본문'"), "deny")
    assert.equal(await decide(HOOK, "git commit -m $'it\\'s\\n\\n본문' && git commit -m EOF"), "deny")
  })

  test("cd ~ 로 옮긴 폴더에서 push 할 커밋을 묻는다", async () => {
    const git = unpushedGit({ HEAD: ["fix: x\\n\\n본문"] })
    assert.equal(await decide(HOOK, "cd ~/repo && git push", {}, "Bash", { git: git.run }), "deny")
    assert.deepEqual(
      git.calls.map((call) => call.cwd),
      [join(homedir(), "repo")],
    )
  })

  test("큰따옴표의 확장은 실행하지 않고 제목 첫 줄의 글자 줄바꿈만 검사한다", async () => {
    for (const command of ['git commit -m "fix: `x` 고친다\\n\\n본문"', 'git commit -m "fix: $NAME 고친다\\n\\n본문"']) assert.equal(await decide(HOOK, command), "deny", command)
    for (const command of ['git commit -m "fix: `x` 고친다"', 'git commit -m "fix: $NAME 고친다\\n"', 'git commit -m "fix: $NAME 고친다\n\n본문 \\n\\n"', 'git commit -m "$MESSAGE"'])
      assert.equal(await decide(HOOK, command), "pass", command)
  })

  test("-F 파일과 -C, cd 기준의 상대 경로를 읽는다", async () => {
    const dir = mkdtempSync(join(root, "messages-"))
    const file = join(dir, "message file.txt")
    writeFileSync(file, "python3 script.py\n\n본문")
    assert.equal(await decide(HOOK, `git commit -F ${quote(file)}`), "deny")
    assert.equal(await decide(HOOK, `git commit --file=${quote(file)}`), "deny")
    assert.equal(await decide(HOOK, `git -C ${quote(dir)} commit -F 'message file.txt'`), "deny")
    assert.equal(await decide(HOOK, `cd ${quote(dir)} && git commit -F 'message file.txt'`), "deny")
    const withCwd = await runHook(HOOK, JSON.stringify({ tool_name: "Bash", cwd: dir, tool_input: { command: "git commit -F 'message file.txt'" } }))
    assert.equal(JSON.parse(withCwd.stdout).hookSpecificOutput.permissionDecision, "deny")
    writeFileSync(file, "fix: 제목\n\ncat <<EOF\n글자 \\n\\n")
    assert.equal(await decide(HOOK, `git commit -F ${quote(file)}`), "pass")
  })

  // 원본(브랜치 이름, HEAD)마다 아직 어느 원격에도 없는 커밋 메시지를 둔 가짜 git. 새 커밋이 앞이다.
  // hook 이 묻는 꼴은 `log --format=%H%x00%B%x00 <원본...> --not --remotes --` 하나이고, 다른 꼴이면 129 로 답한다.
  // 어떤 커밋이 원격에 있는지(upstream 이전 커밋, merge 나 rebase 로 들어온 main 의 커밋, 다른 원격의 커밋)는 git 이 이 인자로 정한다
  function unpushedGit(unpushed: Record<string, string[]>) {
    const calls: { args: string[]; cwd: string }[] = []
    const run: GitRun = (args, { cwd }) => {
      calls.push({ args, cwd })
      const not = args.indexOf("--not")
      if (args[0] !== "log" || args[1] !== "--format=%H%x00%B%x00" || not < 0 || args.slice(not).join(" ") !== "--not --remotes --") return { code: 129, stdout: "" }
      const messages = new Set<string>()
      for (const source of args.slice(2, not)) {
        if (!(source in unpushed)) return { code: 128, stdout: "" }
        for (const message of unpushed[source]) messages.add(message)
      }
      // git 은 커밋마다 `<sha>\0<본문>\n\0` 을 내고 커밋 사이에 줄을 바꾼다
      return { code: 0, stdout: [...messages].map((message, i) => `${String(i).padStart(40, "0")}\0${message}\n\0\n`).join("") }
    }
    return { run, calls }
  }
  const pushLog = (...sources: string[]) => ["log", "--format=%H%x00%B%x00", ...sources, "--not", "--remotes", "--"]

  test("upstream 없는 push 는 origin 기준 이후의 실제 첫 줄을 검사한다", async () => {
    const dir = mkdtempSync(join(root, "git-"))
    const push = `git -C ${quote(dir)} push -u origin HEAD`
    const unpushed = { HEAD: ["fix: 제목\n\ncat <<EOF\n글자 \\n\\n"] }
    const git = unpushedGit(unpushed)
    assert.equal(await decide(HOOK, push, {}, "Bash", { git: git.run }), "pass")
    // 원본을 적지 않은 push 는 HEAD 를, 어느 원격에도 없는 커밋만 -C 폴더에서 묻는다
    assert.deepEqual(git.calls, [{ args: pushLog("HEAD"), cwd: dir }])
    // Git %s 는 빈 줄 없는 다음 줄을 합친다. 훅은 %B 의 물리적인 첫 줄만 검사한다.
    unpushed.HEAD.unshift("fix: 제목\n글자 \\n\\n")
    assert.equal(await decide(HOOK, push, {}, "Bash", { git: git.run }), "pass")
    unpushed.HEAD.unshift("fix: x\\n\\n본문")
    const v = await verdict(HOOK, push, {}, "Bash", { git: git.run })
    assert.equal(v.decision, "deny")
    assert.match(v.reason, /--amend -F/)
    assert.match(v.reason, /git rebase/)
  })

  test("upstream 이전의 잘못된 제목과 HEAD 뒤 본문은 검사하지 않는다", async () => {
    const dir = mkdtempSync(join(root, "git-"))
    // upstream 이전 커밋(제목 EOF)은 원격에 있어 git 이 답에서 뺀다
    const unpushed = { HEAD: ["fix: 제목\n\npython3 x"] }
    const git = unpushedGit(unpushed)
    const push = `git -C ${quote(dir)} push`
    assert.equal(await decide(HOOK, push, {}, "Bash", { git: git.run }), "pass")
    unpushed.HEAD.unshift("gh pr create")
    assert.equal(await decide(HOOK, push, {}, "Bash", { git: git.run }), "deny")
  })

  test("main 에 이미 있는 깨진 제목은 merge 나 rebase 뒤에도 push 를 막지 않는다", async () => {
    const dir = mkdtempSync(join(root, "git-"))
    // merge 나 rebase 로 들어온 main 의 커밋은 원격(origin/main)에 있어 git 이 답에서 뺀다. hook 은 origin 만이 아니라 모든 원격을 빼라고 묻는다
    const unpushed: Record<string, string[]> = { HEAD: [] }
    const git = unpushedGit(unpushed)
    const push = `git -C ${quote(dir)} push`
    assert.equal(await decide(HOOK, push, {}, "Bash", { git: git.run }), "pass")
    assert.deepEqual(git.calls.at(-1)?.args.slice(-3), ["--not", "--remotes", "--"])
    unpushed.HEAD = ["fix: 새 제목\\n\\n본문"]
    assert.equal(await decide(HOOK, push, {}, "Bash", { git: git.run }), "deny")
    // 다른 원격에 이미 있는 커밋도 git 이 뺀다
    unpushed.HEAD = []
    assert.equal(await decide(HOOK, push, {}, "Bash", { git: git.run }), "pass", "다른 원격에 이미 있는 커밋")
  })

  test("push 에 명시한 원본만 검사하고 삭제나 알 수 없는 대상은 통과한다", async () => {
    const dir = mkdtempSync(join(root, "git-"))
    const git = unpushedGit({ good: [], bad: ["fix: x\\n\\n본문"], HEAD: ["fix: x\\n\\n본문"] })
    const push = async (args: string) => await decide(HOOK, `git -C ${quote(dir)} push ${args}`, {}, "Bash", { git: git.run })
    for (const [args, sources] of [
      ["origin good", ["good"]],
      ["origin good:target", ["good"]],
      ["origin :old", null],
      ["origin --delete old", null],
      ["--tags", null],
      ["--all", null],
      ["--mirror", null],
      ["origin tag v1", null],
      ['origin "$SOURCE"', null],
      ["origin refs/heads/*:refs/heads/*", null],
      ["--unknown origin", null],
    ] as const) {
      git.calls.length = 0
      assert.equal(await push(args), "pass", args)
      // 대상을 확정할 수 없거나 보낼 커밋이 없으면 git 을 묻지 않는다
      assert.deepEqual(
        git.calls.map((c) => c.args),
        sources ? [pushLog(...sources)] : [],
        args,
      )
    }
    for (const [args, sources] of [
      ["origin bad", ["bad"]],
      ["origin bad:target", ["bad"]],
      ["-u origin +bad:target", ["bad"]],
      ["origin good:one bad:two", ["good", "bad"]],
    ] as const) {
      git.calls.length = 0
      assert.equal(await push(args), "deny", args)
      assert.deepEqual(
        git.calls.map((c) => c.args),
        [pushLog(...sources)],
        args,
      )
    }
  })

  test("Git 조회가 실패해도 push 는 통과한다", async () => {
    const failing =
      (code: number): GitRun =>
      () => ({ code, stdout: "" })
    // 없는 저장소(128)와 실패하거나 시간을 넘긴 git(1)
    assert.equal(await decide(HOOK, "git -C /no/such/repository push", {}, "Bash", { git: failing(128) }), "pass")
    assert.equal(await decide(HOOK, "git push", {}, "Bash", { git: failing(1) }), "pass")
  })

  test("다른 도구와 읽지 못한 입력은 통과한다", async () => {
    assert.equal(await decide(HOOK, "git commit -m EOF", {}, "Read"), "pass")
    const r = await runHook(HOOK, "not json")
    assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: "" })
  })
})

// 가짜 orca 응답. worker-list 는 scope 와 page 를 함께 낸다.
const envelope = (result: unknown) => JSON.stringify({ ok: true, result })

const workerList = (rows: { handle: string; dispatch?: string }[], source: string, next?: string) =>
  envelope({
    workers: rows.map((r) => ({ agentTerminalHandle: r.handle, dispatchId: r.dispatch ?? null, terminalState: "active" })),
    scope: { source },
    page: next ? { nextCursor: next } : { nextCursor: null },
  })

const terminalShow = (agentIdentity: string | null) => envelope({ terminal: { handle: "term_x", agentIdentity } })
const runList = (ids: string[], next?: string) => envelope({ runs: ids.map((id, i) => ({ id, updated_at: `2026-10-2${i}T00:00:00Z` })), nextCursor: next ?? null })

const WORKER = { handle: "term_worker-1", dispatch: "ctx_1" }
// 묶인 Run 에 term_worker-1 이 있고, 다른 터미널은 에이전트가 없는 셸이다
const BASE_RULES: FakeRule[] = [
  { args: ["terminal", "show"], stdout: terminalShow(null) },
  { args: ["worker-list"], stdout: workerList([WORKER], "bound") },
]

function fakeOrca(rules: FakeRule[]): FakeBin {
  const dir = mkdtempSync(join(root, "orca-"))
  return fakeBin(dir, "orca", rules, { recordEnv: ["ORCA_TERMINAL_HANDLE"] })
}

// 판정 기억은 호출마다 새 파일이다. 기억을 보는 테스트만 같은 파일을 넘긴다
const sendEnv = (orca: string, extra: Record<string, string> = {}) => ({
  ORCA: orca,
  ORCA_TERMINAL_HANDLE: "term_coordinator",
  ORCH_MACHINE_DIR: mkdtempSync(join(root, "machine-")),
  ...extra,
})

const argvs = (fake: FakeBin) => fake.calls().map((c) => c.argv.join(" "))

describe("block-worker-terminal-send", () => {
  const HOOK = "block-worker-terminal-send.ts"

  test("묶인 Run 의 worker 터미널로 보내면 거부하고 orch worker send 를 안내한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    for (const command of ['orca terminal send --terminal term_worker-1 --text "main 을 합쳐라" --enter', "orca terminal send --terminal=term_worker-1 --text x"]) {
      const v = await verdict(HOOK, command, sendEnv(fake.path))
      assert.equal(v.decision, "deny", command)
      assert.match(v.reason, /term_worker-1/)
      assert.match(v.reason, /orch worker send/)
      assert.match(v.reason, /`orch worker screen term_worker-1`/)
      assert.doesNotMatch(v.reason, /nudge/)
      // 안내하는 호출은 옮긴 .ts 를 node 로 부르는 꼴이다
      assert.ok(v.reason.includes("`orch worker send --dispatch <id> --body ...`"), v.reason)
      assert.doesNotMatch(v.reason, /\.py\b/)
    }
    // 범위를 바꾸려고 ORCA_TERMINAL_HANDLE 을 빼지 않는다
    const handles = fake.calls().map((c) => c.env.ORCA_TERMINAL_HANDLE)
    assert.ok(handles.length > 0)
    assert.deepEqual(new Set(handles), new Set(["term_coordinator"]))
  })

  test("worker 가 아닌 터미널과 send 가 아닌 명령은 통과한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    for (const command of [
      "orca terminal send --terminal term_dev-server --text 'npm run dev' --enter",
      "orca terminal read --terminal term_worker-1",
      'python3 "$SKILL_DIR/scripts/send-to-worker.py" --dispatch ctx_1 --body x',
      'node --disable-warning=ExperimentalWarning "$SKILL_DIR/scripts/send-to-worker.ts" --dispatch ctx_1 --body x',
      "orca terminal read --terminal term_worker-1 --lines 20 && orca terminal send --terminal term_dev --text hi",
      'orca terminal send --terminal term_dev --text "see --terminal term_worker-1"',
    ]) {
      assert.equal(await decide(HOOK, command, sendEnv(fake.path)), "pass", command)
    }
  })

  test("따옴표 안의 문구는 orca 를 조회하지 않고 통과한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    assert.equal(await decide(HOOK, "git commit -m 'orca terminal send --terminal term_worker-1'", sendEnv(fake.path)), "pass")
    assert.deepEqual(argvs(fake), [])
  })

  test("대상이 변수나 명령 치환이면 조회 없이 거부한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    for (const command of [
      'orca terminal send --terminal "$T" --text x',
      "orca terminal send --terminal $(cat handle) --text x",
      'orca terminal send --terminal "term_$X" --text x',
      'orca terminal send --terminal "$T" --enter',
    ]) {
      const v = await verdict(HOOK, command, sendEnv(fake.path))
      assert.equal(v.decision, "deny", command)
      assert.match(v.reason, /handle 을 그대로 적어 다시 부른다/)
      assert.match(v.reason, /첫 화면 승인/)
    }
    assert.deepEqual(argvs(fake), [])
  })

  test("공백 여럿, 따옴표로 감싼 handle, 바로 뒤에 붙은 연결자가 있어도 worker 터미널을 알아보고 거부한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    for (const command of [
      "orca  terminal  send --terminal  term_worker-1 --text x",
      'orca terminal send --terminal "term_worker-1" --text x',
      "orca terminal send --terminal 'term_worker-1' --text x",
      "orca terminal send --text x --terminal term_worker-1",
      ...["; ls", "&& ls", "| cat", ">log", "<in"].map((after) => `orca terminal send --text x --terminal term_worker-1${after}`),
      "(orca terminal send --text x --terminal term_worker-1)",
    ])
      assert.match((await verdict(HOOK, command, sendEnv(fake.path))).reason, /worker 터미널\(term_worker-1\)에/, command)
  })

  test("낱말을 따옴표로 감싸거나 $ORCA 로 부르거나 셸의 -c 글과 명령 치환 안에 둔 send 도 worker 터미널이면 거부한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    const send = "orca terminal send --terminal term_worker-1 --text x"
    for (const command of [
      '"orca" terminal send --terminal term_worker-1 --text x',
      "orca 'terminal' \"send\" --terminal 'term_worker-1' --text x",
      "'/usr/local/bin/orca' terminal send --terminal=term_worker-1 --text x",
      "$ORCA terminal send --terminal term_worker-1 --text x",
      '"$ORCA" terminal send --text "--terminal term_dev" --terminal "term_worker-1"',
      "cd /r && ${ORCA} terminal send --terminal term_worker-1 --text x",
      "FOO=1 $ORCA terminal send --terminal term_worker-1 --text x",
      "if true; then $ORCA terminal send --terminal term_worker-1 --text x; fi",
      `bash -c '${send}'`,
      `sh -c "cd /r; ${send}"`,
      `/bin/bash -euo pipefail -c '${send}'`,
      `bash -c "sh -c '${send}'"`,
      `echo "$(${send})"`,
      `echo "\`${send}\`"`,
      `if [ -z "$(${send} | tail -1)" ]; then ls; fi`,
    ])
      assert.match((await verdict(HOOK, command, sendEnv(fake.path))).reason, /worker 터미널\(term_worker-1\)에/, command)
  })

  test("다른 명령 뒤에 글자 그대로 쓴 send 도 worker 터미널이면 거부한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    for (const command of [
      "ls | xargs -I{} orca terminal send --terminal term_worker-1 --text {}",
      "watch orca terminal send --terminal term_worker-1 --text x",
      "ssh h orca terminal send --terminal term_worker-1 --text x",
    ])
      assert.match((await verdict(HOOK, command, sendEnv(fake.path))).reason, /worker 터미널\(term_worker-1\)에/, command)
  })

  test("새로 읽는 꼴도 대상을 모르거나 원격이면 조회 없이 거부한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    for (const [command, reason] of [
      ['$ORCA terminal send --terminal "$T" --text x', /handle 글자가 아니라/],
      ['bash -c "orca terminal send --terminal $T --text x"', /handle 글자가 아니라/],
      ['"orca" terminal send --terminal term_dev"$X" --text x', /handle 글자가 아니라/],
      ["bash -c 'orca terminal send --text x'", /--terminal. 이 없는/],
      ["$ORCA terminal send --environment srv --terminal term_dev --text x", /원격 서버/],
      ["$ORCA terminal send --terminal term_dev --text --environment srv --enter", /원격 서버/],
    ] as const)
      assert.match((await verdict(HOOK, command, sendEnv(fake.path))).reason, reason, command)
    assert.deepEqual(argvs(fake), [])
  })

  test("새로 읽는 꼴도 worker 가 아닌 터미널이면 통과한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    for (const command of [
      "$ORCA terminal send --terminal term_dev --text 'npm run dev' --enter",
      "bash -c 'orca terminal send --terminal term_dev --text hi'",
      '"orca" terminal send --terminal term_dev --text "--environment srv --terminal term_worker-1"',
      'orca terminal send --terminal term_dev --text="--environment srv"',
      'orca terminal send --terminal term_dev --text "--environment=srv"',
      "orca terminal send --text --terminal term_dev --enter",
      "$ORCA terminal send --text --terminal term_dev --enter",
      '$ORCA terminal send "--terminal=term_dev" --text hi',
      '"$ORCA" terminal send "--terminal=term_dev" "--text=npm run dev" --enter',
      `bash -c "orca terminal send '--terminal' 'term_dev' --text hi"`,
    ])
      assert.equal(await decide(HOOK, command, sendEnv(fake.path)), "pass", command)
  })

  test("인용한 글과 다른 명령의 인자에 든 send 는 orca 를 조회하지 않고 통과한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    const send = "orca terminal send --terminal term_worker-1 --text x"
    for (const command of [
      `echo '${send}'`,
      `echo "bash -c '${send}'"`,
      `grep -rn "${send}" docs`,
      `rg '"orca" terminal send' skills`,
      `git commit -m "worker 에 \\\`${send}\\\` 하지 않는다"`,
      'git commit -m "`orca terminal send` 를 막는다"',
      `git commit -m "$(cat <<'EOF'\n${send}\n$ORCA terminal send --text x\nEOF\n)"`,
      `cat > spec.md <<'EOF'\nbash -c '${send}'\n"orca" terminal send --text x\nEOF`,
      `ls # bash -c '${send}'`,
      "bash -c 'orca terminal read --terminal term_worker-1'",
      "$ORCA terminal list; echo send",
      `bash script.sh '${send}'`,
    ])
      assert.equal(await decide(HOOK, command, sendEnv(fake.path)), "pass", command)
    assert.deepEqual(argvs(fake), [])
  })

  test("되풀이하거나 겹친 긴 명령도 제한 시간 안에 판정한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    // 10만 자 안팎이다. 다른 프로세스 때문에 잠깐 느려진 것은 다시 재어 거른다
    for (const filler of [
      'echo "$(ls)"; '.repeat(8_000),
      "bash -c 'ls a'; ".repeat(7_000),
      `echo '${"가 ".repeat(50_000)}'; `,
      "nohup ".repeat(17_000),
      "bash -x ".repeat(12_500),
      `${"bash -x ".repeat(400)}; `.repeat(30),
    ]) {
      const spent: number[] = []
      do spent.push((await verdict(HOOK, `${filler}$ORCA terminal send --text x`, sendEnv(fake.path))).ms)
      while (spent.at(-1)! >= 1_000 && spent.length < 3)
      assert.ok(spent.at(-1)! < 1_000, `${filler.slice(0, 20)}: ${spent.join(", ")}ms`)
    }
  })

  test("handle 뒤에 변수나 글자가 붙은 값은 앞부분만 읽지 않고 조회 없이 거부한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    for (const target of ["term_dev$X", 'term_dev"$X"', "term_dev.1"])
      assert.match((await verdict(HOOK, `orca terminal send --terminal ${target} --text x`, sendEnv(fake.path))).reason, /handle 글자가 아니라/, target)
    assert.deepEqual(argvs(fake), [])
  })

  test("원격 옵션에 값을 붙이거나 값을 빠뜨려도 거부한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    for (const option of ["--environment=srv", "--pairing-code=x", "--environment"])
      assert.match((await verdict(HOOK, `orca terminal send --terminal term_dev --text x ${option}`, sendEnv(fake.path))).reason, /원격 서버/, option)
  })

  test("--terminal 이 없으면 거부한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    const v = await verdict(HOOK, "orca terminal send --text x --enter", sendEnv(fake.path))
    assert.equal(v.decision, "deny")
    assert.match(v.reason, /--terminal/)
  })

  test("--environment 나 --pairing-code 로 원격에 보내면 거부한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    for (const command of ["orca terminal send --environment srv --terminal term_abc --text x", "orca terminal send --pairing-code 'orca://pair?x' --terminal term_abc --text x"]) {
      const v = await verdict(HOOK, command, sendEnv(fake.path))
      assert.equal(v.decision, "deny", command)
      assert.match(v.reason, /원격 서버/)
      assert.match(v.reason, /그 서버의 셸/)
    }
  })

  test("조회 응답이 잘못되면 거부한다", async () => {
    for (const [name, rule] of [
      ["workers 가 null", { args: ["worker-list"], stdout: envelope({ workers: null, scope: { source: "all" } }) }],
      ["JSON 이 아니고 종료 코드 1", { args: ["worker-list"], stdout: "not json", code: 1 }],
      ["JSON 이 아니고 종료 코드 0", { args: ["worker-list"], stdout: "not json" }],
    ] as const) {
      const fake = fakeOrca([rule])
      const v = await verdict(HOOK, "orca terminal send --terminal term_worker-1 --text x", sendEnv(fake.path))
      assert.equal(v.decision, "deny", name)
      assert.match(v.reason, /조회가 실패했다/, name)
      assert.match(v.reason, /handle 을 그대로 적어 다시 부른다/, name)
    }
  })

  test("scope 가 all 이면 worker-list 다음 페이지까지 읽고 run-list 는 부르지 않는다", async () => {
    const fake = fakeOrca([
      { args: ["worker-list", "--cursor", "w2"], stdout: workerList([{ handle: "term_far", dispatch: "ctx_9" }], "all") },
      { args: ["worker-list"], stdout: workerList([WORKER], "all", "w2") },
      { args: ["run-list"], stdout: runList(["run_a"]) },
    ])
    assert.equal(await decide(HOOK, "orca terminal send --terminal term_far --text x", sendEnv(fake.path)), "deny")
    assert.ok(
      argvs(fake).some((a) => a.includes("worker-list") && a.includes("--cursor w2")),
      argvs(fake).join("\n"),
    )
    assert.ok(!argvs(fake).some((a) => a.includes("run-list")), argvs(fake).join("\n"))
    // all 범위의 어느 살아 있는 상태에도 없는 에이전트 터미널은 worker 가 아니다. run-list 는 부르지 않는다
    const other = fakeOrca([
      { args: ["terminal", "show"], stdout: terminalShow("claude") },
      { args: ["worker-list"], stdout: workerList([WORKER], "all") },
    ])
    assert.equal(await decide(HOOK, "orca terminal send --terminal term_dev --text x", sendEnv(other.path)), "pass")
    assert.deepEqual(
      argvs(other).filter((a) => !a.includes("worker-list")),
      ["terminal show --terminal term_dev --json"],
    )
  })

  test("bound 범위에 없고 에이전트가 없는 셸이면 run-list 없이 통과한다", async () => {
    const fake = fakeOrca([
      { args: ["terminal", "show"], stdout: terminalShow(null) },
      { args: ["worker-list"], stdout: workerList([], "bound") },
      { args: ["run-list"], stdout: runList(["run_a"]) },
    ])
    assert.equal(await decide(HOOK, "orca terminal send --terminal term_shell --text ls --enter", sendEnv(fake.path)), "pass")
    assert.ok(argvs(fake).includes("terminal show --terminal term_shell --json"), argvs(fake).join("\n"))
    assert.ok(!argvs(fake).some((a) => a.includes("run-list")), argvs(fake).join("\n"))
  })

  test("bound 범위에 없고 에이전트 터미널이면 run-list 둘째 페이지의 Run 까지 찾아 거부한다", async () => {
    const fake = fakeOrca([
      { args: ["terminal", "show"], stdout: terminalShow("claude") },
      { args: ["run-list", "--cursor", "r2"], stdout: runList(["run_b"]) },
      { args: ["run-list"], stdout: runList(["run_a"], "r2") },
      { args: ["worker-list", "--run", "run_b"], stdout: workerList([{ handle: "term_other", dispatch: "ctx_b" }], "flag") },
      { args: ["worker-list", "--run", "run_a"], stdout: workerList([], "flag") },
      { args: ["worker-list"], stdout: workerList([], "bound") },
    ])
    const v = await verdict(HOOK, "orca terminal send --terminal term_other --text x", sendEnv(fake.path))
    assert.equal(v.decision, "deny")
    assert.match(v.reason, /term_other/)
    const calls = argvs(fake)
    assert.ok(
      calls.some((a) => a.includes("run-list") && a.includes("--cursor r2")),
      calls.join("\n"),
    )
    assert.ok(
      calls.some((a) => a.includes("worker-list --run run_b")),
      calls.join("\n"),
    )
  })

  test("에이전트 터미널이지만 어느 Run 에도 없으면 통과한다", async () => {
    const fake = fakeOrca([
      { args: ["terminal", "show"], stdout: terminalShow("claude") },
      { args: ["run-list"], stdout: runList(["run_a", "run_b"]) },
      { args: ["worker-list", "--run"], stdout: workerList([{ handle: "term_someone" }], "flag") },
      { args: ["worker-list"], stdout: workerList([], "bound") },
    ])
    assert.equal(await decide(HOOK, "orca terminal send --terminal term_me --text x", sendEnv(fake.path)), "pass")
    const calls = argvs(fake)
    for (const run of ["run_a", "run_b"])
      assert.ok(
        calls.some((a) => a.includes(`--run ${run}`)),
        calls.join("\n"),
      )
  })

  test("terminal show 나 run-list 가 실패하면 거부한다", async () => {
    for (const [name, rules] of [
      [
        "terminal show 종료 코드 1",
        [
          { args: ["terminal", "show"], stdout: "", code: 1 },
          { args: ["worker-list"], stdout: workerList([], "bound") },
        ],
      ],
      [
        "run-list 종료 코드 1",
        [
          { args: ["terminal", "show"], stdout: terminalShow("codex") },
          { args: ["run-list"], stdout: "", code: 1 },
          { args: ["worker-list"], stdout: workerList([], "bound") },
        ],
      ],
    ] as const) {
      const fake = fakeOrca([...rules])
      const v = await verdict(HOOK, "orca terminal send --terminal term_x --text x", sendEnv(fake.path))
      assert.equal(v.decision, "deny", name)
      assert.match(v.reason, /조회가 실패했다/, name)
    }
  })

  test("terminal show 가 실패한 채 셸로 보이는 답을 내거나 terminal 이 객체가 아니면 거부한다", async () => {
    for (const [stdout, code] of [
      [terminalShow(null), 1],
      [envelope({ terminal: "term_x" }), 0],
    ] as const) {
      const fake = fakeOrca([
        { args: ["terminal", "show"], stdout, code },
        { args: ["worker-list"], stdout: workerList([], "bound") },
      ])
      const v = await verdict(HOOK, "orca terminal send --terminal term_x --text x", sendEnv(fake.path))
      assert.equal(v.decision, "deny", stdout)
      assert.match(v.reason, /조회가 실패했다/, stdout)
    }
  })

  test("agentIdentity 가 없거나 빈 글이면 에이전트가 없는 셸로 보고 다른 Run 을 조회하지 않는다", async () => {
    for (const stdout of [terminalShow(""), envelope({ terminal: { handle: "term_x" } })]) {
      const fake = fakeOrca([
        { args: ["terminal", "show"], stdout },
        { args: ["worker-list"], stdout: workerList([], "bound") },
        { args: ["run-list"], stdout: "", code: 1 },
      ])
      assert.equal(await decide(HOOK, "orca terminal send --terminal term_x --text x", sendEnv(fake.path)), "pass", stdout)
    }
  })

  test("worker 로 찾은 터미널은 worker 가 아니라고 기억하지 않아 다시 보내도 거부한다", async () => {
    const fake = fakeOrca([
      { args: ["worker-list", "--terminal-state", "retained"], stdout: workerList([{ handle: "term_old", dispatch: "ctx_old" }], "bound") },
      { args: ["worker-list"], stdout: workerList([], "bound") },
      { args: ["terminal", "show"], stdout: terminalShow("claude") },
    ])
    const env = sendEnv(fake.path)
    for (const text of ["x", "y"]) assert.match((await verdict(HOOK, `orca terminal send --terminal term_old --text ${text}`, env)).reason, /worker 터미널\(term_old\)에/, text)
  })

  test("한도 값이 비었거나 음수이면 기본 한도로 조회한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    for (const budget of ["", "-5"]) assert.equal(await decide(HOOK, "orca terminal send --terminal term_dev --text x", sendEnv(fake.path, { ORCH_SEND_HOOK_BUDGET_MS: budget })), "pass", budget)
  })

  test("terminal show 만 끝나지 않아도 한도에 거부하고 이번 호출의 조회 수만 알린다", async () => {
    const fake = fakeOrca(BASE_RULES)
    const env = sendEnv(fake.path, { ORCH_SEND_HOOK_BUDGET_MS: "300" })
    for (const round of [1, 2]) {
      const v = await verdict(HOOK, "orca terminal send --terminal term_x --text x", env, "Bash", { hang: "show" })
      assert.match(v.reason, /시간 초과, 경과 \d{3,4}ms, 조회 2회, 완료 1회, 마지막 orca terminal show --terminal term_x, 찾은 Run 0개/, `${round}번째`)
    }
  })

  test("조회가 시간 한도를 넘기면 거부하고 TERM 을 무시하는 자식도 기다리지 않는다", async () => {
    // 끝나지 않는 orca 조회. TERM 을 무시하는 자식처럼 runAsync 가 돌아오지 않는다
    const fake = fakeOrca(BASE_RULES)
    const v = await verdict(HOOK, "orca terminal send --terminal term_x --text x", sendEnv(fake.path, { ORCH_SEND_HOOK_BUDGET_MS: "500" }), "Bash", { hang: true })
    assert.equal(v.decision, "deny")
    assert.match(v.reason, /시간 초과/)
    assert.match(v.reason, /찾은 Run \d+개, 남은 Run \d+개/)
    assert.match(v.reason, /조회 \d+회, 완료 \d+회, 마지막 orca orchestration worker-list/)
    assert.match(v.reason, /orch worker adopt/)
    // 한도 500ms 에 끊는다. 조회나 KILL 유예(10초)를 기다리면 넘는다
    assert.ok(v.ms < 3_000, `hook 이 ${v.ms}ms 걸렸다`)
  })

  test("끝난 dispatch 의 남은 터미널은 active 밖의 살아 있는 상태에서 바로 찾아 이어받기를 안내한다", async () => {
    const fake = fakeOrca([
      { args: ["worker-list", "--terminal-state", "active"], stdout: workerList([], "bound") },
      {
        args: ["worker-list", "--terminal-state", "retained"],
        stdout: envelope({ workers: [{ agentTerminalHandle: "term_old", dispatchId: "ctx_old", dispatchStatus: "failed", terminalState: "retained" }], scope: { source: "bound" } }),
      },
      { args: ["worker-list"], stdout: workerList([], "bound") },
      { args: ["terminal", "show"], stdout: terminalShow("claude") },
      { args: ["run-list"], code: 1 },
    ])
    const v = await verdict(HOOK, "orca terminal send --terminal term_old --text resume", sendEnv(fake.path))
    assert.equal(v.decision, "deny")
    assert.match(v.reason, /worker 터미널\(term_old\)/)
    assert.match(v.reason, /orch worker adopt/)
    assert.ok(!argvs(fake).some((args) => /run-list/.test(args)), argvs(fake).join("\n"))
  })

  test("에이전트 터미널은 살아 있는 터미널 상태만 읽고 released 와 상태 없는 전체 목록은 읽지 않는다", async () => {
    const fake = fakeOrca([
      { args: ["terminal", "show"], stdout: terminalShow("claude") },
      { args: ["worker-list"], stdout: workerList([WORKER], "all") },
    ])
    assert.equal(await decide(HOOK, "orca terminal send --terminal term_dev --text x", sendEnv(fake.path)), "pass")
    const states = argvs(fake)
      .filter((a) => a.includes("worker-list"))
      .map((a) => /--terminal-state (\S+)/.exec(a)?.[1] ?? "(없음)")
    assert.deepEqual([...states].sort(), ["active", "reclaimable", "release_pending", "release_unknown", "retained"])
  })

  test("worker 가 아니라고 정한 터미널은 기한 안에 active 만 다시 읽는다", async () => {
    const fake = fakeOrca([
      { args: ["terminal", "show"], stdout: terminalShow("claude") },
      { args: ["run-list"], stdout: runList(["run_a"]) },
      { args: ["worker-list"], stdout: workerList([], "bound") },
    ])
    const env = sendEnv(fake.path)
    assert.equal(await decide(HOOK, "orca terminal send --terminal term_demo --text x", env), "pass")
    const first = argvs(fake).length
    assert.ok(
      argvs(fake).some((a) => a.includes("run-list")),
      argvs(fake).join("\n"),
    )
    assert.equal(await decide(HOOK, "orca terminal send --terminal term_demo --text y", env), "pass")
    assert.deepEqual(
      argvs(fake)
        .slice(first)
        .map((a) => /--terminal-state (\S+)/.exec(a)?.[1] ?? a),
      ["active"],
    )
    // 그사이 worker 가 되면 active 에서 찾아 거부한다
    fake.setRules([{ args: ["worker-list", "--terminal-state", "active"], stdout: workerList([{ handle: "term_demo", dispatch: "ctx_new" }], "bound") }])
    assert.equal(await decide(HOOK, "orca terminal send --terminal term_demo --text z", env), "deny")
    // 기한이 지나면 다시 모두 읽는다
    fake.setRules([
      { args: ["terminal", "show"], stdout: terminalShow("claude") },
      { args: ["run-list"], stdout: runList(["run_a"]) },
      { args: ["worker-list"], stdout: workerList([], "bound") },
    ])
    const before = argvs(fake).length
    assert.equal(await decide(HOOK, "orca terminal send --terminal term_demo --text w", { ...env, ORCH_SEND_HOOK_CACHE_SEC: "0" }), "pass")
    assert.ok(
      argvs(fake)
        .slice(before)
        .some((a) => a.includes("run-list")),
      argvs(fake).join("\n"),
    )
  })

  test("공유 캐시의 끝난 Run 은 건너뛰되 넘겨받은 대상 handle 이 있으면 새로 읽어 거부한다", async () => {
    const old = "2000-01-01T00:00:00Z"
    const fake = fakeOrca([
      { args: ["terminal", "show"], stdout: terminalShow("claude") },
      {
        args: ["run-list"],
        stdout: envelope({
          runs: [
            { id: "run_old", updated_at: old },
            { id: "run_target", updated_at: old },
          ],
        }),
      },
      { args: ["worker-list", "--run", "run_old"], stdout: workerList([{ handle: "term_closed", dispatch: "ctx_closed" }], "flag") },
      { args: ["worker-list", "--run", "run_target"], stdout: workerList([{ handle: "term_taken", dispatch: "ctx_taken" }], "flag") },
      { args: ["worker-list"], stdout: workerList([], "bound") },
    ])
    const env = sendEnv(fake.path)
    const previous = { ORCA: process.env.ORCA, ORCH_MACHINE_DIR: process.env.ORCH_MACHINE_DIR }
    try {
      process.env.ORCA = fake.path
      process.env.ORCH_MACHINE_DIR = env.ORCH_MACHINE_DIR
      const cache = new WorkerRunCache()
      for (const [id, handle, dispatchId] of [
        ["run_old", "term_closed", "ctx_closed"],
        ["run_target", "term_taken", "ctx_taken"],
      ])
        cache.remember({ id, updated_at: old }, [{ agentTerminalHandle: handle, dispatchId, dispatchStatus: "completed", workerState: "succeeded" }])
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    const v = await verdict(HOOK, "orca terminal send --terminal term_taken --text resume", env)
    assert.equal(v.decision, "deny")
    assert.match(v.reason, /worker 터미널\(term_taken\)/)
    const oldCalls = argvs(fake).filter((line) => line.includes("--run run_old"))
    assert.ok(oldCalls.length > 0 && oldCalls.every((line) => line.includes("--limit 1") && !line.includes("--limit 100")))
    assert.ok(argvs(fake).some((line) => line.includes("--run run_target") && line.includes("--limit 100")))
    const before = argvs(fake).length
    assert.equal(await decide(HOOK, "orca terminal send --terminal term_unrelated --text x", env), "pass")
    const later = argvs(fake)
      .slice(before)
      .filter((line) => line.includes("--run "))
    assert.ok(later.length > 0 && later.every((line) => line.includes("--limit 1") && !line.includes("--limit 100")))
  })

  test("저장한 뒤 생긴 dispatch 의 터미널은 캐시로 건너뛰지 않고 거부한다", async () => {
    const old = "2000-01-01T00:00:00Z"
    const fake = fakeOrca([
      { args: ["terminal", "show"], stdout: terminalShow("claude") },
      { args: ["run-list"], stdout: envelope({ runs: [{ id: "run_old", updated_at: old }] }) },
      { args: ["worker-list", "--run", "run_old"], stdout: workerList([{ handle: "term_new", dispatch: "ctx_new" }], "flag") },
      { args: ["worker-list"], stdout: workerList([], "bound") },
    ])
    const env = sendEnv(fake.path)
    const previous = { ORCA: process.env.ORCA, ORCH_MACHINE_DIR: process.env.ORCH_MACHINE_DIR }
    try {
      process.env.ORCA = fake.path
      process.env.ORCH_MACHINE_DIR = env.ORCH_MACHINE_DIR
      new WorkerRunCache().remember({ id: "run_old", updated_at: old }, [{ agentTerminalHandle: "term_closed", dispatchId: "ctx_old", dispatchStatus: "completed", workerState: "succeeded" }])
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    const v = await verdict(HOOK, "orca terminal send --terminal term_new --text resume", env)
    assert.equal(v.decision, "deny")
    assert.match(v.reason, /worker 터미널\(term_new\)/)
    assert.ok(argvs(fake).some((line) => line.includes("--run run_old") && line.includes("--limit 100")))
  })

  test("resource 에만 남은 터미널 handle 도 worker 로 판정한다", async () => {
    const fake = fakeOrca([{ args: ["worker-list"], stdout: envelope({ workers: [{ dispatchId: "ctx_x", resource: { terminalHandle: "term_old" } }], scope: { source: "bound" } }) }])
    assert.match((await verdict(HOOK, "orca terminal send --terminal term_old --text hi", sendEnv(fake.path))).reason, /worker 터미널\(term_old\)/)
  })

  test("남은 시간이 0 이면 orca 를 부르지 않고 거부한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    const v = await verdict(HOOK, "orca terminal send --terminal term_worker-1 --text x", sendEnv(fake.path, { ORCH_SEND_HOOK_BUDGET_MS: "0" }))
    assert.equal(v.decision, "deny")
    assert.match(v.reason, /시간 초과/)
    assert.deepEqual(argvs(fake), [])
  })

  test("다른 도구와 읽지 못한 입력은 통과한다", async () => {
    const fake = fakeOrca(BASE_RULES)
    assert.equal(await decide(HOOK, "orca terminal send --terminal term_worker-1 --text x", sendEnv(fake.path), "Read"), "pass")
    const r = await runHook(HOOK, "not json", sendEnv(fake.path))
    assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: "" })
  })
})

describe("block-worker-terminal-send 의 첫 화면 승인", () => {
  const HOOK = "block-worker-terminal-send.ts"
  const ENTER = "orca terminal send --terminal term_worker-1 --enter"

  const withShow = (show: string, code = 0) =>
    fakeOrca([
      { args: ["worker-show"], stdout: show, code },
      { args: ["worker-list"], stdout: workerList([WORKER], "bound") },
    ])

  test("첫 화면 대기에서 --enter 만 보내면 통과한다", async () => {
    for (const show of [envelope({ observation: { agentWait: { reason: "agent-trust-workspace" } } }), envelope({ projection: { stage: { detail: "agent-trust-workspace" } } })]) {
      const fake = withShow(show)
      assert.equal(await decide(HOOK, ENTER, sendEnv(fake.path)), "pass", show)
      assert.equal(await decide(HOOK, "orca terminal send --enter --terminal=term_worker-1", sendEnv(fake.path)), "pass", show)
      assert.ok(argvs(fake).includes("orchestration worker-show --dispatch ctx_1 --full --json"), argvs(fake).join("\n"))
    }
  })

  test("업데이트, 작업 폴더, hook 확인 화면에서도 --enter 만 보내면 통과한다", async () => {
    for (const reason of ["agent-update-prompt", "agent-cwd-prompt", "agent-hooks-review-prompt"])
      assert.equal(await decide(HOOK, ENTER, sendEnv(withShow(envelope({ observation: { agentWait: { reason } } })).path)), "pass", reason)
  })

  test("첫 화면이어도 --enter 가 없거나 앞 조각이 본문을 보내면 거부한다", async () => {
    const fake = withShow(envelope({ observation: { agentWait: { reason: "agent-trust-workspace" } } }))
    for (const command of ["orca terminal send --terminal term_worker-1", `orca terminal send --terminal term_worker-1 --text x && ${ENTER}`])
      assert.equal(await decide(HOOK, command, sendEnv(fake.path)), "deny", command)
  })

  test("worker 행에 dispatchId 가 없으면 첫 화면인지 묻지 않고 거부한다", async () => {
    const fake = fakeOrca([
      { args: ["worker-show"], stdout: envelope({ observation: { agentWait: { reason: "agent-trust-workspace" } } }) },
      { args: ["worker-list"], stdout: workerList([{ handle: "term_worker-1" }], "bound") },
    ])
    assert.match((await verdict(HOOK, ENTER, sendEnv(fake.path))).reason, /dispatchId 가 없다/)
    assert.ok(!argvs(fake).some((a) => a.includes("worker-show")), argvs(fake).join("\n"))
  })

  test("첫 화면이어도 본문을 보내면 거부한다", async () => {
    const fake = withShow(envelope({ observation: { agentWait: { reason: "agent-trust-workspace" } } }))
    for (const command of [
      'orca terminal send --terminal term_worker-1 --text "1" --enter',
      '"orca" terminal send --terminal term_worker-1 "--text=1" --enter',
      "orca terminal send --terminal term_worker-1 --interrupt --enter",
      "orca terminal send --terminal term_worker-1 --enter && orca terminal send --terminal term_worker-1 --text x",
    ]) {
      assert.equal(await decide(HOOK, command, sendEnv(fake.path)), "deny", command)
    }
  })

  test("판정 중 예상 밖 예외가 나도 hook 이 죽지 않고 거부한다", async () => {
    // 아주 깊게 중첩된 agentWait 는 JSON.parse 는 읽지만 판정의 JSON.stringify 가 호출 스택을 넘겨 RangeError 를 던진다.
    // 조회 실패(LookupFailure)로 분류되지 않는 예외다
    const depth = 200_000
    const deep = `{"ok":true,"result":{"observation":{"agentWait":${"[".repeat(depth)}${"]".repeat(depth)}}}}`
    const v = await verdict(HOOK, ENTER, sendEnv(withShow(deep).path))
    assert.equal(v.decision, "deny")
    assert.match(v.reason, /예상 밖 오류가 났다: Maximum call stack size exceeded/)
  })

  test("일하는 단계이거나 단계를 읽지 못하면 거부한다", async () => {
    for (const [show, code] of [
      [envelope({ observation: { agentWait: null }, projection: { stage: { detail: "input_accepted" } } }), 0],
      [envelope({ observation: { status: "live" } }), 0],
      ["not json", 1],
      [JSON.stringify({ result: null }), 0],
    ] as const) {
      const v = await verdict(HOOK, ENTER, sendEnv(withShow(show, code).path))
      assert.equal(v.decision, "deny", show)
      assert.match(v.reason, /첫 화면 승인이면 handle 을 그대로 적어 다시 부른다/, show)
    }
  })
})

describe("block-approval-press", () => {
  const HOOK = "block-approval-press.ts"
  const SCRIPT = "/plugin/extensions/work-board/bin/approvals.ts"

  test("창 전용 press 호출은 앞에 cd 나 따옴표 경로가 붙어도 거부한다", async () => {
    for (const command of [
      `node ${SCRIPT} press demo 1 approve --origin person --repo /r`,
      `node --disable-warning=ExperimentalWarning "${SCRIPT}" press demo 1 approve --origin x`,
      `cd /r && node ${SCRIPT} press demo 1 revise --note=고쳐 --origin x`,
      `node ${SCRIPT}\tpress demo 1 approve --origin x`,
      `node ${SCRIPT} --repo /r press demo 1 approve --origin x`,
      `node --disable-warning=ExperimentalWarning '${SCRIPT}' --origin x press demo 1 approve`,
      `echo ok; node ${SCRIPT} press demo 1 approve --origin x`,
      `node ${SCRIPT} --note="press it" press demo 1 approve --origin x`,
      `node ${SCRIPT} 'press' demo 1 approve --origin x`,
      `node ${SCRIPT} "press" demo 1 approve --origin x`,
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
    assert.match((await verdict(HOOK, `node ${SCRIPT} press a 1 approve --origin x`)).reason, /사람이 보드 창에서 누른 버튼/)
  })

  test("where, self, 파일을 여는 명령, 따옴표와 heredoc 안의 글은 통과한다", async () => {
    for (const command of [
      `node ${SCRIPT} where --repo /r`,
      `node ${SCRIPT} self --live`,
      "grep press skills/orch/scripts/lib/approvals.ts",
      "cat skills/orch/scripts/lib/approvals.ts | grep press",
      'echo "approvals.ts press"',
      "git commit -m 'approvals.ts press 를 막는다'",
      "git commit -m \"$(cat <<'EOF'\nfeat: node approvals.ts press 를 거부한다\nEOF\n)\"",
      "node X/approvals.ts pressure",
      `node ${SCRIPT} where --note="press it"`,
      `node ${SCRIPT} where --repo /r && echo "press"`,
      "node tools/check.ts press && cat lib/approvals.ts",
      "orch board approval check demo --version 1",
    ])
      assert.equal(await decide(HOOK, command), "pass", command)
  })

  test("다른 도구와 읽지 못한 입력은 통과한다", async () => {
    assert.equal(await decide(HOOK, `node ${SCRIPT} press a 1 approve --origin x`, {}, "Read"), "pass")
    assert.deepEqual({ ...(await runHook(HOOK, "not json")), ms: 0 }, { code: 0, stdout: "", stderr: "", ms: 0 })
  })
})

describe("require-spec-line", () => {
  const HOOK = "require-spec-line.ts"
  const LINE = "지시서 /repo/.orch/specs/spec-a.md 를 끝까지 읽고 수행한다. push 는 허락했다. 못 읽으면 escalation 으로 알린다."

  test("같은 Task 직접 재시도는 거부하고 wrapper 와 인용은 통과한다", async () => {
    assert.equal(await decide(HOOK, "orca orchestration worker-start --task task_x --retry-of ctx_x"), "deny")
    assert.equal(await decide(HOOK, "orca orchestration worker-start --task=task_x --terminal term_x"), "deny")
    assert.equal(await decide(HOOK, "orch worker launch --spec /repo/s.md --task task_x --retry-of ctx_x -- --agent codex"), "pass")
    assert.equal(await decide(HOOK, "echo 'orca orchestration worker-start --task task_x'"), "pass")
  })

  test("인용된 명령·task 옵션도 검사하고 echo 의 명령 설명은 통과한다", async () => {
    for (const command of [
      'orca orchestration "worker-start" "--task" task_x',
      '"orca" orchestration worker-start "--task=task_x"',
      "command orca orchestration worker-start --task task_x",
      "env A=x orca orchestration worker-start --task task_x",
      "env -u A orca orchestration worker-start --task task_x",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
    assert.equal(await decide(HOOK, "echo orca orchestration worker-start --task task_x"), "pass")
    const reason = (await verdict(HOOK, "orca orchestration worker-start --task task_x")).reason
    assert.match(reason, /ready/)
    assert.match(reason, /failed.*blocked/)
  })

  test("조각 끝 주석의 --task 는 옵션으로 읽지 않는다", async () => {
    assert.equal(await decide(HOOK, 'orca orchestration worker-start --spec "$LINE" # --task 는 쓰지 않는다'), "pass")
    assert.equal(await decide(HOOK, "orca orchestration worker-start --task t # 다시 연다"), "deny")
  })

  test("전역 옵션과 셸 제어문으로 감싼 직접 재시도도 거부한다", async () => {
    for (const command of [
      "orca --json orchestration worker-start --task t",
      "( orca orchestration worker-start --task t )",
      "if orca orchestration worker-start --task t; then echo done; fi",
      "if true; then orca orchestration worker-start --task t; fi",
      "time orca orchestration worker-start --task t",
      "time -p command orca --full --json orchestration worker-start --task=t",
    ])
      assert.equal(await decide(HOOK, command), "deny", command)
    assert.equal(await decide(HOOK, "echo time orca --json orchestration worker-start --task t"), "pass")
  })

  test("글자 그대로 넣은 지시 본문은 거부한다", async () => {
    for (const command of [
      'orca orchestration worker-start --spec "a.ts 를 고치고 PR 을 연다"',
      "orca orchestration worker-start --spec /repo/.orch/specs/spec-a.md",
      "orca orchestration worker-start --spec '지시서 /repo/spec-a.md 를 읽는다'",
    ]) {
      assert.equal(await decide(HOOK, command), "deny", command)
    }
  })

  test("거부 이유는 orch spec line 으로 만드는 꼴을 안내한다", async () => {
    const v = await verdict(HOOK, 'orca orchestration worker-start --spec "본문"')
    assert.equal(v.decision, "deny")
    assert.ok(v.reason.includes('"$(orch spec line "$SPEC" --require-permission)"'), v.reason)
    assert.doesNotMatch(v.reason, /\.py\b/)
  })

  test("spec-line 꼴과 실행해야 알 수 있는 값은 통과한다", async () => {
    for (const command of [
      `orca orchestration worker-start --spec "${LINE}"`,
      `orca orchestration worker-start --spec='${LINE}'`,
      'orca orchestration worker-start --spec "$LINE"',
      'orca orchestration worker-start --spec "$(python3 "$SKILL_DIR/scripts/spec-line.py" "$SPEC")"',
      'orca orchestration worker-start --spec "$(node --disable-warning=ExperimentalWarning "$SKILL_DIR/scripts/spec-line.ts" "$SPEC")"',
      'orca orchestration worker-start --spec "$(orch spec line "$SPEC" --require-permission)"',
      'python3 "$SKILL_DIR/scripts/launch-worker.py" --spec "$SPEC" --repo /repo --name a -- --task t1',
      'orca orchestration task-create --spec "본문"',
      "git commit -m 'orchestration worker-start --spec 본문 금지'",
      "git commit -F - <<'EOF'\norchestration worker-start --spec 값을 검사한다\nEOF",
      "rg -n 'orchestration worker-start' skills/orch/ | grep -- '--spec x'",
    ]) {
      assert.equal(await decide(HOOK, command), "pass", command)
    }
  })
})

describe("hooks.json", () => {
  test("워크트리 만들기는 60초, Bash 진입점은 25초, 스펙 승인 카드는 90초, 나머지 hook 은 10초이고 Bash 규칙은 따로 등록하지 않는다", async () => {
    const config = JSON.parse(readFileSync(join(HOOKS, "hooks.json"), "utf8"))
    // 이벤트 종류와 관계없이 등록된 command 훅을 함께 본다
    const hooks: { command: string; timeout: number }[] = Object.values(config.hooks as Record<string, { hooks: unknown[] }[]>)
      .flat()
      .flatMap((e) => e.hooks) as { command: string; timeout: number }[]
    // block-idle-stop.ts 는 Codex 전용 Stop 훅이라 codex-hooks.json 에만 있다(plugin-manifest.spec.ts 가 본다)
    const scripts = readdirSync(HOOKS).filter((f) => f.endsWith(".ts") && !f.endsWith(".spec.ts") && f !== "shell-text.ts" && f !== "block-idle-stop.ts")
    assert.ok(scripts.length > 0)
    for (const script of scripts) {
      const command = `node --disable-warning=ExperimentalWarning "\${CLAUDE_PLUGIN_ROOT}/skills/orch/hooks/${script}"`
      const entry = hooks.find((h) => h.command === command)
      if (BASH_RULES.some((rule) => rule.file === script)) {
        assert.equal(entry, undefined, `${script} 는 lib/bash-rules.ts 의 목록에만 둔다`)
        continue
      }
      assert.ok(entry, `${script} 를 부르는 명령이 없다: ${hooks.map((h) => h.command).join("\n")}`)
      // 스펙 승인 카드는 worker 판정 조회가 10초를 넘긴 적이 있어(lib/board/approvals.ts 의 WORKER_LOOKUP_MS) 90초다
      // orca worktree create 의 45초가 지난 뒤 git 폴백이 끝나게 WorktreeCreate 만 60초다
      // Bash 진입점은 규칙의 제한 시간 10초를 두 번(먼저 도는 규칙과 승인을 쓰는 규칙) 기다릴 수 있다
      const timeouts: Record<string, number> = { "worktree-create.ts": 60, "bash-gate.ts": 25, "spec-approval-card.ts": 90 }
      assert.equal(entry.timeout, timeouts[script] ?? 10, script)
    }
    for (const h of hooks) {
      const file = h.command.match(/orch\/hooks\/([^"]+)"/)?.[1] ?? ""
      assert.ok(existsSync(join(HOOKS, file)), `${h.command} 의 파일이 없다`)
    }
  })
})
