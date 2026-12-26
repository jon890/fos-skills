// githooks/dispatch.mjs 의 판단(runHook)을 가짜 exec 로 본다. git, 검사기, 원래 훅을 띄우지 않는다(사용자 결정 2026-12-14).
// 검사기 사본의 뜻(스테이징한 더한 줄만 보기, 제외 목록, 경고)은 export-only-skills/korean-check/tests/check-diff.spec.ts 의 --staged 가,
// 비공개 낱말 검사기의 뜻은 scripts/lib/private-words.spec.ts 가 본다. 여기서는 그 결과를 받은 훅이 거절, 통과, 이어 부르기를 고르는지만 본다.

import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { processContext, runHook } from "./dispatch.mjs"

type Done = { status: number | null; stdout?: string; stderr?: string; error?: { code?: string; message: string }; signal?: string | null }
type Call = { command: string; args: string[]; opts: { env?: Record<string, string | undefined>; stdio?: string; cwd?: string } }
type Answer = (call: Call) => Done | undefined

const BANNED_OUT = 'doc.md:1: 금지어 "스윕" (열 1, 걸린 글자 "스윕") — 권장: 전수 검사\n'
const DOT_OUT = "docs/a.md:1  실패 [DOT] 가운뎃점\n"
const OFF = /orch config set worker\.commit_check false/

let tmp = ""
let hooks = ""
let gitDir = ""
let common = ""
let cwd = ""

function put(path: string, text = "", mode = 0o644): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  chmodSync(path, mode)
  return path
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "dispatch-")))
  hooks = join(tmp, "admin", "orch-hooks")
  gitDir = join(tmp, "admin")
  common = join(tmp, "proj", ".git")
  cwd = join(tmp, "wt")
  mkdirSync(cwd, { recursive: true })
  mkdirSync(join(common, "hooks"), { recursive: true })
  put(join(hooks, "korean-check", "scripts", "check.ts"))
  put(join(hooks, "private-words.ts"))
  put(join(hooks, "plan", "plan_folders.ts"))
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

// 기본 답: git 은 이 임시 폴더의 저장소처럼 답하고, 검사기는 발견 없이 0 이다. answers 가 먼저 답한다
function hook(name: string, opts: { args?: string[]; env?: Record<string, string | undefined>; answers?: Answer[]; nodeVersion?: string; staged?: string[] | null; config?: string } = {}) {
  const calls: Call[] = []
  let stderr = ""
  const exec = (command: string, args: string[], callOpts: Call["opts"]): Done => {
    const call = { command, args, opts: callOpts }
    calls.push(call)
    for (const answer of opts.answers ?? []) {
      const done = answer(call)
      if (done) return done
    }
    if (command !== "git") return { status: 0, stdout: "", stderr: "" }
    const line = args.join(" ")
    if (line === "rev-parse --absolute-git-dir") return { status: 0, stdout: `${gitDir}\n` }
    if (line === "rev-parse --path-format=absolute --git-common-dir") return { status: 0, stdout: `${common}\n` }
    if (line.startsWith("diff --cached --name-only -z")) {
      const staged = opts.staged === undefined ? ["doc.md"] : opts.staged
      return staged === null ? { status: 128, stdout: "" } : { status: 0, stdout: staged.map((name) => `${name}\0`).join("") }
    }
    if (line === "config --show-scope --type=path --get-all core.hooksPath") return opts.config ? { status: 0, stdout: opts.config } : { status: 1, stdout: "" }
    if (line === "symbolic-ref --quiet refs/remotes/origin/HEAD") return { status: 1, stdout: "" }
    throw new Error(`모르는 git 호출: ${line}`)
  }
  const code = runHook({
    hooks,
    name,
    args: opts.args ?? [],
    env: { ORCH_PRIVATE_WORDS: join(tmp, "no-words.txt"), ORCH_MULTI_MAC_POLICY: join(tmp, "no-policy.json"), ...opts.env },
    cwd,
    execPath: "/node",
    nodeVersion: opts.nodeVersion ?? "24.11.0",
    home: join(tmp, "home"),
    userHome: join(tmp, "home"),
    exec,
    write: (text: string) => {
      stderr += text
    },
  })
  const ran = (file: string) => calls.filter((call) => call.command === "/node" && call.args[0] === file)
  return { code, stderr, calls, ran }
}

