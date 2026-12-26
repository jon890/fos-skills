// worker 훅이 부르는 비공개 낱말 검사기(lib/private-words.ts 의 main)를 git 메모리 가짜의 워크트리에서 본다. git 과 gh 를 띄우지 않는다(사용자 결정 2026-12-14).
// 스펙은 docs/features/merge/private-leak-guard/spec.md 의 REQ1~REQ3, REQ5~REQ7 이다. 훅이 검사기를 언제 부르고 결과로 무엇을 고르는지는 githooks/dispatch.spec.ts 가 본다.
// 가상 낱말과 가짜 장치 이름만 쓴다. 목록, 머신 정책, 머신 폴더는 임시 폴더로 바꾸고, 공개 여부 조회는 main 에 넣는 가짜다.

import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, beforeEach, describe, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { main, repoKey, type Visibility } from "./private-words.ts"

const WORD = "example-secret"
const DEVICE = "Fake-Device-MBP"
const KEYS = ["ORCH_PRIVATE_WORDS", "ORCH_MULTI_MAC_POLICY", "ORCH_MACHINE_DIR"]
let tmp = ""
let wt = ""
let words = ""
let policy = ""
let mem: MemoryGit
let gitCalls: string[][] = []
let lookups = 0
// 이 인자가 든 git 호출은 실패로 답한다
let brokenGit: string | null = null
const saved: Record<string, string | undefined> = {}

function g(...args: string[]) {
  return mem.run(["-C", wt, ...args])
}

// 검사기를 훅이 부르는 꼴(pre-commit, 또는 commit-msg 와 메시지 파일)로 부른다. visibility 는 gh 조회의 답이다
function check(argv: string[], visibility: Visibility = "public") {
  let stderr = ""
  const write = process.stderr.write
  process.stderr.write = ((text: string) => {
    stderr += text
    return true
  }) as typeof process.stderr.write
  const exec = (args: string[], opts: { cwd?: string }) => {
    gitCalls.push(args)
    if (brokenGit !== null && args.includes(brokenGit)) return { code: 128, stdout: "", stderr: "fatal: 색인을 읽지 못했다" }
    return mem.run(args, opts)
  }
  try {
    const code = withGitExec(exec, () =>
      main(argv, {
        cwd: wt,
        lookup: () => {
          lookups += 1
          return visibility
        },
      }),
    )
    return { code, stderr }
  } finally {
    process.stderr.write = write
  }
}

function stage(name: string, text: string): void {
  writeFileSync(join(wt, name), text)
  assert.equal(g("add", name).code, 0)
}

function preCommit(name: string, text: string, visibility?: Visibility) {
  stage(name, text)
  return check(["pre-commit"], visibility)
}

function commitMsg(message: string) {
  const file = join(tmp, "COMMIT_EDITMSG")
  writeFileSync(file, message)
  return check(["commit-msg", file])
}

function setWords(text: string | null): void {
  if (text === null) rmSync(words, { force: true })
  else writeFileSync(words, text)
}

// 머신 정책 파일. null 이면 지운다. 장치 이름 칸과 일반 낱말인 상대 맥 이름 칸을 둔다
function setPolicy(devices: string[] | null): void {
  if (devices === null) rmSync(policy, { force: true })
  else writeFileSync(policy, JSON.stringify({ version: 1, role: "personal", owner: "someone", peers: [{ id: "peer", names: ["laptop"], addresses: ["host-a"], devices }], repos: [] }))
}

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "private-hook-"))
  words = join(tmp, "private-words.txt")
  policy = join(tmp, "peer-boundary.json")
  for (const key of KEYS) saved[key] = process.env[key]
  process.env.ORCH_PRIVATE_WORDS = words
  process.env.ORCH_MULTI_MAC_POLICY = policy
  process.env.ORCH_MACHINE_DIR = join(tmp, "machine")
  mem = new MemoryGit()
  const proj = join(tmp, "proj")
  assert.equal(mem.run(["init", "-q", "-b", "main", proj]).code, 0)
  writeFileSync(join(proj, "seed.txt"), `seed\n${WORD} 이 든 옛 줄\n`)
  assert.equal(mem.run(["-C", proj, "add", "-A"]).code, 0)
  assert.equal(mem.run(["-C", proj, "commit", "-q", "-m", "seed"]).code, 0)
  wt = join(tmp, "wt")
  assert.equal(mem.run(["-C", proj, "worktree", "add", "-q", "-b", "work", wt]).code, 0)
})
after(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  rmSync(tmp, { recursive: true, force: true })
})

