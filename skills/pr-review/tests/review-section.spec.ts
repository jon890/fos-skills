// pr-review 의 review_section 명령 경계 테스트. 가짜 gh 가 PR 본문을 들고 있고, 바꾼 뒤의 본문을 글자 단위로 본다.
// 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, test, type TestContext } from "node:test"
import { main } from "../scripts/review_section.ts"
import { setup } from "./helpers.ts"

// ── 명령 경계: 구현을 바꿀 때 이 묶음만 고친다 ──
const COMMAND = main
// ──

const URL = "https://ghe.example.com/o/r/pull/7"
const START = "<!-- independent-review:start -->"
const END = "<!-- independent-review:end -->"
const OLD = "## 독립 리뷰\n\n- 리뷰한 커밋: aaa\n\n- 지적과 처리\n\n  | 등급 | 지적 | 처리 |\n  | --- | --- | --- |\n  | 🟠 P2 높음 | a.ts:1 | bbb |\n"
const NEW = "## 독립 리뷰\n\n- 리뷰한 커밋: ccc\n- 지적: 없음\n"
const marked = (section: string) => `${START}\n${section}${END}\n`
const FOOTER = "🤖 Generated with [Tool](https://example.com)\n"

// 본문을 가진 PR. 읽기는 지금 본문을, PATCH 는 받은 본문을 저장하고 돌려준다
function pull(t: TestContext, body: string | null, opts: { author?: string; url?: string; saved?: (body: string) => string } = {}) {
  const s = setup(t)
  const state = { body, patched: 0 }
  s.gh.setRules([
    { match: ["--json"], stdout: JSON.stringify({ author: { login: opts.author ?? "me" }, url: opts.url ?? URL }) },
    { match: [".login"], stdout: "me\n" },
    {
      match: ["PATCH"],
      get stdout() {
        const { argv } = s.gh.calls().at(-1)!
        const sent = JSON.parse(readFileSync(argv[argv.indexOf("--input") + 1], "utf8")) as { body: string }
        state.body = opts.saved ? opts.saved(sent.body) : sent.body
        state.patched++
        return JSON.stringify({ body: state.body })
      },
    },
    {
      match: ["/pulls/"],
      get stdout() {
        return JSON.stringify({ body: state.body })
      },
    },
  ])
  const put = (section = NEW) => s.exec(COMMAND, [URL, s.write("section.md", section)])
  return { s, state, put }
}

