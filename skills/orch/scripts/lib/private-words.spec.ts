// lib/private-words.ts 의 목록 읽기, 위치 찾기, 값 가리기, 공개 여부 기억을 본다. 스펙은 docs/features/merge/private-leak-guard/spec.md 다.
// 가상 낱말과 가짜 장치 이름만 쓴다. 실제 목록(~/.config/orch/private-words.txt)과 실제 머신 정책은 읽지 않는다. 목록 경로, 머신 정책, 머신 폴더는 임시 폴더로 바꾼다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { withGitExec, type GitExec } from "../../../../modules/kit/git-exec.ts"
import { privateWordsLines } from "../doctor/orch-doctor.ts"
import type { Visibility, VisibilityAnswer } from "./private-words.ts"
import {
  commentRows,
  devicePolicyPath,
  diffFindings,
  FAILED_TTL_MS,
  findingsText,
  mask,
  messageFindings,
  nameFindings,
  parseVisibility,
  privateWordsPath,
  readDeviceWords,
  readListedWords,
  readPrivateWords,
  repoKey,
  repoVisibility as rememberedVisibility,
  textFindings,
  VISIBILITY_KEEP_MS,
  VISIBILITY_TTL_MS,
  visibilityAnswer,
} from "./private-words.ts"

const WORD = "example-secret"
const DEVICE = "Fake-Device-MBP"
let tmp = ""
const saved: Record<string, string | undefined> = {}

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "private-words-"))
  for (const key of ["HOME", "ORCH_MACHINE_DIR", "ORCH_PRIVATE_WORDS", "ORCH_MULTI_MAC_POLICY"]) saved[key] = process.env[key]
  delete process.env.ORCH_PRIVATE_WORDS
  process.env.ORCH_MULTI_MAC_POLICY = join(tmp, "no-policy.json")
  process.env.ORCH_MACHINE_DIR = join(tmp, "machine")
})
after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(tmp, { recursive: true, force: true })
})

function list(text: string): string {
  const file = join(mkdtempSync(join(tmp, "list-")), "private-words.txt")
  writeFileSync(file, text)
  return file
}

describe("목록", () => {
  test("한 줄에 낱말 하나이고 빈 줄과 # 줄은 건너뛴다(REQ1)", () => {
    const words = readPrivateWords(list(`# 주석\n\n  ${WORD}  \nOther-Host\n`))
    assert.deepEqual(words, [
      { word: WORD, line: 3 },
      { word: "other-host", line: 4 },
    ])
  })

  test("없거나 비었으면 빈 목록이다(REQ2)", () => {
    assert.deepEqual(readPrivateWords(join(tmp, "none.txt")), [])
    assert.deepEqual(readPrivateWords(list("# 주석만\n\n")), [])
  })

  test("목록 자리는 홈 아래 한 곳이고 ORCH_PRIVATE_WORDS 로만 바꾼다", () => {
    assert.equal(privateWordsPath("/h"), "/h/.config/orch/private-words.txt")
    process.env.ORCH_PRIVATE_WORDS = "/x/words.txt"
    try {
      assert.equal(privateWordsPath(), "/x/words.txt")
      assert.equal(privateWordsPath("/h"), "/h/.config/orch/private-words.txt")
    } finally {
      delete process.env.ORCH_PRIVATE_WORDS
    }
  })

  test("가리기는 대소문자를 가리지 않고 정규식 문자도 그대로 찾는다", () => {
    const special = [{ word: "a.b+c", line: 1 }]
    assert.equal(mask("xA.B+Cy aXb+c", special), "x***y aXb+c")
    assert.equal(mask("İ example-secret", [{ word: "example-secret", line: 1 }]), "İ ***")
  })
})

// peers 가 가짜 장치 이름을 둔 머신 정책 파일. names 에는 일반 낱말을 둔다
function policy(peers: unknown[]): string {
  const file = join(mkdtempSync(join(tmp, "policy-")), "peer-boundary.json")
  writeFileSync(file, JSON.stringify({ version: 1, role: "personal", owner: "someone", peers, repos: [] }))
  return file
}