const checker = () => join(hooks, "korean-check", "scripts", "check.ts")
const privateChecker = () => join(hooks, "private-words.ts")

const answerChecker =
  (done: Done): Answer =>
  (call) =>
    call.command === "/node" && call.args[0] === checker() ? done : undefined

const answerPrivate =
  (done: Done): Answer =>
  (call) =>
    call.command === "/node" && call.args[0] === privateChecker() ? done : undefined

describe("훅 이름과 훅 폴더", () => {
  test("훅 이름 링크로 불리면 이름은 링크 이름이고 훅 폴더는 실체 폴더다", () => {
    const body = put(join(hooks, "dispatch.mjs"))
    const link = join(hooks, "pre-commit")
    symlinkSync("dispatch.mjs", link)
    const ctx = processContext(link)
    assert.equal(ctx.name, "pre-commit")
    assert.equal(ctx.hooks, dirname(realpathSync(body)))
  })

  test("원래 훅이 이 훅을 다시 부른 것(같은 ORCH_GITHOOK 표시)이면 아무것도 하지 않고 0 이다", () => {
    const done = hook("pre-commit", { env: { ORCH_GITHOOK: `${hooks}:pre-commit` }, answers: [answerChecker({ status: 1, stdout: BANNED_OUT })] })
    assert.equal(done.code, 0)
    assert.deepEqual(done.calls, [])
  })
})

describe("한국어 검사", () => {
  test("더한 줄에 금지어가 있으면 발견 줄과 안내를 보이고 거절한다. 비공개 낱말 검사와 원래 훅은 부르지 않는다", () => {
    writeFileSync(join(tmp, "words.txt"), "secret\n")
    const pre = put(join(common, "hooks", "pre-commit"), "", 0o755)
    const done = hook("pre-commit", { env: { ORCH_PRIVATE_WORDS: join(tmp, "words.txt") }, answers: [answerChecker({ status: 1, stdout: BANNED_OUT, stderr: "" })] })
    assert.equal(done.code, 1)
    assert.match(done.stderr, /doc\.md:1: 금지어 "스윕"/)
    assert.match(done.stderr, /— 권장: \S/)
    assert.match(done.stderr, /금지어가 있어 커밋하지 않았다/)
    assert.equal(done.ran(privateChecker()).length, 0)
    assert.equal(
      done.calls.some((call) => call.command === pre),
      false,
    )
  })

  test("가독성 실패 줄이 있으면 그 안내로 거절한다", () => {
    const done = hook("pre-commit", { answers: [answerChecker({ status: 1, stdout: DOT_OUT })] })
    assert.equal(done.code, 1)
    assert.match(done.stderr, /docs\/a\.md:1  실패 \[DOT\]/)
    assert.match(done.stderr, /가독성 문제가 있어 커밋하지 않았다/)
    assert.doesNotMatch(done.stderr, /금지어가 있어/)
  })

  test("경고만 있으면 보여 주고 커밋을 막지 않는다", () => {
    const done = hook("pre-commit", { answers: [answerChecker({ status: 0, stdout: 'doc.md:1: 경고 "+"\n' })] })
    assert.equal(done.code, 0)
    assert.match(done.stderr, /doc\.md:1: 경고/)
    assert.match(done.stderr, /커밋을 막지 않는다/)
  })

  test("발견이 없으면 훅 출력 없이 지나간다", () => {
    const done = hook("pre-commit")
    assert.equal(done.code, 0)
    assert.equal(done.stderr, "")
  })

  test("검사기는 --staged 로 부르고 환경의 규칙 경로와 예외 경로는 넘기지 않는다", () => {
    const done = hook("pre-commit", { env: { KOREAN_STYLE_RULES: "/x/rules.md", KOREAN_CHECK_ALLOW: "/x/allow.txt", KEEP: "y" } })
    const [call] = done.ran(checker())
    assert.deepEqual(call.args, [checker(), "--staged"])
    assert.equal(call.opts.env?.KOREAN_STYLE_RULES, undefined)
    assert.equal(call.opts.env?.KOREAN_CHECK_ALLOW, undefined)
    assert.equal(call.opts.env?.KEEP, "y")
  })

  for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"]) {
    test(`${name} 가 있는(머지, 리베이스 진행 중) 커밋은 검사기를 부르지 않는다`, () => {
      put(join(gitDir, name))
      const done = hook("pre-commit", { answers: [answerChecker({ status: 1, stdout: BANNED_OUT })] })
      assert.equal(done.code, 0)
      assert.equal(done.ran(checker()).length, 0)
    })
  }
})

