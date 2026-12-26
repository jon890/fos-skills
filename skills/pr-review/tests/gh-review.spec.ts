// pr-review 의 gh-review-list, gh-review-post, render-comments 명령 경계 테스트. 호스트 결정은 gh-host.spec.ts 가 본다.
// 프로세스를 띄우지 않는다. 각 명령의 main 을 부르고 kit/io.ts 의 useIo 로 출력과 자식 실행(gh, ssh, git)을 가짜로 바꿔 끼운다.
// stdout 바이트, 가짜 gh 가 받은 인자와 payload, 종료 코드를 본다. GitHub 에는 닿지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test, type TestContext } from "node:test"
import { main as listMain } from "../scripts/gh-review-list.ts"
import { main as postMain } from "../scripts/gh-review-post.ts"
import { main as renderMain } from "../scripts/render-comments.ts"
import { useIo } from "../scripts/kit/io.ts"
import { tempDir } from "./helpers.ts"

// ── 명령 경계: 구현을 바꿀 때 이 묶음만 고친다 ──
const COMMANDS = {
  list: listMain,
  post: postMain,
  render: renderMain,
}
// 명령이 읽는 환경 변수. 부를 때마다 이 값만 바꾸고 끝나면 되돌린다
const ENV_KEYS = ["GH_HOST", "DRY_RUN"]
// ──

const NOTICE = "🤖 이 리뷰는 AI 가 작성했습니다."
const HUMAN_NOTICE = "🤖 이 리뷰는 AI 가 작성했고, 등록 전에 사람이 확인했습니다."

// gh 규칙: 인자가 match 의 낱말을 모두 가진 첫 규칙의 stdout 과 종료 코드를 낸다. code 가 null 이면 gh 가 신호로 끝난 것이다
type Rule = { match: string[]; stdout?: string; code?: number | null }
type Call = { argv: string[]; input: string | null; ghHost: string | null }
type Spawned = { status: number | null; stdout: string; stderr: string }