describe("머신 정책의 상대 장치 이름(REQ7)", () => {
  test("목록 뒤에 장치 이름을 음수 순번으로 붙이고 상대 맥 이름은 넣지 않는다", () => {
    const file = policy([
      { id: "p1", names: ["laptop"], addresses: ["host-a"], devices: [DEVICE] },
      { id: "p2", names: ["desktop"], addresses: ["host-b"] },
      { id: "p3", names: ["server"], addresses: ["host-c"], devices: ["  Second-Fake  ", "", 7] },
    ])
    assert.deepEqual(
      readPrivateWords(
        list(`${WORD}
`),
        file,
      ),
      [
        { word: WORD, line: 1 },
        { word: DEVICE.toLowerCase(), line: -1 },
        { word: "second-fake", line: -2 },
      ],
    )
    assert.deepEqual(
      readListedWords(
        list(`${WORD}
`),
      ),
      [{ word: WORD, line: 1 }],
    )
  })

  test("정책이 없거나 깨졌으면 목록만 쓴다", () => {
    const broken = join(mkdtempSync(join(tmp, "policy-")), "peer-boundary.json")
    writeFileSync(broken, "{ 깨진 JSON")
    assert.deepEqual(readDeviceWords(join(tmp, "none.json")), [])
    assert.deepEqual(readDeviceWords(broken), [])
    assert.deepEqual(readDeviceWords(policy([{ id: "p", names: ["n"], addresses: ["a"] }])), [])
    assert.deepEqual(
      readPrivateWords(
        list(`${WORD}
`),
        broken,
      ),
      [{ word: WORD, line: 1 }],
    )
  })

  test("정책이나 그 안의 상대가 다른 꼴이어도 멈추지 않고 읽을 수 있는 장치 이름만 쓴다", () => {
    const odd = join(mkdtempSync(join(tmp, "policy-")), "peer-boundary.json")
    for (const data of [null, "글", [], {}, { peers: { devices: [DEVICE] } }]) {
      writeFileSync(odd, JSON.stringify(data))
      assert.deepEqual(readDeviceWords(odd), [], JSON.stringify(data))
    }
    assert.deepEqual(readDeviceWords(policy([null, "글", { devices: DEVICE }, { devices: [DEVICE] }])), [{ word: DEVICE.toLowerCase(), line: -1 }])
  })

  test("장치 이름에 걸린 위치는 값 대신 정책 안의 순번을 알린다", () => {
    const words = readPrivateWords(list("# 비었다\n"), policy([{ id: "p", names: ["n"], addresses: ["a"], devices: [DEVICE] }]))
    const found = textFindings(`보낸 쪽 coordinator on ${DEVICE}\n`, words, "PR 본문")
    assert.deepEqual(found, [{ where: "PR 본문 1번째 줄", entry: -1 }])
    assert.equal(findingsText(found), "PR 본문 1번째 줄(머신 정책 장치 이름 1번째)")
    assert.ok(!findingsText(found).toLowerCase().includes(DEVICE.toLowerCase()))
  })

  test("정책 자리는 multi-mac-policy 와 같이 새 이름, 옛 이름, ORCH_MULTI_MAC_POLICY 순으로 고른다", () => {
    const saved = process.env.ORCH_MULTI_MAC_POLICY
    delete process.env.ORCH_MULTI_MAC_POLICY
    try {
      const h = mkdtempSync(join(tmp, "home-"))
      const dir = join(h, ".config", "orch")
      mkdirSync(dir, { recursive: true })
      assert.equal(devicePolicyPath(h), join(dir, "peer-boundary.json"))
      writeFileSync(join(dir, "multi-mac.json"), "{}")
      assert.equal(devicePolicyPath(h), join(dir, "multi-mac.json"))
      writeFileSync(join(dir, "peer-boundary.json"), "{}")
      assert.equal(devicePolicyPath(h), join(dir, "peer-boundary.json"))
      process.env.ORCH_MULTI_MAC_POLICY = "/x/policy.json"
      assert.equal(devicePolicyPath(h), "/x/policy.json")
    } finally {
      process.env.ORCH_MULTI_MAC_POLICY = saved
    }
  })
})