describe("review_section 이 표시 사이만 바꾼다", () => {
  // 표시 앞뒤의 글이 어떤 Markdown 이어도 그대로 남아야 한다
  const around: [name: string, before: string, after: string][] = [
    ["앞뒤에 다른 절이 있다", "## 작업\n\n가\n\n", "\n## 검증\n\n나\n"],
    ["뒤에 끝 안내 줄이 있다", "가\n\n", `\n---\n\n${FOOTER}`],
    ["앞 목록 안에 코드 블록이 있다", "- ```sh\n  # 준비\n  ```\n\n", "\n- ```sh\n  ## 실행\n  ```\n"],
    ["뒤에 굵은 글과 밑줄로 만든 제목이 있다", "", "**검증**\n---\n\n나\n\n결과\n===\n"],
    ["뒤에 두 줄짜리 밑줄 제목이 있다", "", "첫 줄\n둘째 줄\n---\n\n나\n"],
    ["접는 블록 안에 있다", "<details>\n<summary>리뷰</summary>\n\n", "\n</details>\n\n나\n"],
    ["앞의 중첩 목록과 인용 안에 닫힌 코드 블록이 있다", "- 가\n  - ```sh\n    나\n    ```\n\n> ~~~\n> 다\n> ~~~\n\n", ""],
    ["코드 블록 안에 같은 제목이 있다", `\`\`\`markdown\n${OLD}\`\`\`\n\n`, "\n끝\n"],
    ["뒤의 글이 줄바꿈 없이 끝난다", "", "나  "],
  ]
  for (const [name, before, after] of around) {
    for (const [kind, eol] of [
      ["LF", "\n"],
      ["CRLF", "\r\n"],
    ]) {
      test(`${name} (${kind})`, (t) => {
        const as = (text: string) => text.replaceAll("\n", eol)
        const { state, put } = pull(t, as(before + marked(OLD) + after))
        const done = put()
        assert.equal(done.code, 0, done.stderr)
        assert.equal(state.body, as(before + marked(NEW) + after))
      })
    }
  }

  test("예시로 적은 제목이 있어도 본문 끝에 빈 표시를 넣으면 그 사이에 쓴다", (t) => {
    const example = `\`\`\`markdown\n${OLD}\`\`\`\n\n`
    const { state, put } = pull(t, example + marked(""))
    assert.equal(put().code, 0)
    assert.equal(state.body, example + marked(NEW))
  })

  test("절에 자동 링크가 있으면 막지 않고 그 줄을 알린다", (t) => {
    const { state, put } = pull(t, marked(OLD))
    const done = put(`${NEW}- 앞 PR #12 에서 온 지적, \`#13\` 은 아니다\n`)
    assert.equal(done.code, 0)
    assert.equal(state.patched, 1)
    assert.match(done.stderr, /5번째 줄 #12/)
    assert.doesNotMatch(done.stderr, /#13/)
  })

  test("줄바꿈이 섞인 본문도 표시 밖은 한 글자도 바꾸지 않는다", (t) => {
    const { state, put } = pull(t, `가\r\n나  \n\n${marked(OLD)}\r\n## 끝\n다\r\n`)
    assert.equal(put().code, 0)
    assert.ok(state.body!.startsWith(`가\r\n나  \n\n${START}`))
    assert.ok(state.body!.endsWith(`${END}\n\r\n## 끝\n다\r\n`))
  })

  test("끝 표시가 본문의 마지막이고 줄바꿈이 없어도 바꾼다", (t) => {
    const { state, put } = pull(t, marked(OLD).trimEnd())
    assert.equal(put().code, 0)
    assert.equal(state.body, marked(NEW).trimEnd())
  })

  test("절을 읽은 뒤 다른 사람이 고친 다른 절을 되돌리지 않는다", (t) => {
    const { s, state, put } = pull(t, `가\n\n${marked(OLD)}`)
    assert.equal(s.exec(COMMAND, [URL]).stdout, OLD)
    state.body = `고쳤다\n\n${marked(OLD)}`
    assert.equal(put().code, 0)
    assert.equal(state.body, `고쳤다\n\n${marked(NEW)}`)
  })

  test("작성자를 확인한 조회가 돌려준 PR 을 고친다", (t) => {
    const { s, put } = pull(t, marked(OLD), { url: "https://ghe.example.com/new/name/pull/7" })
    assert.equal(put().code, 0)
    const calls = s.gh.calls().filter((c) => c.argv.some((a) => a.startsWith("repos/")))
    assert.equal(calls.length, 2)
    for (const { argv } of calls) assert.match(argv.join(" "), /--hostname ghe\.example\.com repos\/new\/name\/pulls\/7/)
  })
})

describe("review_section 이 표시와 함께 새로 넣는다", () => {
  const cases: [name: string, before: string | null, after: string][] = [
    ["본문 끝에 더한다", "## 작업\n\n가\n", `## 작업\n\n가\n\n${marked(NEW)}`],
    ["본문이 줄바꿈 없이 끝나도 빈 줄을 두고 더한다", "가", `가\n\n${marked(NEW)}`],
    ["끝 안내 줄이 있으면 그 앞에 넣는다", `가\n\n${FOOTER}`, `가\n\n${marked(NEW)}\n${FOOTER}`],
    ["끝 안내가 구분선과 여러 줄이면 모두의 앞에 넣는다", `가\n\n---\n${FOOTER}\n_Generated by Tool_\n`, `가\n\n${marked(NEW)}\n---\n${FOOTER}\n_Generated by Tool_\n`],
    ["끝 안내 앞의 밑줄 제목은 나누지 않는다", `가\n---\n${FOOTER}`, `가\n---\n\n${marked(NEW)}\n${FOOTER}`],
    ["본문이 비었으면 절만 쓴다", null, marked(NEW)],
    ["이름이 더 긴 제목은 이 절이 아니다", "## 독립 리뷰 요청\n", `## 독립 리뷰 요청\n\n${marked(NEW)}`],
    ["글 가운데 적힌 표시는 표시가 아니다", `\`${START}\` 를 쓴다\n`, `\`${START}\` 를 쓴다\n\n${marked(NEW)}`],
  ]
  for (const [name, before, after] of cases) {
    test(name, (t) => {
      const { state, put } = pull(t, before)
      const done = put()
      assert.equal(done.code, 0, done.stderr)
      assert.equal(state.body, after)
      // 다시 써도 늘지 않는다
      assert.equal(put().code, 0)
      assert.equal(state.body, after)
    })
  }

  test("CRLF 본문에는 CRLF 로 넣는다", (t) => {
    const { state, put } = pull(t, `가\r\n\r\n${FOOTER.replace("\n", "\r\n")}`)
    assert.equal(put().code, 0)
    assert.equal(state.body, `가\n\n${marked(NEW)}\n${FOOTER}`.replaceAll("\n", "\r\n"))
  })
})

describe("review_section 이 절을 읽는다", () => {
  test("표시 사이의 글만 내고 등록하지 않는다. 절이 없으면 아무것도 내지 않는다", (t) => {
    for (const [body, out] of [
      [`가\n\n${marked(OLD)}\n${FOOTER}`, OLD],
      ["가\n", ""],
    ]) {
      const { s, state } = pull(t, body)
      const done = s.exec(COMMAND, [URL])
      assert.deepEqual([done.code, done.stdout, state.patched], [0, out, 0])
    }
  })
})

describe("review_section 이 등록하지 않고 멈춘다", () => {
  const stops = (name: string, body: string, section: string, code: number, message: RegExp, author?: string) =>
    test(`${name}: ${code}`, (t) => {
      const { state, put } = pull(t, body, { author })
      const done = put(section)
      assert.equal(done.code, code)
      assert.match(done.stderr, message)
      assert.equal(state.patched, 0)
    })
  stops("표시 없이 제목만 있으면 표시를 붙이는 방법을 알린다", `가\n\n${OLD}`, NEW, 2, /independent-review:start/)
  stops("표시 없이 코드 블록 안에 제목이 있다", `\`\`\`\n${OLD}\`\`\`\n`, NEW, 2, /표시가 없다/)
  stops("표시 없이 목록 안에 제목이 있다", "- ## 독립 리뷰\n", NEW, 2, /표시가 없다/)
  stops("시작 표시만 있다", `${START}\n${OLD}`, NEW, 2, /하나씩/)
  stops("끝 표시만 있다", `${OLD}${END}\n`, NEW, 2, /하나씩/)
  stops("표시의 순서가 바뀌었다", `${END}\n${OLD}${START}\n`, NEW, 2, /하나씩/)
  stops("표시가 두 벌이다", marked(OLD) + marked(OLD), NEW, 2, /하나씩/)
  // 예시로 적은 표시를 진짜 절로 보고 바꾸면 안 된다
  const fenced: [name: string, open: string][] = [
    ["코드 블록", "```markdown"],
    ["물결 코드 블록", "~~~"],
    ["목록 안에서 연 코드 블록", "- ```sh"],
    ["번호 목록과 인용 안에서 연 코드 블록", "> 1. ~~~"],
    ["짧은 울타리로는 닫히지 않는 코드 블록", "````\n```"],
    ["들여 쓴 울타리로는 닫히지 않는 코드 블록", "```\n    ```"],
    ["목록이 끝난 뒤 새로 연 코드 블록", "- ```\n  가\n```"],
  ]
  for (const [name, open] of fenced) stops(`${name} 안에 표시 한 쌍이 예시로 있다`, `${open}\n${marked(OLD)}\`\`\`\n`, NEW, 2, /닫히지 않은 코드 블록/)
  stops("예시로 적은 제목이면 빈 표시를 넣는 방법을 알린다", `\`\`\`\n${OLD}\`\`\`\n`, NEW, 2, /예시로 적은 제목이면.*빈 표시 두 줄/)
  stops("절 파일이 다른 제목으로 시작한다", marked(OLD), "## 리뷰\n\n가\n", 2, /절 파일/)
  stops("절 파일에 표시가 들었다", marked(OLD), `${NEW}${END}\n`, 2, /절 파일/)
  stops("절 파일이 봇을 다시 부르는 낱말을 담았다", marked(OLD), `${NEW}\n@claude 확인\n`, 2, /재트리거 토큰/)
  stops("다른 사람의 PR 이다", marked(OLD), NEW, 4, /다른 계정/, "other")

  test("본문을 읽지 못하면 1", (t) => {
    const { s, put } = pull(t, marked(OLD))
    s.gh.setRules([
      { match: ["--json"], stdout: JSON.stringify({ author: { login: "me" }, url: URL }) },
      { match: [".login"], stdout: "me\n" },
      { match: ["repos/o/r/pulls/7"], stderr: "boom\n", code: 1 },
    ])
    const done = put()
    assert.deepEqual([done.code, done.stderr], [1, "boom\n"])
  })

  test("등록된 본문이 보낸 것과 다르면 1 로 알린다", (t) => {
    const { put } = pull(t, marked(OLD), { saved: (body) => body.replace("ccc", "zzz") })
    const done = put()
    assert.equal(done.code, 1)
    assert.match(done.stderr, /보낸 것과 다르다/)
  })

  test("GitHub 가 끝의 빈 줄만 지운 것은 다르다고 보지 않는다", (t) => {
    const { put } = pull(t, marked(OLD), { saved: (body) => body.trimEnd() })
    assert.equal(put().code, 0)
  })

  test("인자가 틀리거나 절 파일이 없으면 GitHub 를 부르지 않고 2", (t) => {
    const { s } = pull(t, OLD)
    for (const args of [[], ["7"], [URL, "a", "b"], ["https://ghe.example.com/o/r/issues/7"], [URL, "/없는/파일"]]) assert.equal(s.exec(COMMAND, args).code, 2)
    assert.equal(s.gh.calls().length, 0)
  })
})
