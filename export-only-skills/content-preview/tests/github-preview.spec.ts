// content-preview 의 GitHub 미리보기 생성기 명령 경계 테스트. 옵션, 생성한 HTML, 종료 코드를 본다.
// 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다.

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { runInNewContext } from "node:vm"
import { generate } from "./generator.ts"
import { SCRIPTS_DIR, tempDir } from "./helpers.ts"

// ── 명령 경계: 구현을 바꿀 때 이 묶음만 고친다 ──
const COMMAND = [process.execPath, join(SCRIPTS_DIR, "github-preview", "generate.ts")]
const PROG = "generate.ts"
// ──

const TEMPLATE = readFileSync(join(SCRIPTS_DIR, "github-preview", "template.html"), "utf8")
// 틀의 자리를 채운 기댓값. 문자열 치환은 $& 같은 표기를 해석하므로 split/join 으로 바꾼다
const replaceAll = (text: string, from: string, to: string) => text.split(from).join(to)
const INLINE = /<script>([\s\S]*?)<\/script>/.exec(TEMPLATE)![1]
const MARKED_URL = /<script src="([^"]*)"/.exec(TEMPLATE)![1]
const CHARSET = '<meta charset="utf-8">'
const POLICY = `<meta http-equiv="Content-Security-Policy" content="script-src 'sha256-${createHash("sha256").update(INLINE).digest("base64")}' ${MARKED_URL}; object-src 'none'; base-uri 'none'">`
const FRAME = TEMPLATE.replace(CHARSET, () => `${CHARSET}\n${POLICY}`)
const fill = (steps: [string, string][]) => steps.reduce((text, [from, to]) => replaceAll(text, from, to), FRAME)

describe("github-preview", () => {
  test("issue 와 pr 의 머리 표기", () => {
    const issue = generate(COMMAND, ["--title", "제목 <a>", "--repo", "o/r", "--md-file", "-"], { input: "# 본문" })
    assert.equal(issue.code, 0)
    assert.equal(issue.stdout, `생성 완료: ${issue.out}\n`)
    assert.equal(issue.stderr, "")
    assert.ok(issue.html.includes("제목 &lt;a&gt;"))
    assert.ok(issue.html.includes("Issue"))
    assert.ok(issue.html.includes("# 본문"))
    const pr = generate(COMMAND, ["--type", "pr", "--title", "t", "--repo", "o/r", "--md-file", "-"], { input: "x" })
    assert.ok(pr.html.includes("Pull Request"))
    assert.notEqual(pr.html, issue.html)
  })

  test("치환 결과가 템플릿 표기의 자리를 정확히 채운다", () => {
    const done = generate(COMMAND, ["--type", "pr", "--title", "T", "--repo", "o/r", "--md-file", "-"], { input: "BODY" })
    assert.equal(
      done.html,
      fill([
        ["{{TITLE}}", "T"],
        ["{{REPO}}", "o/r"],
        ["{{TYPE_CLASS}}", "pr"],
        ["{{TYPE_LABEL}}", "Pull Request"],
        ["{{MD_BODY}}", "BODY"],
      ]),
    )
  })

  test("생성한 HTML 의 head 에 content-preview 표지가 있어 보드 승인 카드가 산출물로 알아본다", () => {
    const done = generate(COMMAND, ["--type", "pr", "--title", "T", "--repo", "o/r", "--md-file", "-"], { input: "BODY" })
    const head = done.html.slice(0, done.html.indexOf("</head>"))
    assert.ok(head.includes('<meta name="generator" content="content-preview">'))
  })

  test("저장소를 주지 않으면 빈 칸이다", () => {
    const done = generate(COMMAND, ["--title", "T", "--md-file", "-"], { input: "x" })
    assert.equal(
      done.html,
      fill([
        ["{{TITLE}}", "T"],
        ["{{REPO}}", ""],
        ["{{TYPE_CLASS}}", "issue"],
        ["{{TYPE_LABEL}}", "Issue"],
        ["{{MD_BODY}}", "x"],
      ]),
    )
  })

  test("틀의 자리를 한 번만 바꿔 제목, 저장소, 본문에 든 틀 표기는 글자 그대로 남는다", () => {
    const title = "{{MD_BODY}} {{REPO}} {{TYPE_LABEL}} $&"
    const repo = "{{TYPE_CLASS}}/{{MD_BODY}}"
    const body = "{{REPO}} {{TITLE}} {{TYPE_LABEL}} {{없는 자리}} {{UNKNOWN}} $& $1"
    const done = generate(COMMAND, ["--type", "pr", "--title", title, "--repo", repo, "--md-file", "-"], { input: body })
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.html.includes(`<h1 class="gh-title">${title.replace("&", "&amp;")}</h1>`))
    assert.ok(done.html.includes(`<div class="gh-repo">${repo}</div>`))
    assert.ok(done.html.includes(`>${body}</script>`))
    assert.equal(done.html.split(body).length, 2, "본문은 한 번만 들어간다")
  })

  test("따옴표와 부호는 이스케이프한다", () => {
    const done = generate(COMMAND, ["--title", `a"b'c&d`, "--repo", "<o>/r", "--md-file", "-"], { input: "x" })
    assert.ok(done.html.includes("a&quot;b&#x27;c&amp;d"))
    assert.ok(done.html.includes("&lt;o&gt;/r"))
  })

  test("본문의 </script> 는 거부하고 이전 산출물을 지운다", () => {
    const done = generate(COMMAND, ["--title", "t", "--md-file", "-"], { input: "a </script> b", stale: "STALE" })
    assert.equal(done.code, 1)
    assert.ok(done.stderr.includes("본문에 '</script>' 가 포함되어"))
    assert.equal(done.html, "")
  })

  test("템플릿의 script 블록을 깨는 다른 꼴도 거부하고, 깨지 않는 꼴은 그대로 넣는다", () => {
    for (const input of ["a </SCRIPT> b", "a </script > b", "a </script\n> b", "a </script/> b", "a\n</script", "a `<!-- <script>` b"]) {
      const done = generate(COMMAND, ["--title", "t", "--md-file", "-"], { input, stale: "STALE" })
      assert.equal(done.code, 1, input)
      assert.ok(done.stderr.includes("미리보기가 깨진다"), input)
      assert.equal(done.html, "", input)
    }
    for (const input of ["a <!-- <script> --> b", "a <!-- 주석 --> <script> b", "a </scripts> b", "a <!--> <script> b"]) {
      const done = generate(COMMAND, ["--title", "t", "--md-file", "-"], { input })
      assert.equal(done.code, 0, input)
      assert.ok(done.html.includes(input), input)
    }
  })

  test("본문 파일은 CRLF 를 LF 로 읽고 표준 입력은 그대로 읽는다", () => {
    const dir = tempDir("content-preview-")
    const md = join(dir, "body.md")
    writeFileSync(md, "a\r\nb\r", "utf8")
    const file = generate(COMMAND, ["--title", "t", "--md-file", md], { dir })
    assert.ok(file.html.includes("a\nb\n"))
    const stdin = generate(COMMAND, ["--title", "t", "--md-file", "-"], { input: "a\r\nb\r" })
    assert.ok(stdin.html.includes("a\r\nb\r"))
  })

  test("고유 접두와 =값 꼴", () => {
    const done = generate(COMMAND, ["--ty", "pr", "--ti=t", "--re", "o/r", "--md", "-"], { input: "x" })
    assert.equal(done.code, 0)
    assert.ok(done.html.includes("Pull Request"))
  })

  test("여러 옵션의 접두, 필수 빠짐, 잘못된 값, 모르는 옵션은 사용법 오류이고 이전 산출물은 그대로다", () => {
    const cases = [
      ["--t", "x", "--title", "t", "--md-file", "-"],
      ["--md-file", "-"],
      ["--title", "t", "--md-file", "-", "--type", "bogus"],
      ["--title", "t", "--md-file", "-", "--bogus"],
      ["--title", "t", "--md-file", "-", "extra"],
    ]
    for (const args of cases) {
      const done = generate(COMMAND, args, { input: "x", stale: "STALE" })
      assert.equal(done.code, 2, args.join(" "))
      assert.equal(done.html, "STALE", args.join(" "))
      assert.ok(done.stderr.startsWith(`usage: ${PROG}`), args.join(" "))
    }
  })
})