describe("찾기", () => {
  const words = readPrivateWords(list(`${WORD}\n`))

  test("대소문자를 가리지 않고 줄마다 위치와 목록 줄을 낸다", () => {
    assert.deepEqual(textFindings(`첫 줄\n/srv/${WORD.toUpperCase()}/x\n`, words, "PR 본문"), [{ where: "PR 본문 2번째 줄", entry: 1 }])
    assert.equal(findingsText([{ where: "a:3", entry: 1 }]), "a:3(목록 1번째 줄)")
  })

  test("더한 줄만 보고 지운 줄은 보지 않는다(REQ3)", () => {
    const diff = [
      "diff --git a/old.txt b/old.txt",
      "--- a/old.txt",
      "+++ b/old.txt",
      "@@ -4 +3,0 @@",
      `-${WORD} 를 지운다`,
      "diff --git a/new.txt b/new.txt",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,3 @@",
      "+깨끗한 줄",
      `+++ ${WORD} 로 시작하는 더한 줄`,
      "+또 깨끗한 줄",
      "diff --git a/gone.txt b/gone.txt",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      `-${WORD}`,
    ].join("\n")
    assert.deepEqual(diffFindings(diff, words), [{ where: "new.txt:2", entry: 1 }])
  })

  test("git 이 따옴표로 감싼 경로도 풀어서 위치를 알리고, 풀지 못하면 따옴표만 뺀다", () => {
    const at = (path: string) => diffFindings(`diff --git ${path} ${path}\n--- /dev/null\n+++ ${path}\n@@ -0,0 +1 @@\n+${WORD}\n`, words)
    assert.deepEqual(at('"b/we\\"ird\\001.txt"'), [{ where: 'we"ird\u0001.txt:1', entry: 1 }])
    assert.deepEqual(at('"b/bell\\a.txt"'), [{ where: "bell\\a.txt:1", entry: 1 }])
  })

  test("파일 이름에 낱말이 있으면 가려서 알린다", () => {
    assert.deepEqual(nameFindings([`docs/${WORD}.md`, "ok.md"], words), [{ where: "파일 이름 docs/***.md", entry: 1 }])
    assert.equal(mask(`a/${WORD}/${WORD.toUpperCase()}`, words), "a/***/***")
  })

  test("커밋 메시지는 자르는 줄 아래를 보지 않는다", () => {
    const message = `제목\n\n본문 ${WORD}\n# ------------------------ >8 ------------------------\n+${WORD}\n`
    assert.deepEqual(messageFindings(message, words), [{ where: "커밋 메시지 3번째 줄", entry: 1 }])
    assert.deepEqual(messageFindings(message.slice(message.indexOf("# ---")), words), [])
  })

  test("댓글 줄은 [id, body] JSON 이고 깨지면 null 이다", () => {
    assert.deepEqual(commentRows('[1,"a\\nb"]\n[2,null]\n'), [
      { id: "1", body: "a\nb" },
      { id: "2", body: "" },
    ])
    assert.equal(commentRows("not json\n"), null)
  })
})

