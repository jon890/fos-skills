// lib/launch/ssh-agent.ts 의 워크트리 ssh 설정과 셸 에이전트 확인을 git 메모리 가짜와 가짜 ssh-add 로 본다. 프로세스를 띄우지 않는다.

import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { withRun, type RunOptions, type RunResult } from "../proc.ts"
import { configureShellSshAgent, configureSshAgent, sshCommandFor, shellSshAgentLines } from "./ssh-agent.ts"

let tmp: string
let proj: string
let wt: string
let mem: MemoryGit
// 가짜 ssh-add -l 의 종료 코드와 받은 호출
let sshAdd = { code: 0, calls: [] as Array<{ argv: string[]; env?: Record<string, string | undefined> }> }

// git 은 메모리 가짜가 답한다. 가짜는 설정 값을 하나씩만 두므로 --replace-all 과 --unset-all 은 값 하나를 쓰고 지우는 꼴로 넘긴다
function gitArgs(args: string[]): string[] {
  if (!args.includes("config")) return args
  return args.flatMap((a) => (a === "--replace-all" ? [] : a === "--unset-all" ? ["--unset"] : [a]))
}

function runner(argv: string[], opts: RunOptions = {}): RunResult {
  if (argv[0] === "git") return mem.run(gitArgs(argv.slice(1)), { cwd: opts.cwd })
  if (argv[0] === "ssh-add") {
    sshAdd.calls.push({ argv, env: opts.env })
    return { code: sshAdd.code, stdout: "PRIVATE-KEY-DETAIL", stderr: "PRIVATE-ERROR", timedOut: false }
  }
  throw new Error(`모르는 명령: ${argv.join(" ")}`)
}

const inGit = <T>(fn: () => T): T => withRun(runner, fn)

function g(cwd: string, ...args: string[]) {
  return mem.run(["-C", cwd, ...args])
}

// 셸이 낱말을 나누는 규칙(작은따옴표 안은 그대로, 큰따옴표 안은 확장 없는 글자만)으로 한 줄을 낱말로 나눈다. 셸을 띄우지 않는다
function shellWords(line: string): string[] {
  const words: string[] = []
  let word: string | null = null
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === " ") {
      if (word !== null) words.push(word)
      word = null
    } else if (c === "'" || c === '"') {
      const end = line.indexOf(c, i + 1)
      assert.ok(end > i, `닫히지 않은 따옴표: ${line}`)
      const inner = line.slice(i + 1, end)
      if (c === '"') assert.ok(!/[$`\\]/.test(inner), `큰따옴표 안에 셸이 해석하는 글자가 있다: ${line}`)
      word = (word ?? "") + inner
      i = end
    } else {
      assert.ok(!"$`\\".includes(c), `따옴표 밖에 셸이 해석하는 글자가 있다: ${line}`)
      word = (word ?? "") + c
    }
  }
  if (word !== null) words.push(word)
  return words
}

afterEach(() => rmSync(tmp, { recursive: true, force: true }))
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "ssh-agent-")))
  proj = join(tmp, "proj")
  wt = join(tmp, "wt")
  mem = new MemoryGit()
  sshAdd = { code: 0, calls: [] }
  assert.equal(mem.run(["init", "-q", "-b", "main", proj]).code, 0)
  assert.equal(g(proj, "commit", "-q", "--allow-empty", "-m", "init").code, 0)
  assert.equal(g(proj, "worktree", "add", "-q", "-b", "feature/x", wt).code, 0)
})

describe("sshCommandFor", () => {
  test("평범한 경로는 따옴표 없이 쓴다", () => {
    assert.equal(sshCommandFor("/private/tmp/com.apple.launchd.AbC/Listeners"), "ssh -o IdentityAgent=/private/tmp/com.apple.launchd.AbC/Listeners")
  })
  test("공백이 든 경로는 ssh 쪽 큰따옴표와 셸 쪽 작은따옴표를 입힌다", () => {
    assert.equal(sshCommandFor("/tmp/a b/agent.sock"), `ssh -o 'IdentityAgent="/tmp/a b/agent.sock"'`)
  })
  test("작은따옴표가 든 경로는 셸 인용으로 풀어 쓴다", () => {
    assert.equal(sshCommandFor("/tmp/it's/s"), `ssh -o 'IdentityAgent=/tmp/it'"'"'s/s'`)
  })
  test("큰따옴표나 줄바꿈이 든 경로, 빈 값은 만들지 않는다", () => {
    assert.equal(sshCommandFor('/tmp/a"b'), null)
    assert.equal(sshCommandFor("/tmp/a\nb"), null)
    assert.equal(sshCommandFor(""), null)
  })
})