describe("한국어 검사기가 돌지 못할 때", () => {
  test("검사기 사본이 없으면 .md 가 든 커밋을 거절하고 원인과 끄는 방법을 알린다", () => {
    rmSync(join(hooks, "korean-check"), { recursive: true })
    const done = hook("pre-commit")
    assert.equal(done.code, 1)
    assert.match(done.stderr, /한국어 검사기 사본이 없다/)
    assert.match(done.stderr, /한국어 검사 없이 \.md 를 커밋할 수 없어 커밋하지 않았다/)
    assert.match(done.stderr, OFF)
  })

  test("발견 줄 없이 1 로 끝나면 금지어가 아니라 고장으로 거절하고 검사기 출력을 붙인다", () => {
    const done = hook("pre-commit", { answers: [answerChecker({ status: 1, stdout: "", stderr: "Error: x\n    at check.ts:1\n" })] })
    assert.equal(done.code, 1)
    assert.match(done.stderr, /한국어 검사기가 돌지 못했다/)
    assert.match(done.stderr, /Error: x/)
    assert.match(done.stderr, OFF)
    assert.doesNotMatch(done.stderr, /금지어가 있어 커밋하지 않았다/)
  })

  test("발견 줄이 있어도 Node 가 예외로 죽은 줄이 있으면 고장으로 본다", () => {
    const done = hook("pre-commit", { answers: [answerChecker({ status: 1, stdout: BANNED_OUT, stderr: "Error: boom\n\nNode.js v24.11.0\n" })] })
    assert.equal(done.code, 1)
    assert.match(done.stderr, /한국어 검사기가 돌지 못했다/)
    assert.doesNotMatch(done.stderr, /금지어가 있어 커밋하지 않았다/)
  })

  test("2 나 신호, 실행 실패도 고장이다", () => {
    for (const result of [
      { status: 2, stdout: "", stderr: "bad" },
      { status: null, signal: "SIGKILL" },
      { status: null, error: { message: "spawn EACCES" } },
    ]) {
      const done = hook("pre-commit", { answers: [answerChecker(result)] })
      assert.equal(done.code, 1, JSON.stringify(result))
      assert.match(done.stderr, /한국어 검사기가 돌지 못했다/)
    }
  })

  test("Node 가 낮으면 검사기를 부르지 않고 고장으로 본다", () => {
    const done = hook("pre-commit", { nodeVersion: "22.12.0" })
    assert.equal(done.code, 1)
    assert.match(done.stderr, /Node 22\.12\.0 은 한국어 검사기를 돌리지 못한다/)
    assert.equal(done.ran(checker()).length, 0)
  })

  test("고장이어도 스테이징한 .md 가 없는 커밋은 한 줄로 알리고 이어 간다", () => {
    rmSync(join(hooks, "korean-check"), { recursive: true })
    const done = hook("pre-commit", { staged: [] })
    assert.equal(done.code, 0)
    assert.match(done.stderr, /스테이징한 \.md 가 없어 그대로 커밋한다/)
    assert.doesNotMatch(done.stderr, OFF)
  })

  test("스테이징한 파일을 읽지 못하면 거절한다", () => {
    rmSync(join(hooks, "korean-check"), { recursive: true })
    const done = hook("pre-commit", { staged: null })
    assert.equal(done.code, 1)
    assert.match(done.stderr, /스테이징한 파일을 읽지 못해 커밋하지 않았다/)
  })

  test("스테이징 확인은 .md 의 더하고 바꾼 파일만 묻는다", () => {
    rmSync(join(hooks, "korean-check"), { recursive: true })
    const done = hook("pre-commit")
    const ask = done.calls.find((call) => call.args[0] === "diff")
    assert.deepEqual(ask?.args, ["diff", "--cached", "--name-only", "-z", "--diff-filter=AMRT", "--", "*.md"])
  })

  test("고장이어도 머지 중인 커밋은 막지 않는다", () => {
    rmSync(join(hooks, "korean-check"), { recursive: true })
    put(join(gitDir, "MERGE_HEAD"))
    assert.equal(hook("pre-commit").code, 0)
  })
})