describe("공개 여부 기억(REQ6)", () => {
  // 기억의 열쇠(공통 git 폴더)는 git 메모리 가짜가 답한다
  const mem = new MemoryGit()
  const repoVisibility = (...args: Parameters<typeof rememberedVisibility>) => withGitExec(mem.exec, () => rememberedVisibility(...args))
  function repo(): string {
    const dir = mkdtempSync(join(tmp, "repo-"))
    assert.equal(mem.run(["init", "-q", dir]).code, 0)
    return dir
  }

  test("같은 저장소는 기한 안에 다시 묻지 않는다", () => {
    const dir = repo()
    let calls = 0
    const lookup = (): Visibility => {
      calls += 1
      return "public"
    }
    assert.equal(repoVisibility(dir, lookup, 1000), "public")
    assert.equal(repoVisibility(dir, lookup, 1000 + VISIBILITY_TTL_MS - 1), "public")
    assert.equal(calls, 1)
    assert.equal(repoVisibility(dir, lookup, 1000 + VISIBILITY_TTL_MS), "public")
    assert.equal(calls, 2)
  })

  test("읽지 못한 결과는 짧게 기억한다", () => {
    const dir = repo()
    let calls = 0
    const lookup = (): Visibility => {
      calls += 1
      return "unknown"
    }
    assert.equal(repoVisibility(dir, lookup, 0), "unknown")
    assert.equal(repoVisibility(dir, lookup, FAILED_TTL_MS - 1), "unknown")
    assert.equal(calls, 1)
    repoVisibility(dir, lookup, FAILED_TTL_MS)
    assert.equal(calls, 2)
  })

  test("한도 때문에 다시 읽지 못하면 전에 읽은 공개를 6시간까지 이어 쓰고, 그동안 10분에 한 번만 묻는다", () => {
    const dir = repo()
    const asked: number[] = []
    let answer: VisibilityAnswer = "public"
    const at = (now: number) =>
      repoVisibility(
        dir,
        () => {
          asked.push(now)
          return answer
        },
        now,
      )
    assert.equal(at(0), "public")
    answer = "limited"
    assert.equal(at(VISIBILITY_TTL_MS), "public")
    assert.equal(at(VISIBILITY_TTL_MS + FAILED_TTL_MS - 1), "public")
    assert.equal(at(VISIBILITY_TTL_MS + FAILED_TTL_MS), "public")
    assert.deepEqual(asked, [0, VISIBILITY_TTL_MS, VISIBILITY_TTL_MS + FAILED_TTL_MS])
    assert.equal(at(VISIBILITY_KEEP_MS), "unknown", "읽은 지 6시간이 지났다")
    answer = "private"
    assert.equal(at(VISIBILITY_KEEP_MS + FAILED_TTL_MS), "private", "한도가 풀리면 새 값을 쓴다")
  })

  test("한도 때문에 읽지 못해도 처음 보는 저장소와 전에 비공개로 읽은 저장소는 읽지 못한 것으로 본다", () => {
    const first = repo()
    assert.equal(
      repoVisibility(first, () => "limited", 0),
      "unknown",
    )
    const dir = repo()
    repoVisibility(dir, () => "private", 0)
    assert.equal(
      repoVisibility(dir, () => "limited", VISIBILITY_TTL_MS),
      "unknown",
      "공개로 바뀌었을 수 있어 낱말 검사를 건너뛰지 않는다",
    )
  })

  test("한도가 아닌 실패로 읽지 못하면 전에 읽은 공개를 이어 쓰지 않는다", () => {
    const dir = repo()
    repoVisibility(dir, () => "public", 0)
    assert.equal(
      repoVisibility(dir, () => "unknown", VISIBILITY_TTL_MS),
      "unknown",
    )
  })

  test("gh 의 한도 실패만 한도로 가려낸다", () => {
    const failed = (stderr: string) => visibilityAnswer({ status: 1, stdout: "", stderr })
    for (const text of ["GraphQL: API rate limit already exceeded for user ID 1.", "You have exceeded a secondary rate limit.", "RATE-LIMITED 2026-12-28T00:00:00.000Z\nAPI rate limit exceeded"])
      assert.equal(failed(text), "limited", text)
    for (const text of ["", "error connecting to api.github.com", "HTTP 404: Not Found"]) assert.equal(failed(text), "unknown", text)
    assert.equal(visibilityAnswer({ status: 0, stdout: "PUBLIC\n" }), "public")
  })

  test("gh 의 답은 PUBLIC 만 공개, PRIVATE 와 INTERNAL 만 비공개이고 그 밖은 읽지 못한 것이다", () => {
    assert.equal(parseVisibility("PUBLIC"), "public")
    assert.equal(parseVisibility("PRIVATE"), "private")
    assert.equal(parseVisibility("INTERNAL"), "private")
    for (const odd of ["", "private", "public", null, undefined, true]) assert.equal(parseVisibility(odd), "unknown", String(odd))
  })

  // 답을 차례로 내는 조회와 물은 횟수
  function answers(...list: Visibility[]) {
    const asked = { count: 0, lookup: (): Visibility => list[asked.count++] ?? "unknown" }
    return asked
  }
  const memory = () => join(tmp, "machine", "repo-visibility.json")

  test("저장소를 가려내지 못하면 기억하지 않고 매번 묻는다. 다른 저장소의 비공개 답을 쓰지 않는다", () => {
    const failed: GitExec = () => ({ code: 128, stdout: "/어딘가/.git\n", stderr: "fatal" })
    const empty: GitExec = () => ({ code: 0, stdout: "\n", stderr: "" })
    for (const exec of [failed, empty]) {
      const asked = answers("private", "public")
      const ask = () => withGitExec(exec, () => rememberedVisibility("/아무 폴더", asked.lookup, 1000))
      assert.equal(ask(), "private")
      assert.equal(ask(), "public")
    }
  })

  test("실제 경로를 풀지 못한 저장소는 git 이 낸 경로로 구분한다", () => {
    const at =
      (path: string): GitExec =>
      () => ({ code: 0, stdout: `${path}\n`, stderr: "" })
    const [one, two] = [join(tmp, "gone-1", ".git"), join(tmp, "gone-2", ".git")]
    assert.equal(
      withGitExec(at(one), () => repoKey("/x")),
      one,
    )
    const asked = answers("private", "public")
    assert.equal(
      withGitExec(at(one), () => rememberedVisibility("/x", asked.lookup, 1000)),
      "private",
    )
    assert.equal(
      withGitExec(at(two), () => rememberedVisibility("/x", asked.lookup, 1000)),
      "public",
    )
  })

  test("기억 파일이 객체가 아니면 빈 기억으로 보고 새로 적는다", () => {
    const dir = repo()
    mkdirSync(join(tmp, "machine"), { recursive: true })
    for (const data of ["null", "[]", "1", "{ 깨진 JSON"]) {
      writeFileSync(memory(), data)
      const asked = answers("private")
      assert.equal(repoVisibility(dir, asked.lookup, 1000), "private", data)
      assert.equal(repoVisibility(dir, asked.lookup, 1000), "private", data)
      assert.equal(asked.count, 1, data)
    }
  })

  test("기억한 값이 다른 꼴이거나 시각이 나중이면 비공개로 믿지 않고 다시 묻는다", () => {
    const dir = repo()
    const key = withGitExec(mem.exec, () => repoKey(dir)) ?? ""
    mkdirSync(join(tmp, "machine"), { recursive: true })
    for (const known of [{ visibility: "private", at: 1001 }, { visibility: "private", at: "1000" }, { visibility: "PRIVATE", at: 1000 }, { at: 1000 }, null]) {
      writeFileSync(memory(), JSON.stringify({ [key]: known }))
      const asked = answers("public")
      assert.equal(repoVisibility(dir, asked.lookup, 1000), "public", JSON.stringify(known))
      assert.equal(asked.count, 1, JSON.stringify(known))
    }
  })

  test("ORCH_MACHINE_DIR 이 없으면 홈 아래 기본 폴더에 기억한다", () => {
    const dir = repo()
    const [home, machine] = [process.env.HOME, process.env.ORCH_MACHINE_DIR]
    process.env.HOME = mkdtempSync(join(tmp, "home-"))
    delete process.env.ORCH_MACHINE_DIR
    try {
      assert.equal(
        repoVisibility(dir, () => "public", 1000),
        "public",
      )
      assert.ok(existsSync(join(process.env.HOME, ".cache", "orch", "repo-visibility.json")))
    } finally {
      if (home === undefined) delete process.env.HOME
      else process.env.HOME = home
      process.env.ORCH_MACHINE_DIR = machine
    }
  })
})