function setup(t: TestContext, opts: { origin?: string | null } = {}) {
  const root = tempDir("pr-review-", t)
  let rules: Rule[] = []
  const setRules = (next: Rule[]) => {
    rules = [
      ...next,
      ...mine,
      { match: ["/files?per_page=100"], stdout: JSON.stringify([["a/b.ts", "c.ts", "a.ts", "b:c.ts"].map((filename) => ({ filename, patch: "@@ -1,20 +1,20 @@\n context" }))]) },
    ]
  }
  // 댓글 9 는 PR 5 에 내가 쓴 것이다. 앞에 규칙을 두면 바뀐다
  const mine: Rule[] = [
    { match: ["pulls/comments/9", ".node_id"], stdout: "NODE9\n" },
    { match: ["graphql", "id=NODE9"], stdout: JSON.stringify({ data: { node: { viewerDidAuthor: true, pullRequest: { number: 5 } } } }) },
  ]
  setRules([])
  const ghCalls: Call[] = []
  const repo = join(root, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  const origin = opts.origin === undefined ? "git@github.com:o/r.git" : opts.origin

  const gh = (argv: string[], env: NodeJS.ProcessEnv | undefined): Spawned => {
    const at = argv.indexOf("--input")
    ghCalls.push({ argv, input: at >= 0 ? readFileSync(argv[at + 1], "utf8") : null, ghHost: env?.GH_HOST ?? null })
    const line = argv.join(" ")
    const rule = rules.find((r) => r.match.every((m) => line.includes(m))) ?? { stdout: "", code: 0 }
    return { status: rule.code === undefined ? 0 : rule.code, stdout: rule.stdout ?? "", stderr: "" }
  }
  const git = (argv: string[]): Spawned => {
    const line = argv.join(" ")
    if (line === "remote get-url origin") return origin === null ? { status: 2, stdout: "", stderr: "error: No such remote 'origin'\n" } : { status: 0, stdout: `${origin}\n`, stderr: "" }
    if (line === "rev-parse --git-path review-launch.json") return { status: 0, stdout: `${join(repo, ".git", "review-launch.json")}\n`, stderr: "" }
    throw new Error(`테스트가 정하지 않은 git 호출: git ${line}`)
  }
  const answer = (command: string, argv: string[], env?: NodeJS.ProcessEnv): Spawned => {
    if (command === "gh") return gh(argv, env)
    if (command === "git") return git(argv)
    if (command === "ssh") return { status: 0, stdout: `hostname ${argv[1]}\n`, stderr: "" }
    throw new Error(`테스트가 정하지 않은 실행: ${command} ${argv.join(" ")}`)
  }
  // 실제 spawnSync 처럼 encoding 을 주지 않으면 Buffer 로 낸다
  const spawn = (command: string, argv: string[], options?: { env?: NodeJS.ProcessEnv; encoding?: string }) => {
    const done = answer(command, argv, options?.env)
    return options?.encoding ? done : { ...done, stdout: Buffer.from(done.stdout), stderr: Buffer.from(done.stderr) }
  }

  const calls = (): Call[] => [...ghCalls]
  const run = (command: (argv: string[]) => number, args: string[], extra: NodeJS.ProcessEnv = {}) => {
    const out = { 1: "", 2: "" }
    const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
    for (const key of ENV_KEYS) {
      if (extra[key] === undefined) delete process.env[key]
      else process.env[key] = extra[key]
    }
    const previous = useIo({ write: (fd, text) => void (out[fd] += text), spawnSync: spawn as never })
    try {
      const code = command(args)
      return { code, stdout: out[1], stderr: out[2] }
    } finally {
      useIo(previous)
      for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
    }
  }
  const write = (name: string, text: string) => {
    const path = join(root, name)
    writeFileSync(path, text)
    return path
  }
  return { root, repo, setRules, calls, run, write }
}

describe("gh-review-list", () => {
  const rows = [
    { id: 1, user: { login: "alice" }, path: "src/a.ts", line: 10, body: "첫 줄\n둘째 줄" },
    { id: 2, in_reply_to_id: 1, user: { login: "bob" }, path: "src/a.ts", line: 10, body: "x".repeat(60) },
    { id: 3, user: { login: "bob" }, path: "b.ts", line: null, body: "다른 스레드" },
  ]
  const pages = JSON.stringify([rows.slice(0, 2), rows.slice(2)])
  const head = "주의: line 이 null 인 댓글은 이 목록에서 빠질 수 있다. 개수로 등록 성공을 판정하지 않는다.\n\n"
  const entry = (kind: string, id: number, login: string, where: string, first: string) => `${kind} ${id}  ${login.padEnd(16)} ${where}\n     ${first}\n`

  test("모든 댓글을 낸다", (t) => {
    const s = setup(t)
    s.setRules([{ match: ["--slurp", "repos/o/r/pulls/7/comments?per_page=100"], stdout: pages }])
    const done = s.run(COMMANDS.list, ["o/r", "7"])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(
      done.stdout,
      `댓글 3건\n${head}${entry("루트", 1, "alice", "a.ts:10", "첫 줄")}${entry("답글", 2, "bob", "a.ts:10", "x".repeat(50))}${entry("루트", 3, "bob", "b.ts:None", "다른 스레드")}`,
    )
    assert.equal(s.calls()[0].ghHost, "github.com")
  })

  test("다른 저장소에서 부르면 origin 이 아니라 대상 저장소가 있는 호스트를 조회한다", (t) => {
    const s = setup(t, { origin: "git@wrong.example:other/repo.git" })
    s.setRules([
      { match: ["auth", "status"], stdout: "ghe.example.com\n  ✓ Logged in\n" },
      { match: ["--slurp"], stdout: pages },
    ])
    assert.equal(s.run(COMMANDS.list, ["o/r", "7"]).code, 0)
    assert.equal(s.calls().at(-1)!.ghHost, "ghe.example.com")
  })

  test("--thread 는 루트와 그 답글만 낸다", (t) => {
    const s = setup(t)
    s.setRules([{ match: ["--slurp"], stdout: pages }])
    const done = s.run(COMMANDS.list, ["o/r", "7", "--thread", "1"])
    assert.equal(done.stdout, `댓글 2건\n${head}${entry("루트", 1, "alice", "a.ts:10", "첫 줄")}${entry("답글", 2, "bob", "a.ts:10", "x".repeat(50))}`)
  })

  test("--mine 은 gh api user 의 로그인만 낸다", (t) => {
    const s = setup(t)
    s.setRules([
      { match: ["api", "user", "--jq", ".login"], stdout: "bob\n" },
      { match: ["--slurp"], stdout: pages },
    ])
    const done = s.run(COMMANDS.list, ["o/r", "7", "--mine"])
    assert.equal(done.stdout, `댓글 2건\n${head}${entry("답글", 2, "bob", "a.ts:10", "x".repeat(50))}${entry("루트", 3, "bob", "b.ts:None", "다른 스레드")}`)
  })

  test("모르는 옵션과 빠진 인자는 1", (t) => {
    const s = setup(t)
    const unknown = s.run(COMMANDS.list, ["o/r", "7", "--nope"])
    assert.equal(unknown.code, 1)
    assert.match(unknown.stderr, /알 수 없는 옵션: --nope/)
    assert.equal(s.run(COMMANDS.list, ["o/r"]).code, 1)
    assert.equal(s.run(COMMANDS.list, ["o/r", "7", "--thread"]).code, 1)
  })

  test("탈퇴한 계정의 댓글은 알 수 없는 작성자로 내고 나머지를 계속 읽으며, 내 댓글로 세지 않는다", (t) => {
    const s = setup(t)
    const ghost = { id: 4, user: null, path: "b.ts", line: 2, body: "떠난 사람" }
    s.setRules([
      { match: ["api", "user", "--jq", ".login"], stdout: "bob\n" },
      { match: ["--slurp"], stdout: JSON.stringify([[ghost, ...rows]]) },
    ])
    const done = s.run(COMMANDS.list, ["o/r", "7"])
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stdout, /^댓글 4건\n/)
    assert.match(done.stdout, /루트 4  알 수 없는 작성자 +b\.ts:2\n {5}떠난 사람\n루트 1  alice/)
    const mine = s.run(COMMANDS.list, ["o/r", "7", "--mine"])
    assert.match(mine.stdout, /^댓글 2건\n/)
    assert.ok(!mine.stdout.includes("떠난 사람"))
  })

  test("gh 가 실패하면 0 이 아니게 끝난다", (t) => {
    const s = setup(t)
    s.setRules([{ match: ["--slurp"], code: 1 }])
    assert.notEqual(s.run(COMMANDS.list, ["o/r", "7"]).code, 0)
  })
})

describe("render-comments", () => {
  test("JSON 파일과 인자로 같은 출력을 낸다", (t) => {
    const s = setup(t)
    const file = s.write(
      "rows.json",
      JSON.stringify([
        { id: 5, user: { login: "me" }, path: "a/b.ts", line: 3, body: "한글 본문" },
        { id: 6, in_reply_to_id: 5, user: { login: "you" }, path: "a/b.ts", line: 3, body: "r" },
      ]),
    )
    const done = s.run(COMMANDS.render, [file, "5", "0", "me"])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(
      done.stdout,
      `댓글 2건\n주의: line 이 null 인 댓글은 이 목록에서 빠질 수 있다. 개수로 등록 성공을 판정하지 않는다.\n\n루트 5  ${"me".padEnd(16)} b.ts:3\n     한글 본문\n답글 6  ${"you".padEnd(16)} b.ts:3\n     r\n`,
    )
    assert.equal(s.run(COMMANDS.render, [file, "", "1", "you"]).stdout.startsWith("댓글 1건\n"), true)
  })
})