describe("worker 훅의 비공개 낱말 검사", { concurrency: false }, () => {
  beforeEach(() => {
    setWords(`# 가상 목록\n${WORD}\n`)
    setPolicy(null)
    rmSync(join(tmp, "machine"), { recursive: true, force: true })
    lookups = 0
    gitCalls = []
    brokenGit = null
    g("reset", "-q", "--hard")
  })

  test("더한 줄에 낱말이 있으면 커밋을 막고 값은 내지 않는다(REQ3, REQ5)", () => {
    const done = preCommit("a.txt", `깨끗한 줄\n경로 /srv/${WORD.toUpperCase()}/data\n`)
    assert.equal(done.code, 1, done.stderr)
    assert.match(done.stderr, /^orch 커밋 검사: 비공개 낱말 목록\(/)
    assert.match(done.stderr, /a\.txt:2\(목록 2번째 줄\)/)
    assert.ok(!done.stderr.toLowerCase().includes(WORD), done.stderr)
  })

  test("커밋 메시지에 낱말이 있으면 막는다(REQ3)", () => {
    const done = commitMsg(`feat: 제목\n\n${WORD} 를 설명한다`)
    assert.equal(done.code, 1, done.stderr)
    assert.match(done.stderr, /커밋 메시지 3번째 줄/)
    assert.ok(!done.stderr.includes(WORD))
  })

  test("파일 이름에 낱말이 있으면 가려서 막는다", () => {
    const done = preCommit(`${WORD}.txt`, "깨끗한 줄\n")
    assert.equal(done.code, 1, done.stderr)
    assert.match(done.stderr, /파일 이름 \*\*\*\.txt/)
    assert.ok(!done.stderr.includes(WORD))
  })

  test("낱말이 없거나 지우는 줄에만 있으면 통과한다(REQ3)", () => {
    assert.equal(preCommit("c.txt", "깨끗한 줄\n").code, 0)
    assert.equal(preCommit("seed.txt", "seed\n").code, 0)
  })

  test("목록이 없거나 비었으면 검사하지 않고 공개 여부도 묻지 않는다(REQ2)", () => {
    setWords(null)
    assert.equal(preCommit("d.txt", `${WORD}\n`).code, 0)
    setWords("# 비었다\n\n")
    assert.equal(preCommit("e.txt", `${WORD}\n`).code, 0)
    assert.equal(lookups, 0)
  })

  test("목록이 비어도 머신 정책의 상대 장치 이름이 든 줄과 메시지는 막고 값은 내지 않는다(REQ7)", () => {
    setWords(null)
    setPolicy([DEVICE])
    const line = preCommit("dev.txt", `깨끗한 줄\n보낸 쪽 coordinator on ${DEVICE.toLowerCase()}\n`)
    assert.equal(line.code, 1, line.stderr)
    assert.match(line.stderr, /dev\.txt:2\(머신 정책 장치 이름 1번째\)/)
    assert.match(line.stderr, /머신 정책\(.*\)의 상대 장치 이름이 있어 커밋하지 않았다/)
    const message = commitMsg(`fix: 제목\n\n${DEVICE} 에서 온 메시지를 고친다`)
    assert.equal(message.code, 1, message.stderr)
    assert.match(message.stderr, /커밋 메시지 3번째 줄\(머신 정책 장치 이름 1번째\)/)
    assert.ok(!`${line.stderr}${message.stderr}`.toLowerCase().includes(DEVICE.toLowerCase()))
  })

  test("상대 맥 이름 칸의 낱말은 막지 않고, 정책에 장치 이름이 없으면 검사하지 않는다(REQ7)", () => {
    setWords(null)
    setPolicy([DEVICE])
    assert.equal(preCommit("peer.txt", "laptop 에서 받은 값\n").code, 0)
    g("reset", "-q", "--hard")
    lookups = 0
    setPolicy([])
    assert.equal(preCommit("none.txt", `${DEVICE}\n`).code, 0)
    assert.equal(lookups, 0)
  })

  test("비공개 저장소면 검사하지 않는다", () => {
    assert.equal(preCommit("f.txt", `${WORD}\n`, "private").code, 0)
  })

  test("공개 여부를 읽지 못하면 공개로 보고 검사한다(REQ6)", () => {
    const done = preCommit("g.txt", `${WORD}\n`, "unknown")
    assert.equal(done.code, 1, done.stderr)
    assert.equal(lookups, 1)
  })

  test("바이너리로 보이는 파일의 내용도 보고, diff 는 텍스트 변환과 diff 끄기 속성을 무시하는 꼴로 읽는다", () => {
    const nul = preCommit("n.txt", `앞\0뒤\n${WORD}\n`)
    assert.equal(nul.code, 1, nul.stderr)
    assert.match(nul.stderr, /n\.txt:2/)
    assert.ok(!nul.stderr.includes(WORD))
    const diff = gitCalls.find((args) => args.includes("-U0"))
    for (const flag of ["--cached", "--text", "--no-textconv", "--no-ext-diff"]) assert.ok(diff?.includes(flag), flag)
  })

  test("사용법 밖의 훅 이름은 읽을 수 있는 메시지 파일을 받아도 사용법을 알리고 2 로 끝난다", () => {
    const file = join(tmp, "clean-message")
    writeFileSync(file, "깨끗한 메시지\n")
    const done = check(["post-commit", file])
    assert.equal(done.code, 2)
    assert.match(done.stderr, /사용법/)
  })

  test("스테이징한 파일 이름이나 변경을 읽지 못하면 통과가 아니라 2 로 끝나고 까닭을 알린다", () => {
    stage("broken.txt", `${WORD}\n`)
    for (const flag of ["--name-only", "-U0"]) {
      brokenGit = flag
      const done = check(["pre-commit"])
      assert.equal(done.code, 2, flag)
      assert.match(done.stderr, /스테이징한 변경을 읽지 못해/, flag)
    }
  })

  test("커밋 메시지 파일을 읽지 못하면 2 이고, 낱말이 없는 메시지는 0 이다", () => {
    const missing = check(["commit-msg", join(tmp, "no-such-message")])
    assert.equal(missing.code, 2)
    assert.match(missing.stderr, /커밋 메시지 파일을 읽지 못해/)
    assert.equal(check(["commit-msg"]).code, 2)
    assert.equal(commitMsg("feat: 깨끗한 제목\n").code, 0)
  })

  test("훅 폴더의 사본을 실행하면 검사가 돌아 종료 코드 1 을 남기고, 불러오기만 하면 돌지 않는다", async () => {
    // 공개 여부는 기억에 적어 두어 gh 를 부르지 않게 한다
    const key = withGitExec(mem.exec, () => repoKey(wt))
    mkdirSync(join(tmp, "machine"), { recursive: true })
    writeFileSync(join(tmp, "machine", "repo-visibility.json"), JSON.stringify({ [String(key)]: { visibility: "public", at: Date.now() } }))
    const message = join(tmp, "bad-message")
    writeFileSync(message, `${WORD}\n`)
    const hooks = mkdtempSync(join(tmp, "hooks-"))
    const load = async (name: string, script: (copy: string) => string) => {
      const copy = join(hooks, name)
      copyFileSync(fileURLToPath(new URL("./private-words.ts", import.meta.url)), copy)
      const [argv, exitCode, write] = [process.argv, process.exitCode, process.stderr.write]
      process.argv = [argv[0], script(copy), "commit-msg", message]
      process.exitCode = undefined
      process.stderr.write = (() => true) as typeof process.stderr.write
      try {
        await withGitExec(
          (args) => mem.run(args, { cwd: wt }),
          () => import(pathToFileURL(copy).href),
        )
        return process.exitCode
      } finally {
        process.argv = argv
        process.exitCode = exitCode
        process.stderr.write = write
      }
    }
    assert.equal(await load("entry.ts", (copy) => copy), 1)
    assert.equal(await load("imported.ts", () => message), undefined)
    assert.equal(await load("unknown.ts", () => join(hooks, "none.ts")), undefined)
  })

  test("같은 저장소의 연속 커밋은 공개 여부를 한 번만 묻는다(REQ6)", () => {
    for (const name of ["h1.txt", "h2.txt", "h3.txt"]) assert.equal(preCommit(name, `${name}\n`).code, 0)
    assert.equal(lookups, 1)
  })
})