describe("비공개 낱말 검사", () => {
  const words = () => put(join(tmp, "words.txt"), "# 가상 목록\nexample-secret\n")

  test("목록이 없거나 주석과 빈 줄뿐이면 검사기를 부르지 않는다", () => {
    assert.equal(hook("pre-commit").ran(privateChecker()).length, 0)
    put(join(tmp, "empty.txt"), "# 비었다\n\n")
    assert.equal(hook("pre-commit", { env: { ORCH_PRIVATE_WORDS: join(tmp, "empty.txt") } }).ran(privateChecker()).length, 0)
  })

  test("목록 자리를 주지 않으면 홈 아래 기본 자리를 읽는다", () => {
    put(join(tmp, "home", ".config", "orch", "private-words.txt"), "example-secret\n")
    assert.equal(hook("pre-commit", { env: { ORCH_PRIVATE_WORDS: undefined } }).ran(privateChecker()).length, 1)
  })

  test("pre-commit 은 훅 이름만, commit-msg 는 메시지 파일까지 넘긴다", () => {
    const env = { ORCH_PRIVATE_WORDS: words() }
    assert.deepEqual(hook("pre-commit", { env }).ran(privateChecker())[0].args, [privateChecker(), "pre-commit"])
    assert.deepEqual(hook("commit-msg", { env, args: ["/msg", "extra"] }).ran(privateChecker())[0].args, [privateChecker(), "commit-msg", "/msg"])
  })

  test("거절 첫 줄과 함께 1 이면 검사기 출력을 그대로 내고 거절한다", () => {
    const out = "orch 커밋 검사: 비공개 낱말 목록(/x)의 낱말이 있어 커밋하지 않았다. 값은 보이지 않는다.\n  a.txt:2(목록 2번째 줄)\n"
    const done = hook("pre-commit", { env: { ORCH_PRIVATE_WORDS: words() }, answers: [answerPrivate({ status: 1, stdout: "", stderr: out })] })
    assert.equal(done.code, 1)
    assert.match(done.stderr, /a\.txt:2\(목록 2번째 줄\)/)
    assert.doesNotMatch(done.stderr, /검사하지 못해/)
  })

  test("통과(0)면 이어 간다", () => {
    assert.equal(hook("commit-msg", { env: { ORCH_PRIVATE_WORDS: words() }, args: ["/msg"] }).code, 0)
  })

  test("목록이 있는데 검사기 사본이 없거나 거절 줄 없이 끝나면 막는다", () => {
    const env = { ORCH_PRIVATE_WORDS: words() }
    rmSync(privateChecker())
    const missing = hook("pre-commit", { env })
    assert.equal(missing.code, 1)
    assert.match(missing.stderr, /비공개 낱말 검사기 사본이 없다/)
    put(privateChecker())
    for (const result of [
      { status: 1, stdout: "", stderr: "Error: broken\n" },
      { status: 2, stderr: "스테이징한 변경을 읽지 못해" },
    ]) {
      const thrown = hook("pre-commit", { env, answers: [answerPrivate(result)] })
      assert.equal(thrown.code, 1)
      assert.match(thrown.stderr, /비공개 낱말 검사기가 돌지 못했다/)
      assert.match(thrown.stderr, /검사하지 못해 커밋하지 않았다/)
    }
    const old = hook("commit-msg", { env, args: ["/msg"], nodeVersion: "23.9.0" })
    assert.equal(old.code, 1)
    assert.match(old.stderr, /Node 23\.9\.0 은 비공개 낱말 검사기를 돌리지 못한다/)
  })

  test("pre-commit 은 머지 중이면 보지 않고, commit-msg 와 리베이스 중 pre-commit 은 본다", () => {
    const env = { ORCH_PRIVATE_WORDS: words() }
    put(join(gitDir, "MERGE_HEAD"))
    assert.equal(hook("pre-commit", { env }).ran(privateChecker()).length, 0)
    assert.equal(hook("commit-msg", { env, args: ["/msg"] }).ran(privateChecker()).length, 1)
    rmSync(join(gitDir, "MERGE_HEAD"))
    put(join(gitDir, "rebase-merge", "x"))
    assert.equal(hook("pre-commit", { env }).ran(privateChecker()).length, 1)
  })

  test("목록이 비어도 머신 정책에 상대 장치 이름이 있으면 부르고, 장치 이름이 없으면 부르지 않는다", () => {
    const policy = join(tmp, "peer-boundary.json")
    const env = { ORCH_MULTI_MAC_POLICY: policy }
    writeFileSync(policy, JSON.stringify({ peers: [{ id: "peer", names: ["laptop"], devices: ["Fake-Device-MBP"] }] }))
    assert.equal(hook("pre-commit", { env }).ran(privateChecker()).length, 1)
    writeFileSync(policy, JSON.stringify({ peers: [{ id: "peer", names: ["laptop"], devices: [] }] }))
    assert.equal(hook("pre-commit", { env }).ran(privateChecker()).length, 0)
    writeFileSync(policy, "{ 깨짐")
    assert.equal(hook("pre-commit", { env }).ran(privateChecker()).length, 0)
  })

  test("정책 자리를 주지 않으면 사용자 홈의 새 이름, 없으면 옛 이름을 읽는다", () => {
    const dir = join(tmp, "home", ".config", "orch")
    put(join(dir, "multi-mac.json"), JSON.stringify({ peers: [{ devices: ["Old-Device"] }] }))
    assert.equal(hook("pre-commit", { env: { ORCH_MULTI_MAC_POLICY: undefined } }).ran(privateChecker()).length, 1)
    put(join(dir, "peer-boundary.json"), JSON.stringify({ peers: [{ devices: [] }] }))
    assert.equal(hook("pre-commit", { env: { ORCH_MULTI_MAC_POLICY: undefined } }).ran(privateChecker()).length, 0)
  })
})