describe("github-preview 화면", () => {
  // 틀의 스크립트를 가짜 문서에서 돌려 본문 자리에 들어간 HTML 을 낸다. marked 는 받은 글을 그대로 돌려준다
  function rendered(html: string): string {
    const content = { innerHTML: "", textContent: "" }
    const marked = { setOptions() {}, parse: (md: string) => md }
    const document = { getElementById: (id: string) => (id === "src" ? { textContent: html } : content) }
    runInNewContext(INLINE, { document, marked, window: { marked } })
    return content.innerHTML
  }

  test("GitHub 이 글자로 보이는 태그는 글자로 바꿔 뒤의 본문을 삼키지 않는다", () => {
    for (const tag of ["title", "textarea", "style", "xmp", "iframe", "noembed", "noframes", "script", "plaintext", "TITLE"]) {
      assert.equal(rendered(`<p>앞</p><${tag}> 뒤</${tag}>`), `<p>앞</p>&lt;${tag}> 뒤&lt;/${tag}>`)
    }
    const kept = "<p><titles></p><details><summary>상세</summary><s>지움</s></details>"
    assert.equal(rendered(kept), kept)
  })

  test("본문의 onerror 같은 스크립트가 돌지 않게 틀의 스크립트만 허용한다", () => {
    const done = generate(COMMAND, ["--title", "t", "--md-file", "-"], { input: '<img src=x onerror="alert(1)">' })
    assert.equal(done.code, 0)
    assert.ok(done.html.includes(POLICY), "CSP 가 없다")
    assert.ok(done.html.indexOf(POLICY) < done.html.indexOf("<script"), "CSP 는 첫 script 보다 앞에 있어야 한다")
    assert.ok(!POLICY.includes("unsafe-inline"))
  })
})