describe("doctor 안내(REQ2)", () => {
  const git = new MemoryGit()
  const read = (...args: Parameters<typeof privateWordsLines>) => withGitExec(git.exec, () => privateWordsLines(...args))

  function home(words: string | null): void {
    const dir = mkdtempSync(join(tmp, "home-"))
    if (words !== null) {
      mkdirSync(join(dir, ".config", "orch"), { recursive: true })
      writeFileSync(join(dir, ".config", "orch", "private-words.txt"), words)
    }
    process.env.HOME = dir
  }

  test("공개 저장소에서 목록이 없으면 한 줄로 알리고, 있거나 비공개면 내지 않는다", () => {
    const dir = mkdtempSync(join(tmp, "doctor-"))
    home(null)
    const lines = read(dir, () => "public")
    assert.match(lines[0], /^PRIVATE-WORDS-MISSING .*\.config\/orch\/private-words\.txt$/)
    assert.equal(lines.filter((line) => !line.startsWith("  ")).length, 1)
    home("# 비었다\n")
    assert.equal(read(mkdtempSync(join(tmp, "doctor-")), () => "public").length, 2)
    assert.deepEqual(
      read(mkdtempSync(join(tmp, "doctor-")), () => "private"),
      [],
    )
    assert.deepEqual(
      read(mkdtempSync(join(tmp, "doctor-")), () => "unknown"),
      [],
    )
    home(`${WORD}\n`)
    let asked = false
    assert.deepEqual(
      read(mkdtempSync(join(tmp, "doctor-")), () => {
        asked = true
        return "public"
      }),
      [],
    )
    assert.equal(asked, false)
  })

  test("장치 이름만 있고 목록이 비었으면 여전히 목록이 없다고 알린다(REQ7)", () => {
    const saved = process.env.ORCH_MULTI_MAC_POLICY
    process.env.ORCH_MULTI_MAC_POLICY = policy([{ id: "p", names: ["n"], addresses: ["a"], devices: [DEVICE] }])
    try {
      home(null)
      const lines = read(mkdtempSync(join(tmp, "doctor-")), () => "public")
      assert.match(lines[0] ?? "", /^PRIVATE-WORDS-MISSING /)
    } finally {
      process.env.ORCH_MULTI_MAC_POLICY = saved
    }
  })
})