describe("pre-push 의 새 계획 폴더 경고", () => {
  const plan = () => join(hooks, "plan", "plan_folders.ts")
  const answerPlan =
    (done: Done): Answer =>
    (call) =>
      call.command === "/node" && call.args[0] === plan() ? done : undefined
  const remoteHead =
    (value: string): Answer =>
    (call) =>
      call.args.join(" ") === "symbolic-ref --quiet refs/remotes/origin/HEAD" ? { status: 0, stdout: `${value}\n` } : undefined

  test("origin 의 기준 브랜치를 로컬 ref 로 비교하고, 없으면 main 이다", () => {
    assert.deepEqual(hook("pre-push", { answers: [remoteHead("refs/remotes/origin/develop")] }).ran(plan())[0].args, [plan(), "--base", "develop", "--no-fetch"])
    assert.deepEqual(hook("pre-push").ran(plan())[0].args, [plan(), "--base", "main", "--no-fetch"])
  })

  test("새 계획 폴더가 있으면 경고하고 push 는 막지 않는다", () => {
    const done = hook("pre-push", { answers: [answerPlan({ status: 1, stdout: "tasks/new-plan: 계획 폴더는 PR 에 넣지 않는다\n" })] })
    assert.equal(done.code, 0)
    assert.match(done.stderr, /orch push 경고: 새 계획 폴더가 있다/)
    assert.match(done.stderr, /tasks\/new-plan: 계획 폴더는 PR 에 넣지 않는다/)
  })

  test("통과면 아무것도 내지 않고, 검사기가 돌지 못하면 그렇게 알린다", () => {
    assert.equal(hook("pre-push").stderr, "")
    const failed = hook("pre-push", { answers: [answerPlan({ status: 2, stdout: "", stderr: "모르는 인자" })] })
    assert.equal(failed.code, 0)
    assert.match(failed.stderr, /orch push 경고: 계획 폴더를 검사하지 못했다\n모르는 인자/)
  })
})