describe("configureSshAgent", () => {
  test("워크트리 설정에만 두고 공유 설정과 주 checkout 은 그대로다", () => {
    const r = inGit(() => configureSshAgent(wt, "/tmp/agent.sock"))
    assert.deepEqual(r, { status: "set", command: "ssh -o IdentityAgent=/tmp/agent.sock" })
    assert.equal(g(wt, "config", "--worktree", "--get", "core.sshCommand").stdout.trim(), "ssh -o IdentityAgent=/tmp/agent.sock")
    assert.equal(g(proj, "config", "--local", "--get", "core.sshCommand").code, 1)
    assert.equal(g(proj, "config", "--get", "core.sshCommand").code, 1)
    assert.equal(g(proj, "config", "--local", "--get", "extensions.worktreeConfig").stdout.trim(), "true")
  })

  test("공백이 든 소켓 경로도 ssh 가 읽는 한 낱말이 된다", () => {
    inGit(() => configureSshAgent(wt, "/tmp/a b/agent.sock"))
    const cmd = g(wt, "config", "--get", "core.sshCommand").stdout.trim()
    assert.deepEqual(shellWords(cmd), ["ssh", "-o", 'IdentityAgent="/tmp/a b/agent.sock"'])
  })

  test("사용자가 정한 core.sshCommand 는 어느 범위든 덮지 않는다", () => {
    for (const own of ["ssh -i /my/key", `ssh -o 'IdentityAgent="/my/key agent.sock"' -i /my/key`]) {
      g(proj, "config", "--local", "core.sshCommand", own)
      const r = inGit(() => configureSshAgent(wt, "/tmp/agent.sock"))
      assert.equal(r.status, "skipped")
      assert.equal(g(wt, "config", "--get", "core.sshCommand").stdout.trim(), own)
      assert.equal(g(proj, "config", "--local", "--get", "extensions.worktreeConfig").code, 1)
    }
  })

  test("앞서 둔 값은 새 소켓으로 갱신한다", () => {
    inGit(() => configureSshAgent(wt, "/tmp/old.sock"))
    const r = inGit(() => configureSshAgent(wt, "/tmp/new.sock"))
    assert.equal(r.status, "set")
    assert.equal(g(wt, "config", "--get", "core.sshCommand").stdout.trim(), "ssh -o IdentityAgent=/tmp/new.sock")
  })

  test("앞서 둔 값의 소켓 경로에 공백이 있어도 새 소켓으로 갱신한다", () => {
    inGit(() => {
      configureSshAgent(wt, "/tmp/a b/old.sock")
      configureShellSshAgent(wt, "/tmp/a b/old.sock")
    })
    assert.equal(inGit(() => configureSshAgent(wt, "/tmp/new.sock")).status, "set")
    assert.equal(g(wt, "config", "--get", "core.sshCommand").stdout.trim(), "ssh -o IdentityAgent=/tmp/new.sock")
  })

  test("소켓이 없거나 git 작업 트리가 아니면 건너뛴다", () => {
    inGit(() => {
      assert.equal(configureSshAgent(wt, undefined).status, "skipped")
      assert.equal(configureSshAgent(wt, "").status, "skipped")
      assert.equal(configureSshAgent(tmp, "/tmp/agent.sock").status, "skipped")
    })
  })

  test("다른 워크트리에는 번지지 않는다", () => {
    const other = join(tmp, "other")
    g(proj, "worktree", "add", "-q", "-b", "feature/y", other)
    inGit(() => configureSshAgent(wt, "/tmp/agent.sock"))
    assert.equal(g(other, "config", "--get", "core.sshCommand").code, 1)
  })
})

describe("shellSshAgentLines", () => {
  test("git 설정이 있어도 셸에 소켓이 없으면 일반 ssh 실패를 알린다", () => {
    inGit(() => configureSshAgent(wt, "/tmp/coordinator.sock"))
    const lines = inGit(() => shellSshAgentLines({ ...process.env, SSH_AUTH_SOCK: undefined }))
    assert.equal(sshAdd.calls.length, 0)
    assert.match(lines.join("\n"), /SSH-AGENT-MISSING/)
    assert.match(lines.join("\n"), /core.sshCommand/)
  })
  for (const [code, marker] of [
    [0, ""],
    [1, "SSH-AGENT-NO-KEY"],
    [2, "SSH-AGENT-UNAVAILABLE"],
  ] as const) {
    test(`ssh-add 종료 코드 ${code} 를 구분하고 키 정보는 내보내지 않는다`, () => {
      sshAdd.code = code
      const lines = inGit(() => shellSshAgentLines({ ...process.env, SSH_AUTH_SOCK: "/tmp/test.sock" }))
      if (!marker) assert.deepEqual(lines, [])
      else assert.match(lines.join("\n"), new RegExp(marker))
      assert.doesNotMatch(lines.join("\n"), /PRIVATE-/)
      assert.equal(sshAdd.calls.length, 1)
      assert.deepEqual(sshAdd.calls[0].argv, ["ssh-add", "-l"])
      assert.equal(sshAdd.calls[0].env?.SSH_AUTH_SOCK, "/tmp/test.sock")
    })
  }
})
