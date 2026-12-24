// check_enforcement 가 막는지 알 수 없는 결과를 판정으로 내거나 저장소에 흔적을 남기던 결함의 회귀 테스트.

import assert from "node:assert/strict"
import { existsSync, lstatSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { Repo } from "../tests/helpers.ts"
import { main } from "./check_enforcement.ts"
import { withSeams } from "./io.ts"

test("일부 명령만 금지한 도구는 남아 있다", () => {
  const r = new Repo("hc-enf-")
  const verdict = (bash: string) => {
    r.file("a.md", `---\nname: a\ndisallowedTools: Write, Edit, MultiEdit, NotebookEdit, Agent, Task, ${bash}\n---\n본문\n`)
    return r.run("check_enforcement", [r.root, "tools", "a.md"])
  }
  const partial = verdict("Bash(rm:*)")
  assert.equal(partial.code, 1, partial.stdout)
  assert.ok(partial.stdout.includes("  우회 가능: Bash\n"), partial.stdout)
  for (const whole of ["Bash", "Bash(*)"]) assert.equal(verdict(whole).code, 0, whole)
})

test("probe 를 심으려고 만든 폴더를 남기지 않고, 있던 폴더와 다른 파일은 둔다", () => {
  const r = new Repo("hc-enf-", true)
  r.file("skills/a/SKILL.md", "x\n")
  const probe = (path: string, extra?: string) =>
    r.run("check_enforcement", [r.root, "lint", path, "x", "cmd"], {
      shell: () => {
        if (extra) r.file(extra, "검사가 만든 파일\n")
        return { code: 1 }
      },
    })
  assert.equal(probe("skills/probe/deep/x.md").code, 0)
  assert.equal(existsSync(join(r.root, "skills/probe")), false)
  assert.equal(existsSync(join(r.root, "skills/a/SKILL.md")), true)
  // 다음 단계인 대상 수집이 남은 폴더를 옛 스킬 폴더로 알리지 않는다
  assert.ok(!r.run("collect_targets", [r.root]).stderr.includes("skills/probe"))
  assert.equal(probe("out/deep/x.md", "out/report.txt").code, 0)
  assert.equal(existsSync(join(r.root, "out/deep")), false)
  assert.equal(existsSync(join(r.root, "out/report.txt")), true)
})

// 자식 하나의 결과를 정해 두고 부른다
function withResult(args: string[], result: { status: number | null; signal?: string; stderr?: string }): { code: number; stdout: string; stderr: string } {
  let stdout = ""
  let stderr = ""
  const reply = { pid: 0, output: [], stdout: Buffer.alloc(0), stderr: Buffer.from(result.stderr ?? ""), status: result.status, signal: result.signal ?? null }
  const write = (fd: 1 | 2, text: string) => void (fd === 1 ? (stdout += text) : (stderr += text))
  const code = withSeams({ write, spawn: () => reply as never }, () => main([new Repo("hc-enf-").root, ...args]))
  return { code, stdout, stderr }
}

test("git 이 경로를 판정하지 못하면 막지 못한다(1)가 아니라 실행 실패(2)다", () => {
  const fatal = "fatal: ../out.txt: '../out.txt' is outside repository\n"
  const done = withResult(["gitignore", "../out.txt"], { status: 128, stderr: fatal })
  assert.equal(done.code, 2, done.stdout)
  assert.ok(done.stderr.includes(fatal.trim()), done.stderr)
  assert.equal(withResult(["gitignore", "a.txt"], { status: 1 }).code, 1)
})

test("신호로 죽은 검사 명령을 위반을 잡은 것으로 읽지 않는다", () => {
  const done = withResult(["lint", "p.txt", "x", "cmd"], { status: null, signal: "SIGKILL" })
  assert.equal(done.code, 2, done.stdout)
  assert.ok(!done.stdout.includes("지울 수 있다"), done.stdout)
})

test("여러 명령 가운데 하나가 신호로 죽어 셸이 128+번호로 끝나도 위반으로 읽지 않는다", () => {
  for (const mode of ["lint", "grep"]) {
    for (const status of [134, 137, 143]) {
      const done = withResult([mode, "p.txt", "x", "cd web && eslint ."], { status })
      assert.equal(done.code, 2, `${mode} ${status}: ${done.stdout}`)
      assert.ok(!done.stdout.includes("지울 수 있다"), done.stdout)
    }
  }
  // 255 는 검사 도구가 위반에 쓰기도 하는 코드다
  assert.equal(withResult(["lint", "p.txt", "x", "php -l p.txt"], { status: 255 }).code, 0)
})

test("검사 도중 신호로 끊어도 probe 와 만든 폴더를 지우고 128+신호 번호로 끝난다", async (t) => {
  // 앞 테스트의 실행이 건 처리기는 이벤트 루프 한 바퀴 뒤에 떨어진다
  const settle = async (signal: NodeJS.Signals, count: number) => {
    for (let i = 0; i < 100 && process.listenerCount(signal) > count; i++) await new Promise((done) => setImmediate(done))
  }
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    const r = new Repo("hc-enf-", true)
    await settle(signal, 0)
    const before = process.listenerCount(signal)
    const exit = t.mock.method(process, "exit", (() => undefined) as never)
    r.run("check_enforcement", [r.root, "lint", "new/deep/p.txt", "x", "cmd"], {
      shell: () => {
        // 받는 곳이 없으면 이 신호가 프로세스를 바로 끝내 아래의 정리를 건너뛴다
        assert.equal(process.listenerCount(signal), before + 1, signal)
        process.kill(process.pid, signal)
        return { code: 1 }
      },
    })
    assert.equal(existsSync(join(r.root, "new")), false, signal)
    await settle(signal, before)
    assert.deepEqual(
      exit.mock.calls.map((c) => c.arguments),
      [[code]],
    )
    assert.equal(process.listenerCount(signal), before, signal)
    exit.mock.restore()
  }
})

test("끊긴 링크가 있는 자리에는 probe 를 심지 않아 링크가 가리키는 자리를 쓰거나 링크를 지우지 않는다", () => {
  const r = new Repo("hc-enf-", true)
  r.link("p.txt", "none.txt")
  const done = r.run("check_enforcement", [r.root, "lint", "p.txt", "x", "cmd"], { shell: () => ({ code: 1 }) })
  assert.equal(done.code, 2, done.stdout)
  assert.match(done.stderr, /이미 있는 파일이다/)
  assert.equal(lstatSync(join(r.root, "p.txt")).isSymbolicLink(), true)
  assert.equal(existsSync(join(r.root, "none.txt")), false)
})