describe("원래 훅 이어 부르기", () => {
  const original = (dir: string, name: string, mode = 0o755) => put(join(dir, name), "#!/bin/sh\n", mode)
  const callsTo = (done: ReturnType<typeof hook>, file: string) => done.calls.filter((call) => call.command === file || (call.command === "/bin/sh" && call.args[0] === file))

  test("공통 git 폴더의 훅을 같은 인자, 물려준 표준 입출력, 다시 부름 표시와 함께 부르고 그 종료 코드로 끝난다", () => {
    const pre = original(join(common, "hooks"), "pre-push")
    const done = hook("pre-push", { args: ["origin", "git@example.com:x/y.git"], answers: [(call) => (call.command === pre ? { status: 3 } : undefined)] })
    assert.equal(done.code, 3)
    const [call] = callsTo(done, pre)
    assert.deepEqual(call.args, ["origin", "git@example.com:x/y.git"])
    assert.equal(call.opts.stdio, "inherit")
    assert.equal(call.opts.env?.ORCH_GITHOOK, `${hooks}:pre-push`)
  })

  test("설정의 core.hooksPath 는 system, global, local 가운데 마지막 값을 작업 폴더 기준으로 푼다. 워크트리와 명령줄 범위는 뺀다", () => {
    const chosen = original(join(cwd, ".hooks"), "pre-commit")
    const ignored = original(join(common, "hooks"), "pre-commit")
    const config = `global\t/elsewhere\nlocal\t.hooks\nworktree\t${hooks}\ncommand\t/cmd\n`
    const done = hook("pre-commit", { config })
    assert.equal(callsTo(done, chosen).length, 1)
    assert.equal(callsTo(done, ignored).length, 0)
  })

  test("훅 폴더가 없거나, 훅이 없거나 실행 권한이 없으면 부르지 않고 이어 간다", () => {
    assert.equal(hook("pre-commit", { config: "local\t.missing\n" }).code, 0)
    const plain = original(join(common, "hooks"), "pre-commit", 0o644)
    const done = hook("pre-commit")
    assert.equal(done.code, 0)
    assert.equal(callsTo(done, plain).length, 0)
  })

  test("원래 훅 폴더가 이 훅 폴더 자신이면 다시 부르지 않는다", () => {
    const done = hook("post-commit", { config: `local\t${hooks}\n` })
    assert.equal(done.code, 0)
    assert.equal(
      done.calls.some((call) => call.command.startsWith(hooks)),
      false,
    )
  })

  test("shebang 없는 훅(ENOEXEC)은 /bin/sh 로 한 번 더 부른다", () => {
    const pre = original(join(common, "hooks"), "pre-commit")
    const done = hook("pre-commit", { args: ["a"], answers: [(call) => (call.command === pre ? { status: null, error: { code: "ENOEXEC", message: "spawnSync ENOEXEC" } } : undefined)] })
    assert.equal(done.code, 0)
    const shell = done.calls.find((call) => call.command === "/bin/sh")
    assert.deepEqual(shell?.args, [pre, "a"])
  })

  test("신호로 끝나면 128 + 신호 번호이고, 실행하지 못하면 원인을 알리고 1 이다", () => {
    const pre = original(join(common, "hooks"), "post-merge")
    assert.equal(hook("post-merge", { answers: [(call) => (call.command === pre ? { status: null, signal: "SIGTERM" } : undefined)] }).code, 143)
    const failed = hook("post-merge", { answers: [(call) => (call.command === pre ? { status: null, error: { code: "EACCES", message: "spawnSync EACCES" } } : undefined)] })
    assert.equal(failed.code, 1)
    assert.match(failed.stderr, /원래 훅을 실행하지 못했다: .*post-merge: spawnSync EACCES/)
  })

  test("한국어 검사에서 거절하면 원래 pre-commit 을 부르지 않고, 원래 훅이 실패하면 커밋이 거절된다", () => {
    const pre = original(join(common, "hooks"), "pre-commit")
    const refused = hook("pre-commit", { answers: [answerChecker({ status: 1, stdout: BANNED_OUT })] })
    assert.equal(callsTo(refused, pre).length, 0)
    assert.equal(hook("pre-commit", { answers: [(call) => (call.command === pre ? { status: 3 } : undefined)] }).code, 3)
  })
})