describe("gh-review-post", () => {
  const REVIEW = "🟠 **P2 높음**\n본문 낱말A\n"
  const SUMMARY = "## 코드 리뷰\n요약 낱말S\n"

  function post(s: ReturnType<typeof setup>, args: string[], extra: NodeJS.ProcessEnv = {}) {
    return s.run(COMMANDS.post, args, extra)
  }

  test("가장 높은 P0 등급도 등록할 수 있다", (t) => {
    const s = setup(t)
    const body = s.write("body.md", "🔴 **P0 긴급**\n본문 낱말A\n")
    const done = post(s, ["--edit", "o/r", "5", "9", body, "낱말A"], { DRY_RUN: "1" })
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stdout, /첫 줄 {3}: 🔴 \*\*P0 긴급\*\*/)
  })

  test("호스트를 찾지 못하면 등록하지 않고 1 로 끝난다", (t) => {
    const s = setup(t, { origin: null })
    const done = post(s, ["o/r", "5", "a/b.ts", "12", s.write("body.md", REVIEW), "낱말A"])
    assert.equal(done.code, 1)
    assert.match(done.stderr, /저장소의 호스트를 찾지 못했습니다/)
    assert.ok(s.calls().every((call) => call.input === null))
  })

  test("DRY_RUN 은 검증만 하고 모드별 머리 줄을 낸다", (t) => {
    const s = setup(t)
    const body = s.write("body.md", REVIEW)
    const summary = s.write("summary.md", SUMMARY)
    const dry = { DRY_RUN: "1" }
    const tail = `첫 줄   : 🟠 **P2 높음**\n검증    : 통과\nDRY_RUN=1 이므로 등록하지 않고 종료합니다.\n`
    const top = "호스트  : github.com\n대상    : o/r PR #5\n"
    assert.equal(post(s, ["o/r", "5", "a/b.ts", "12", body, "낱말A"], dry).stdout, `${top}위치    : a/b.ts:12\n${tail}`)
    assert.equal(post(s, ["--reply", "o/r", "5", "9", body, "낱말A"], dry).stdout, `${top}답글 대상: 댓글 9\n${tail}`)
    assert.equal(post(s, ["--edit", "o/r", "5", "9", body, "낱말A"], dry).stdout, `${top}수정 대상: 댓글 9\n${tail}`)
    assert.equal(post(s, ["--summary", "o/r", "5", summary, "낱말S"], dry).stdout, `${top}위치    : 리뷰 요약\n첫 줄   : ## 코드 리뷰\n검증    : 통과\nDRY_RUN=1 이므로 등록하지 않고 종료합니다.\n`)
    const batch = post(s, ["--batch", "o/r", "5", summary, "낱말S", "--", `a/b.ts:3:${body}`, `c.ts:4:${body}`], dry)
    assert.equal(batch.stdout, `${top}위치    : 리뷰 요약과 인라인 2건\n첫 줄   : ## 코드 리뷰\n검증    : 통과\nDRY_RUN=1 이므로 등록하지 않고 종료합니다.\n`)
    // 조회만 한다. 쓰는 호출은 메서드(-X)나 payload(--input)를 준다
    assert.ok(s.calls().length > 0)
    assert.ok(s.calls().every((call) => !call.argv.includes("-X") && !call.argv.includes("--input")))
  })

  for (const mode of ["review", "batch"]) {
    for (const dry of [true, false]) {
      test(`${mode} ${dry ? "DRY_RUN" : "등록"} 에서 diff 밖 줄은 거절하고 범위 안 줄은 통과한다`, (t) => {
        const s = setup(t)
        const body = s.write("body.md", REVIEW)
        const summary = s.write("summary.md", SUMMARY)
        s.setRules([
          {
            match: ["/files?per_page=100"],
            stdout: JSON.stringify([[{ filename: "other.ts", patch: "@@ -1 +1 @@" }], [{ filename: "a.ts", patch: "@@ -2,3 +2,3 @@\n context\n-old\n+new\n context\n@@ -9 +9 @@\n+last" }]]),
          },
          { match: ["reviews", "POST"], stdout: JSON.stringify({ id: 77 }) },
          { match: ["pulls/5/comments"], stdout: "  댓글 11  a.ts:3  첫 줄: x\n" },
        ])
        for (const line of [179, 1, 5, 8, 10, 0]) {
          const args = mode === "review" ? ["o/r", "5", "a.ts", String(line), body, "낱말A"] : ["--batch", "o/r", "5", summary, "낱말S", "--", `a.ts:${line}:${body}`]
          const done = post(s, args, dry ? { DRY_RUN: "1" } : {})
          assert.equal(done.code, 1, done.stderr)
          assert.match(done.stderr, new RegExp(`a.ts:${line}`))
          assert.doesNotMatch(done.stdout, /검증    : 통과/)
        }
        assert.ok(
          s.calls().every((call) => call.input === null),
          "거절한 위치는 등록 API 를 호출하지 않는다",
        )
        for (const line of [2, 3, 4, 9]) {
          const args = mode === "review" ? ["o/r", "5", "a.ts", String(line), body, "낱말A"] : ["--batch", "o/r", "5", summary, "낱말S", "--", `a.ts:${line}:${body}`]
          const done = post(s, args, dry ? { DRY_RUN: "1" } : {})
          assert.equal(done.code, 0, done.stderr)
        }
        assert.ok(s.calls().some((call) => call.argv.includes("--paginate") && call.argv.includes("--slurp")))
      })
    }
  }

  test("파일이 없거나 patch 가 없거나 새 파일 쪽 범위가 비면 등록 전에 거절한다", (t) => {
    const s = setup(t)
    const body = s.write("body.md", REVIEW)
    s.setRules([{ match: ["/files?per_page=100"], stdout: JSON.stringify([[{ filename: "binary.ts" }, { filename: "deleted.ts", patch: "@@ -1,3 +0,0 @@" }]]) }])
    for (const [file, reason] of [
      ["missing.ts", /PR 의 변경 파일에 없습니다/],
      ["binary.ts", /diff patch 가 없어.*GitHub 화면에서 파일 단위 댓글/],
      ["deleted.ts", /PR head 의 새 파일 쪽 diff 범위/],
    ] as const) {
      const done = post(s, ["o/r", "5", file, "1", body, "낱말A"], { DRY_RUN: "1" })
      assert.equal(done.code, 1)
      assert.ok(done.stderr.includes(`${file}:1`))
      assert.match(done.stderr, reason)
    }
    assert.ok(s.calls().every((call) => call.input === null))
  })

  test("묶음의 뒤쪽 위치가 잘못돼도 리뷰 전체를 등록하지 않는다", (t) => {
    const s = setup(t)
    const body = s.write("body.md", REVIEW)
    const done = post(s, ["--batch", "o/r", "5", s.write("summary.md", SUMMARY), "낱말S", "--", `a.ts:3:${body}`, `a.ts:179:${body}`])
    assert.equal(done.code, 1)
    assert.match(done.stderr, /a.ts:179/)
    assert.ok(s.calls().every((call) => call.input === null))
  })

  test("이름이 바뀐 파일은 새 경로로 검사하고 줄 수가 생략된 추가 hunk 를 허용한다", (t) => {
    const s = setup(t)
    s.setRules([{ match: ["/files?per_page=100"], stdout: JSON.stringify([[{ filename: "new:name.ts", previous_filename: "old.ts", patch: "@@ -0,0 +1 @@\n+added" }]]) }])
    const body = s.write("body.md", REVIEW)
    assert.equal(post(s, ["--batch", "o/r", "5", s.write("summary.md", SUMMARY), "낱말S", "--", `new:name.ts:1:${body}`], { DRY_RUN: "1" }).code, 0)
    const old = post(s, ["o/r", "5", "old.ts", "1", body, "낱말A"], { DRY_RUN: "1" })
    assert.equal(old.code, 1)
    assert.match(old.stderr, /PR 의 변경 파일에 없습니다: old.ts:1/)
  })

  test("diff 조회에 실패하면 gh 의 종료 코드를 유지하고 등록하지 않는다", (t) => {
    const s = setup(t)
    s.setRules([{ match: ["/files?per_page=100"], code: 4 }])
    const done = post(s, ["o/r", "5", "a.ts", "3", s.write("body.md", REVIEW), "낱말A"])
    assert.equal(done.code, 4)
    assert.ok(s.calls().every((call) => call.input === null))
  })

  describe("등록 전 거부는 1 과 stderr 문구", () => {
    const cases: [string, (s: ReturnType<typeof setup>) => string[], RegExp][] = [
      ["등급 줄이 아님", (s) => ["o/r", "5", "a.ts", "1", s.write("b.md", "그냥 글\n"), "글"], /본문 첫 줄이 색 원과 등급/],
      ["핵심 낱말 없음", (s) => ["o/r", "5", "a.ts", "1", s.write("b.md", REVIEW)], /핵심 낱말을 하나 이상 넘기세요/],
      ["본문에 낱말이 없음", (s) => ["o/r", "5", "a.ts", "1", s.write("b.md", REVIEW), "없는낱말"], /본문에 '없는낱말' 가 없습니다/],
      ["빈 본문 파일", (s) => ["o/r", "5", "a.ts", "1", s.write("b.md", ""), "글"], /본문 파일이 비어 있습니다/],
      ["봇 재트리거 토큰", (s) => ["o/r", "5", "a.ts", "1", s.write("b.md", `${REVIEW}@claude 봐줘\n`), "낱말A"], /봇 재트리거 토큰/],
      ["대소문자가 다른 봇 재트리거 토큰", (s) => ["o/r", "5", "a.ts", "1", s.write("b.md", `${REVIEW}@Claude 봐줘\n`), "낱말A"], /봇 재트리거 토큰/],
      ["요약 첫 줄", (s) => ["--summary", "o/r", "5", s.write("b.md", REVIEW), "낱말A"], /요약 첫 줄이 '## 코드 리뷰' 로 시작하지 않습니다/],
      ["핵심 낱말 중 하나만 있음", (s) => ["o/r", "5", "a.ts", "1", s.write("b.md", REVIEW), "낱말A", "없는낱말"], /본문에 '없는낱말' 가 없습니다/],
      ["빈 PR 번호", (s) => ["--summary", "o/r", "", s.write("b.md", SUMMARY), "낱말S"], /PR 번호/],
      ["요약 모드에 준 인라인", (s) => ["--summary", "o/r", "5", s.write("b.md", SUMMARY), "낱말S", "--", `a.ts:3:${s.write("i.md", REVIEW)}`], /본문에 '--' 가 없습니다/],
      ["묶음의 요약 첫 줄", (s) => ["--batch", "o/r", "5", s.write("b.md", REVIEW), "낱말A", "--", `a.ts:3:${s.write("i.md", REVIEW)}`], /요약 첫 줄이 '## 코드 리뷰' 로 시작하지 않습니다/],
      ["묶음에 인라인 없음", (s) => ["--batch", "o/r", "5", s.write("b.md", SUMMARY), "낱말S"], /묶음 모드는 '--' 뒤에/],
      ["묶음 줄 번호", (s) => ["--batch", "o/r", "5", s.write("b.md", SUMMARY), "낱말S", "--", `a.ts:x:${s.write("i.md", REVIEW)}`], /줄 번호를 읽지 못했습니다/],
      ["묶음 인라인 등급", (s) => ["--batch", "o/r", "5", s.write("b.md", SUMMARY), "낱말S", "--", `a.ts:3:${s.write("i.md", "글\n")}`], /첫 줄이 색 원과 등급/],
      ["수정 모드 등급", (s) => ["--edit", "o/r", "5", "9", s.write("b.md", "글\n"), "글"], /본문 첫 줄이 색 원과 등급/],
    ]
    for (const [name, args, message] of cases) {
      test(name, (t) => {
        const s = setup(t)
        const done = post(s, args(s))
        assert.equal(done.code, 1, done.stdout)
        assert.match(done.stderr, message)
        assert.equal(s.calls().length, 0)
      })
    }
    test("봇 토큰 바로 뒤의 한글은 낱말이 이어진 것이라 막지 않고, 공백이나 문장 부호가 오면 막는다", (t) => {
      const s = setup(t)
      const dry = { DRY_RUN: "1" }
      assert.equal(post(s, ["o/r", "5", "a.ts", "1", s.write("b.md", `${REVIEW}@claude가 봐줘\n`), "낱말A"], dry).code, 0)
      assert.equal(post(s, ["o/r", "5", "a.ts", "1", s.write("b2.md", `${REVIEW}/review.\n`), "낱말A"], dry).code, 1)
    })

    test("코드 스팬과 코드 블록 안의 경로와 명령은 막지 않고, 코드 스팬 뒤의 봇 호출은 막는다", (t) => {
      const s = setup(t)
      const dry = { DRY_RUN: "1" }
      const code = "`src/review/Foo.java` 와 `gh pr comment --body /review` 를 본다.\n\n```sh\ngh pr comment --body '@claude'\n```\n"
      const inline = s.write("i.md", `${REVIEW}${code}`)
      const passed = post(s, ["--batch", "o/r", "5", s.write("s.md", `${SUMMARY}${code}`), "낱말S", "--", `a.ts:1:${inline}`], dry)
      assert.equal(passed.code, 0, passed.stderr)
      for (const text of ["`Foo`/review 다", "`설정` 을 @claude 가 본다", "1. 가\n   ```sh\n   x\n2. @claude 확인"]) {
        const args = ["--batch", "o/r", "5", s.write("s.md", SUMMARY), "낱말S", "--", `a.ts:1:${s.write("i.md", `${REVIEW}${text}\n`)}`]
        const blocked = post(s, args, dry)
        assert.equal(blocked.code, 1, text)
        assert.match(blocked.stderr, /봇 재트리거 토큰/)
      }
    })

    test("GitHub 웹에서 쓴 댓글처럼 줄바꿈이 CRLF 인 본문도 첫 줄의 등급을 읽는다", (t) => {
      const s = setup(t)
      const inline = s.write("i.md", REVIEW.replaceAll("\n", "\r\n"))
      const done = post(s, ["--edit", "o/r", "5", "9", inline, "낱말A"], { DRY_RUN: "1" })
      assert.equal(done.code, 0, done.stderr)
      assert.match(done.stdout, /첫 줄 {3}: 🟠 \*\*P2 높음\*\*\n/)
      const batch = post(s, ["--batch", "o/r", "5", s.write("s.md", SUMMARY), "낱말S", "--", `a.ts:1:${inline}`], { DRY_RUN: "1" })
      assert.equal(batch.code, 0, batch.stderr)
    })

    test("줄 번호가 정수가 아니면 등록 전에 1", (t) => {
      const s = setup(t)
      for (const line of ["abc", "1e3", "12.0", "0x10"]) {
        const done = post(s, ["o/r", "5", "a.ts", line, s.write("b.md", REVIEW), "낱말A"])
        assert.equal(done.code, 1, line)
      }
      assert.deepEqual(s.calls(), [])
    })

    test("빠진 인자", (t) => {
      const s = setup(t)
      assert.equal(post(s, ["o/r"]).code, 1)
    })
  })

  const posted = (id = 77) => JSON.stringify({ id, html_url: `http://x/${id}` })
  const verifyLine = "  댓글 11  a/b.ts:12  첫 줄: 🟠 **P2 높음**\n"

  test("인라인 등록: payload 바이트와 검증 출력", (t) => {
    const s = setup(t)
    const body = s.write("body.md", REVIEW)
    s.setRules([
      { match: ["reviews", "POST"], stdout: posted() },
      { match: ["--paginate", "pulls/5/comments", "--jq"], stdout: verifyLine },
    ])
    const done = post(s, ["o/r", "5", "a/b.ts", "12", body, "낱말A"])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(done.stdout, `호스트  : github.com\n대상    : o/r PR #5\n위치    : a/b.ts:12\n첫 줄   : 🟠 **P2 높음**\n검증    : 통과\n등록 완료: 리뷰 77\n${verifyLine}`)
    const create = s.calls().find((call) => call.input !== null)!
    assert.equal(create.ghHost, "github.com")
    assert.equal(create.input, `{"event": "COMMENT", "comments": [{"path": "a/b.ts", "line": 12, "side": "RIGHT", "body": "🟠 **P2 높음**\\n본문 낱말A\\n\\n<sub>${NOTICE}</sub>"}]}\n`)
  })

  test("--human-reviewed 는 사람 확인 문구를 붙이고, 없으면 확인을 말하지 않는다", (t) => {
    const s = setup(t)
    const body = s.write("body.md", REVIEW)
    s.setRules([
      { match: ["reviews", "POST"], stdout: posted() },
      { match: ["--jq"], stdout: verifyLine },
    ])
    const expected = (notice: string) => `{"event": "COMMENT", "comments": [{"path": "a/b.ts", "line": 12, "side": "RIGHT", "body": "🟠 **P2 높음**\\n본문 낱말A\\n\\n<sub>${notice}</sub>"}]}\n`
    assert.equal(post(s, ["--human-reviewed", "o/r", "5", "a/b.ts", "12", body, "낱말A"]).code, 0)
    assert.equal(s.calls().find((call) => call.input !== null)!.input, expected(HUMAN_NOTICE))
    assert.ok(!NOTICE.includes("사람이 확인"))
  })

  test("요약 모드도 --human-reviewed 로 문구를 고른다", (t) => {
    const s = setup(t)
    const summary = s.write("summary.md", SUMMARY)
    s.setRules([{ match: ["reviews", "POST"], stdout: posted() }])
    assert.equal(post(s, ["--human-reviewed", "--summary", "o/r", "5", summary, "낱말S"]).code, 0)
    assert.ok(
      s
        .calls()
        .find((call) => call.input !== null)!
        .input!.includes(`---\\n\\n${HUMAN_NOTICE}`),
    )
  })

  test("이미 AI 안내가 있으면 다시 붙이지 않는다", (t) => {
    const s = setup(t)
    const body = s.write("body.md", `${REVIEW}\n<sub>${NOTICE}</sub>\n`)
    s.setRules([
      { match: ["reviews", "POST"], stdout: posted() },
      { match: ["--jq"], stdout: verifyLine },
    ])
    assert.equal(post(s, ["o/r", "5", "a/b.ts", "12", body, "낱말A"]).code, 0)
    assert.equal(
      s.calls().find((call) => call.input !== null)!.input,
      `{"event": "COMMENT", "comments": [{"path": "a/b.ts", "line": 12, "side": "RIGHT", "body": "🟠 **P2 높음**\\n본문 낱말A\\n\\n<sub>${NOTICE}</sub>"}]}\n`,
    )
  })

  test("이미 사람 확인 안내가 있으면 기본 안내를 더 붙이지 않는다", (t) => {
    const s = setup(t)
    const body = s.write("body.md", `${REVIEW}\n<sub>${HUMAN_NOTICE}</sub>\n`)
    s.setRules([
      { match: ["reviews", "POST"], stdout: posted() },
      { match: ["--jq"], stdout: verifyLine },
    ])
    assert.equal(post(s, ["o/r", "5", "a/b.ts", "12", body, "낱말A"]).code, 0)
    assert.equal(
      s.calls().find((call) => call.input !== null)!.input,
      `{"event": "COMMENT", "comments": [{"path": "a/b.ts", "line": 12, "side": "RIGHT", "body": "🟠 **P2 높음**\\n본문 낱말A\\n\\n<sub>${HUMAN_NOTICE}</sub>"}]}\n`,
    )
  })

  test("줄에 붙은 댓글이 모자라면 1 과 stderr 경고", (t) => {
    const s = setup(t)
    s.setRules([
      { match: ["reviews", "POST"], stdout: posted() },
      { match: ["--jq"], stdout: "" },
    ])
    const done = post(s, ["o/r", "5", "a/b.ts", "12", s.write("body.md", REVIEW), "낱말A"])
    assert.equal(done.code, 1)
    assert.match(done.stdout, /등록 완료: 리뷰 77\n$/)
    assert.equal(done.stderr, "경고: 인라인 1건을 등록했지만 줄에 붙은 것은 0건입니다. 줄이 diff 에 없을 수 있습니다.\n")
  })

  test("묶음 인라인 가운데 일부만 줄에 붙었으면 1 과 경고", (t) => {
    const s = setup(t)
    const body = s.write("body.md", REVIEW)
    s.setRules([
      { match: ["reviews", "POST"], stdout: posted() },
      { match: ["--jq"], stdout: verifyLine },
    ])
    const done = post(s, ["--batch", "o/r", "5", s.write("s.md", SUMMARY), "낱말S", "--", `a/b.ts:12:${body}`, `c.ts:4:${body}`])
    assert.equal(done.code, 1)
    assert.match(done.stderr, /인라인 2건을 등록했지만 줄에 붙은 것은 1건/)
  })

  test("등록 확인은 이번 리뷰의 댓글 가운데 줄에 붙은 것만 센다", (t) => {
    const s = setup(t)
    s.setRules([
      { match: ["reviews", "POST"], stdout: posted() },
      { match: ["--jq"], stdout: verifyLine },
    ])
    assert.equal(post(s, ["o/r", "5", "a/b.ts", "12", s.write("body.md", REVIEW), "낱말A"]).code, 0)
    assert.match(s.calls().at(-1)!.argv.at(-1)!, /select\(\.pull_request_review_id == 77 and \.line != null\)/)
  })

  test("등록하던 gh 가 신호로 끊기면 등록했다고 하지 않고 1", (t) => {
    const s = setup(t)
    s.setRules([{ match: ["reviews", "POST"], code: null }])
    const done = post(s, ["--summary", "o/r", "5", s.write("s.md", SUMMARY), "낱말S"])
    assert.equal(done.code, 1)
    assert.doesNotMatch(done.stdout, /등록 완료/)
  })

  test("다른 저장소에서 등록해도 origin 이 아니라 대상 저장소가 있는 호스트에 올린다", (t) => {
    const s = setup(t, { origin: "git@wrong.example:other/repo.git" })
    s.setRules([
      { match: ["auth", "status"], stdout: "ghe.example.com\n" },
      { match: ["reviews", "POST"], stdout: posted() },
    ])
    const done = post(s, ["--summary", "o/r", "5", s.write("s.md", SUMMARY), "낱말S"])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(s.calls().find((call) => call.input !== null)!.ghHost, "ghe.example.com")
  })

  describe("--reviewed-commit", () => {
    const REVIEWED = "a".repeat(40)
    const PUSHED = "b".repeat(40)
    const headRule = (sha: string): Rule => ({ match: ["repos/o/r/pulls/5 ", ".head.sha"], stdout: `${sha}\n` })
    const modes = (s: ReturnType<typeof setup>) => {
      const body = s.write("body.md", REVIEW)
      const summary = s.write("summary.md", SUMMARY)
      return [
        ["o/r", "5", "a/b.ts", "12", body, "낱말A"],
        ["--summary", "o/r", "5", summary, "낱말S"],
        ["--batch", "o/r", "5", summary, "낱말S", "--", `a/b.ts:12:${body}`],
      ]
    }

    test("리뷰하는 동안 새 커밋이 올라왔으면 등록하지 않고 1", (t) => {
      const s = setup(t)
      s.setRules([headRule(PUSHED), { match: ["reviews", "POST"], stdout: posted() }, { match: ["--paginate", "--jq"], stdout: verifyLine }])
      for (const args of modes(s)) {
        for (const env of [{}, { DRY_RUN: "1" }]) {
          const done = post(s, ["--human-reviewed", "--reviewed-commit", REVIEWED, ...args], env)
          assert.equal(done.code, 1, done.stdout)
          assert.match(done.stderr, new RegExp(`${REVIEWED}[^]*${PUSHED}[^]*등록하지 않았습니다`))
        }
      }
      assert.ok(s.calls().every((call) => call.input === null))
    })

    test("head 가 그대로면 리뷰한 커밋에 묶어 등록한다", (t) => {
      const s = setup(t)
      s.setRules([headRule(REVIEWED), { match: ["reviews", "POST"], stdout: posted() }, { match: ["--paginate", "--jq"], stdout: verifyLine }])
      for (const args of modes(s)) {
        const done = post(s, ["--reviewed-commit", REVIEWED.toUpperCase(), "--human-reviewed", ...args])
        assert.equal(done.code, 0, done.stderr)
      }
      const payloads = s.calls().flatMap((call) => (call.input === null ? [] : [JSON.parse(call.input)]))
      assert.deepEqual(
        payloads.map((payload) => payload.commit_id),
        [REVIEWED, REVIEWED, REVIEWED],
      )
    })

    test("세 모드 모두 조회와 등록을 지정한 PR 에만 요청한다", (t) => {
      const s = setup(t)
      s.setRules([headRule(REVIEWED), { match: ["reviews", "POST"], stdout: posted() }, { match: ["--paginate", "--jq"], stdout: verifyLine }])
      for (const args of modes(s)) assert.equal(post(s, ["--reviewed-commit", REVIEWED, ...args]).code, 0)
      const paths = s.calls().map((call) => call.argv.find((arg) => arg.startsWith("repos/"))!)
      for (const path of paths) assert.match(path, /^repos\/o\/r\/pulls\/5(\/|$)/)
      const writes = s.calls().filter((call) => call.input !== null)
      assert.deepEqual(
        writes.map((call) => call.argv[1]),
        Array(3).fill("repos/o/r/pulls/5/reviews"),
      )
    })

    test("head 를 읽지 못하면 등록하지 않는다", (t) => {
      const s = setup(t)
      for (const [rule, code] of [
        [{ ...headRule(""), code: 4 }, 4],
        [headRule(""), 1],
      ] as const) {
        s.setRules([rule])
        assert.equal(post(s, ["--reviewed-commit", REVIEWED, ...modes(s)[0]]).code, code)
      }
      assert.ok(s.calls().every((call) => call.input === null))
    })

    test("SHA 가 40자리가 아니거나 답글과 수정 모드에 주면 조회 전에 1", (t) => {
      const s = setup(t)
      const body = s.write("body.md", REVIEW)
      for (const args of [
        ["--reviewed-commit", "abc1234", "o/r", "5", "a/b.ts", "12", body, "낱말A"],
        ["--reviewed-commit"],
        ["--reviewed-commit", REVIEWED, "--reply", "o/r", "5", "9", body, "낱말A"],
        ["--reviewed-commit", REVIEWED, "--edit", "o/r", "5", "9", body, "낱말A"],
      ]) {
        const done = post(s, args)
        assert.equal(done.code, 1, args.join(" "))
        assert.match(done.stderr, /--reviewed-commit/)
      }
      assert.deepEqual(s.calls(), [])
    })
  })

  test("요약 등록", (t) => {
    const s = setup(t)
    s.setRules([{ match: ["reviews", "POST"], stdout: posted() }])
    const done = post(s, ["--summary", "o/r", "5", s.write("s.md", SUMMARY), "낱말S"])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.endsWith("등록 완료: 요약 리뷰 77 http://x/77\n"))
    assert.equal(s.calls().find((call) => call.input !== null)!.input, `{"event": "COMMENT", "body": "## 코드 리뷰\\n요약 낱말S\\n\\n---\\n\\n${NOTICE}"}\n`)
  })

  for (const [repo, pr, sameProviderDueToLimit, repeated, expected] of [
    ["o/r", 5, true, false, 1],
    ["o/r", 5, true, true, 1],
    ["o/r", 6, true, false, 0],
    ["o/other", 5, true, false, 0],
    ["o/r", 5, false, false, 0],
  ] as const) {
    test(`요약에 한도로 같아진 제공자를 한 번 표시한다 (${repo}, ${pr}, ${sameProviderDueToLimit}, ${repeated})`, (t) => {
      const s = setup(t)
      writeFileSync(join(s.repo, ".git", "review-launch.json"), JSON.stringify({ repo, pr, sameProviderDueToLimit }))
      s.setRules([{ match: ["reviews", "POST"], stdout: posted() }])
      const note = "같은 제공자 리뷰(한도)"
      const body = repeated ? `${SUMMARY}\n${note}\n` : SUMMARY
      const done = post(s, ["--summary", "o/r", "5", s.write("s.md", body), "낱말S"])
      assert.equal(done.code, 0, done.stderr)
      const payload = JSON.parse(s.calls().find((call) => call.input !== null)!.input!)
      assert.equal(payload.body.split(note).length - 1, expected)
      assert.ok(payload.body.endsWith(NOTICE))
    })
  }

  // 옛 버전의 도구는 앞에 다른 낱말이 붙은 이름으로 적었다
  for (const [name, files, expected] of [
    ["옛 이름만 있으면 그 파일을 읽는다", { "old-review-launch.json": true }, 1],
    ["둘 다 있으면 새 이름을 쓴다", { "old-review-launch.json": true, "review-launch.json": false }, 0],
    ["이름이 다르면 읽지 않는다", { "review-launch.json.bak": true }, 0],
  ] as const) {
    test(`리뷰 시작 정보 파일: ${name}`, (t) => {
      const s = setup(t)
      for (const [file, sameProviderDueToLimit] of Object.entries(files)) writeFileSync(join(s.repo, ".git", file), JSON.stringify({ repo: "o/r", pr: 5, sameProviderDueToLimit }))
      s.setRules([{ match: ["reviews", "POST"], stdout: posted() }])
      const done = post(s, ["--summary", "o/r", "5", s.write("s.md", SUMMARY), "낱말S"])
      assert.equal(done.code, 0, done.stderr)
      const payload = JSON.parse(s.calls().find((call) => call.input !== null)!.input!)
      assert.equal(payload.body.split("같은 제공자 리뷰(한도)").length - 1, expected)
    })
  }

  test("묶음 등록", (t) => {
    const s = setup(t)
    const first = s.write("i1.md", "🔴 **P1 치명**\n첫 인라인\n")
    const second = s.write("i2.md", "🔵 **P4 낮음**\n둘째\n")
    s.setRules([
      { match: ["reviews", "POST"], stdout: posted(80) },
      { match: ["--jq"], stdout: "  댓글 1  a.ts:3  첫 줄: x\n  댓글 2  b:c.ts:4  첫 줄: y\n" },
    ])
    const done = post(s, ["--batch", "o/r", "5", s.write("s.md", SUMMARY), "낱말S", "첫 인라인", "--", `a.ts:3:${first}`, `b:c.ts:4:${second}`])
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stdout, /등록 완료: 리뷰 80\n/)
    assert.equal(
      s.calls().find((call) => call.input !== null)!.input,
      `{"event": "COMMENT", "body": "## 코드 리뷰\\n요약 낱말S\\n\\n---\\n\\n${NOTICE}", "comments": [{"path": "a.ts", "line": 3, "side": "RIGHT", "body": "🔴 **P1 치명**\\n첫 인라인\\n\\n<sub>${NOTICE}</sub>"}, {"path": "b:c.ts", "line": 4, "side": "RIGHT", "body": "🔵 **P4 낮음**\\n둘째\\n\\n<sub>${NOTICE}</sub>"}]}\n`,
    )
  })

  test("수정 등록", (t) => {
    const s = setup(t)
    s.setRules([{ match: ["pulls/comments/9", "PATCH"], stdout: "수정 완료: 댓글 9  a.ts  첫 줄: 🟠 **P2 높음**\n" }])
    const done = post(s, ["--edit", "o/r", "5", "9", s.write("b.md", REVIEW), "낱말A"])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.endsWith("수정 완료: 댓글 9  a.ts  첫 줄: 🟠 **P2 높음**\n"))
    assert.equal(s.calls().find((call) => call.input !== null)!.input, `{"body": "🟠 **P2 높음**\\n본문 낱말A\\n\\n<sub>${NOTICE}</sub>"}\n`)
  })

  for (const [name, node, message] of [
    ["다른 PR 의 댓글", { viewerDidAuthor: true, pullRequest: { number: 6 } }, /PR #5 의 댓글인지 확인하지 못했습니다/],
    ["다른 사람의 댓글", { viewerDidAuthor: false, pullRequest: { number: 5 } }, /내가 쓴 댓글인지 확인하지 못했습니다/],
    ["작성자를 알 수 없는 댓글", { pullRequest: { number: 5 } }, /내가 쓴 댓글인지 확인하지 못했습니다/],
    ["찾을 수 없는 댓글", null, /PR #5 의 댓글인지 확인하지 못했습니다/],
  ] as const) {
    test(`수정 모드는 ${name}이면 고치지 않고 1`, (t) => {
      const s = setup(t)
      s.setRules([{ match: ["graphql", "id=NODE9"], stdout: JSON.stringify({ data: { node } }) }])
      for (const env of [{}, { DRY_RUN: "1" }]) {
        const done = post(s, ["--edit", "o/r", "5", "9", s.write("b.md", REVIEW), "낱말A"], env)
        assert.equal(done.code, 1, done.stdout)
        assert.match(done.stderr, message)
      }
      assert.ok(!s.calls().some((call) => call.argv.includes("PATCH")))
    })
  }

  test("수정 모드는 댓글의 PR 번호와 내가 썼는지를 GitHub 에 묻는다", (t) => {
    const s = setup(t)
    assert.equal(post(s, ["--edit", "o/r", "5", "9", s.write("b.md", REVIEW), "낱말A"], { DRY_RUN: "1" }).code, 0)
    const query = s
      .calls()
      .find((call) => call.argv.includes("graphql"))!
      .argv.find((arg) => arg.startsWith("query="))!
    for (const field of [/\bviewerDidAuthor\b/, /pullRequest \{ number \}/]) assert.match(query, field)
  })

  test("수정 모드는 지정한 저장소의 그 댓글만 읽고 고친다", (t) => {
    const s = setup(t)
    assert.equal(post(s, ["--edit", "o/r", "5", "9", s.write("b.md", REVIEW), "낱말A"]).code, 0)
    const paths = s.calls().flatMap((call) => call.argv.filter((arg) => arg.startsWith("repos/")))
    assert.deepEqual(paths, ["repos/o/r/pulls/comments/9", "repos/o/r/pulls/comments/9"])
  })

  test("답글 등록은 본문 파일을 -F 로 보낸다", (t) => {
    const s = setup(t)
    const body = s.write("b.md", REVIEW)
    s.setRules([{ match: ["comments/9/replies"], stdout: JSON.stringify({ id: 11, in_reply_to_id: 9 }) }])
    const done = post(s, ["--reply", "o/r", "5", "9", body, "낱말A"])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.endsWith("등록 완료: 답글 11 (in_reply_to 9)\n"))
    assert.deepEqual(s.calls()[0].argv, ["api", "repos/o/r/pulls/5/comments/9/replies", "-X", "POST", "-F", `body=@${body}`])
  })
})
