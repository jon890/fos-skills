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
const [INLINE, MERMAID] = [...TEMPLATE.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, code]) => code)
const [MARKED_URL, MERMAID_URL] = [...TEMPLATE.matchAll(/<script src="([^"]*)"/g)].map(([, url]) => url)
const hash = (code: string) => `'sha256-${createHash("sha256").update(code).digest("base64")}'`
const CHARSET = '<meta charset="utf-8">'
const POLICY = `<meta http-equiv="Content-Security-Policy" content="script-src ${hash(INLINE)} ${hash(MERMAID)} ${MARKED_URL} ${MERMAID_URL}; object-src 'none'; base-uri 'none'">`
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
    assert.ok(!/unsafe-/.test(POLICY))
  })
})

// 틀의 mermaid 스크립트를 가짜 문서에서 돌린다. 실제 그림은 브라우저에서만 나오므로 여기서는 블록마다 무엇으로 바꾸는지만 본다
describe("github-preview mermaid", () => {
  class Node {
    [key: string]: unknown
    tag: string
    text: string
    children: Node[] = []
    parentNode: Node | null = null
    dataset: Record<string, string> = {}
    style = {}
    className = ""
    innerHTML = "<script></script>"
    constructor(tag: string, text = "", children: Node[] = []) {
      this.tag = tag
      this.text = text
      this.append(...children)
    }
    get textContent(): string {
      return this.text + this.children.map((child) => child.textContent).join("")
    }
    set textContent(value: string) {
      this.text = value
    }
    append(...nodes: Node[]) {
      for (const node of nodes) {
        node.remove()
        node.parentNode = this
        this.children.push(node)
      }
    }
    before(node: Node) {
      node.remove()
      node.parentNode = this.parentNode
      this.parentNode!.children.splice(this.parentNode!.children.indexOf(this), 0, node)
    }
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((child) => child !== this)
      this.parentNode = null
    }
  }

  const SVG = '<svg viewBox="0 0 120.5 40"><style>#m .a path{fill:#fff!important;stroke:#111!important;}</style><g class="node"></g></svg>'
  type Gantt = { interval?: string; fromConfig?: string; excludes?: string[]; days: number }
  type Drawn = { shown: string[]; details: Node[]; images: Node[]; frames: Node[]; config: Record<string, unknown> }

  // render 가 없으면 mermaid 를 받지 못한 경우다
  async function draw(sources: string[], render?: (source: string) => string, dataset: Record<string, string> = {}, gantt?: Gantt, imageHeight = 40): Promise<Drawn> {
    const content = new Node(
      "article",
      "",
      sources.map((source) => new Node("pre", "", [new Node("code", source)])),
    )
    const body = new Node("body", "", [content])
    const tag = new Node("template")
    tag.dataset = dataset
    const images: Node[] = []
    const frames: Node[] = []
    const drawn: Drawn = { shown: [], details: [], images, frames, config: {} }
    const mermaid = {
      initialize: (config: Record<string, unknown>) => (drawn.config = config),
      parse: async () => {},
      mermaidAPI: {
        getConfig: () => ({ maxTextSize: 100, gantt: { tickInterval: gantt?.fromConfig } }),
        getDiagramFromText: async () => ({
          type: gantt ? "gantt" : "flowchart-v2",
          db: {
            getTickInterval: () => gantt?.interval,
            getExcludes: () => gantt?.excludes ?? [],
            isInvalidDate: (day: { isoWeekday(): number; format(): string }, _format: string, excludes: string[]) =>
              (excludes.includes("weekends") && day.isoWeekday() > 5) || excludes.includes(day.format()),
            getTasks: () => [{ startTime: new Date(0), endTime: new Date(gantt!.days * 86400000) }],
          },
        }),
      },
      render: async (_id: string, source: string) => ({ svg: render!(source) }),
    }
    const append = body.append.bind(body)
    body.append = (...nodes: Node[]) => {
      append(...nodes)
      for (const node of nodes) {
        frames.push(node)
        node.contentWindow = render ? { mermaid } : {}
        ;(node.onload as () => void)()
      }
    }
    await runInNewContext(MERMAID, {
      document: {
        body,
        getElementById: () => tag,
        querySelectorAll: () => content.children.map((pre) => pre.children[0]),
        createElement: (name: string) => new Node(name),
      },
      Image: class extends Node {
        constructor() {
          super("img")
          images.push(this)
        }
        async decode() {}
      },
      // 상자의 높이는 2000px 에서 막힌다
      ResizeObserver: class {
        callback: () => void
        constructor(callback: () => void) {
          this.callback = callback
        }
        observe(box: Node) {
          box.scrollHeight = imageHeight
          box.clientHeight = Math.min(imageHeight, 2000)
          this.callback()
        }
      },
      DOMParser: class {
        parseFromString = (svg: string) => ({ querySelector: () => ({ svg, getAttribute: () => /viewBox="([^"]*)"/.exec(svg)?.[1] }) })
      },
      XMLSerializer: class {
        serializeToString = (root: { svg: string }) => root.svg
      },
    })
    assert.equal(body.children.length, 1, "그린 뒤 iframe 을 지운다")
    drawn.details = content.children.filter((node) => node.tag === "details")
    drawn.shown = content.children
      .map((node) => (node.className === "mermaid-box" ? node.children[0].tag : node.className === "mermaid-more" ? (node.hidden ? "" : node.textContent) : `${node.tag}:${node.textContent}`))
      .filter(Boolean)
    return drawn
  }
  const svgOf = (image: Node) => decodeURIComponent((image.src as string).replace("data:image/svg+xml;charset=utf-8,", ""))

  test("두레이 틀과 같은 mermaid 파일과 integrity 를 쓴다", () => {
    const tag = /<script src="[^"]*\/mermaid@[^>]*>/
    const dooray = readFileSync(join(SCRIPTS_DIR, "dooray-preview", "template.html"), "utf8")
    assert.equal(tag.exec(TEMPLATE)![0], tag.exec(dooray)![0])
  })

  test("mermaid 는 template 안에 두어 저절로 받지 않고, 그림이 없는 본문에서는 iframe 을 만들지 않는다", async () => {
    assert.match(TEMPLATE, /<template id="mermaid-script"><script src="[^"]*mermaid[^"]*"[^>]*><\/script><\/template>/)
    assert.equal((await draw([], () => SVG)).frames.length, 0)
  })

  test("그림마다 img 로 바꾸고 GitHub 처럼 머리에 적은 모양만 따른다", async () => {
    const drawn = await draw(["a", "b"], () => SVG)
    assert.deepEqual(drawn.shown, ["img", "img"])
    assert.equal(drawn.images[0].width, 121)
    assert.equal(drawn.config.look, "classic")
    assert.equal(drawn.config.securityLevel, "strict")
  })

  test("원문을 남기라는 표시가 있으면 그림 아래에 펼쳐 두고, 기본 모양을 따른다", async () => {
    const drawn = await draw(["%% 주석\na"], () => SVG, { look: "handDrawn", source: "keep" })
    assert.deepEqual(drawn.shown, ["img", "details:그림의 원문 코드%% 주석\na"])
    assert.equal(drawn.details[0].open, true)
    assert.equal(drawn.details[0].className, "mermaid-source")
    assert.match(TEMPLATE, /#content \.mermaid-source :is\(pre, code\) \{ white-space: pre-wrap; overflow-wrap: anywhere; \}/)
    assert.equal(drawn.config.look, "handDrawn")
  })

  test("문법이 틀린 그림은 코드를 그대로 두고 까닭을 한 줄로 보이며, 다른 그림은 그린다", async () => {
    const drawn = await draw(["틀림", "맞음"], (source) => {
      if (source === "틀림") throw new Error("Parse error on line 2:\n...자세한 글")
      return SVG
    })
    assert.deepEqual(drawn.shown, ["p:그림을 그리지 못해 코드를 그대로 둔다: Parse error on line 2:", "pre:틀림", "img"])
  })

  test("한도를 넘은 그림은 mermaid 가 다른 글로 바꿔 그리므로 코드로 둔다", async () => {
    assert.deepEqual((await draw(["a".repeat(101), "b"], () => SVG)).shown, ["p:그림을 그리지 못해 코드를 그대로 둔다: 그림의 코드가 너무 길다", `pre:${"a".repeat(101)}`, "img"])
  })

  test("mermaid 를 받지 못하면 모든 코드를 그대로 두고 까닭을 보인다", async () => {
    const note = "p:그림을 그리지 못해 코드를 그대로 둔다: mermaid 파일을 받지 못했다"
    assert.deepEqual((await draw(["a", "b"])).shown, [note, "pre:a", note, "pre:b"])
  })

  test("눈금이 너무 많거나 모든 요일을 뺀 gantt 는 그리는 동안 탭이 멈추므로 코드로 둔다", async () => {
    const note = "p:그림을 그리지 못해 코드를 그대로 둔다: gantt 의 눈금이 너무 촘촘하다"
    const shown = async (gantt: Gantt) => (await draw(["a"], () => SVG, {}, gantt)).shown
    assert.deepEqual(await shown({ interval: "1second", days: 30 }), [note, "pre:a"])
    assert.deepEqual(await shown({ fromConfig: "1minute", days: 365 }), [note, "pre:a"])
    assert.deepEqual(await shown({ interval: "1day", days: 365 }), ["img"])
    assert.deepEqual(await shown({ days: 3650 }), ["img"])
    const weekdays = ["monday", "tuesday", "wednesday", "thursday", "friday"]
    assert.deepEqual(await shown({ excludes: [...weekdays, "weekends"], days: 3 }), ["p:그림을 그리지 못해 코드를 그대로 둔다: gantt 가 모든 요일을 뺀다", "pre:a"])
    assert.deepEqual(await shown({ excludes: weekdays, days: 3 }), ["img"])
  })

  test("아주 긴 그림이 뒤의 본문을 밀어내지 않게 높이를 막은 상자에 넣는다", () => {
    assert.match(TEMPLATE, /\.mermaid-box \{ max-height: \d{1,4}px; overflow: auto;/)
  })

  test("상자보다 긴 그림에만 더 있다는 줄을 바로 위에 보인다", async () => {
    assert.deepEqual((await draw(["a"], () => SVG, {}, undefined, 2001)).shown, ["그림이 더 있다. 상자 안에서 스크롤한다", "img"])
    assert.deepEqual((await draw(["a"], () => SVG, {}, undefined, 2000)).shown, ["img"])
  })

  test("classDef 의 테두리 색이 손그림 노드의 빗금은 덮지 않고 다른 도형에는 남는다", async () => {
    assert.equal(
      svgOf((await draw(["a"], () => SVG)).images[0]),
      SVG.replace("#m .a path{fill:#fff!important;stroke:#111!important;}", "#m .a:not(.rough-node, .rough-node *) path{stroke:#111!important}#m .a path{fill:#fff!important;}"),
    )
  })
})
