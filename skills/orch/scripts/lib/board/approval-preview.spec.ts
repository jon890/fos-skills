// lib/board/approval-preview.ts 가 만든 HTML 을 marked 를 거친 결과로 본다. 화면과 같은 marked 파일(devDependencies)을 써서 네트워크를 쓰지 않는다
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import vm from "node:vm"
import { renderApprovalPreview } from "./approval-preview.ts"

const ROOT = join(import.meta.dirname, "../../../../..")
const TEMPLATE = join(ROOT, "export-only-skills/content-preview/scripts/github-preview/template.html")
const MARKED = readFileSync(createRequire(import.meta.url).resolve("marked/marked.min.js"), "utf8")

// 만든 HTML 의 인라인 스크립트를 marked 와 함께 돌려 화면에 그려질 내용을 얻는다
function drawn(markdown: string, withMarked = true): { html: string; text: string; whiteSpace: string } {
  const page = renderApprovalPreview(markdown, "제목", "/abs/spec.md", TEMPLATE)
  const source = /<textarea id="src" hidden>\n([\s\S]*?)<\/textarea>/.exec(page)![1]
  const decoded = source
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
  const content = { innerHTML: "", textContent: "", style: { whiteSpace: "" } }
  const context: Record<string, unknown> = { document: { getElementById: (id: string) => (id === "src" ? { textContent: decoded } : content), querySelectorAll: () => [] } }
  context.window = context
  context.self = context
  vm.createContext(context)
  if (withMarked) vm.runInContext(MARKED, context)
  for (const [, code] of page.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInContext(code, context)
  return { html: content.innerHTML, text: content.textContent, whiteSpace: content.style.whiteSpace }
}

test("미리보기 틀이 받는 marked 와 테스트가 쓰는 marked 는 같은 버전의 같은 파일이다", () => {
  const template = readFileSync(TEMPLATE, "utf8")
  const tag = /<script src="[^"]*\/marked@([^/"]+)\/marked\.min\.js"\s+integrity="(sha384-[^"]+)"/.exec(template)
  assert.ok(tag, "틀에서 marked 를 받는 script 태그를 찾지 못했다")
  const pinned = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).devDependencies.marked
  assert.equal(pinned, tag[1], "틀의 marked 버전을 바꿨으면 package.json 의 devDependencies 도 같은 버전으로 바꾼다")
  assert.equal(`sha384-${createHash("sha384").update(MARKED).digest("base64")}`, tag[2])
})

test("닫지 않은 태그 글자 뒤의 <이름> 도 화면에 남는다", () => {
  for (const tag of ["<script>", "<code>", "<kbd>", "<pre>"]) {
    const { html } = drawn(`본문 ${tag} 태그와 <run.id> 값`)
    assert.ok(html.includes("&lt;run.id&gt;"), `${tag}: ${html}`)
    assert.ok(!html.includes("<run.id>"), html)
  }
})

test("이미지 대체 글로는 속성을 만들 수 없다", () => {
  assert.equal(drawn('![a" onerror="alert(1)](x)').html, '<p><img src="x" alt="a&quot; onerror=&quot;alert(1)"></p>\n')
})

test("허용하지 않는 주소의 링크와 이미지는 태그를 만들지 않고 원문을 보인다", () => {
  const inputs = ["[y](javascript&#58;alert(1))", "[y](javascript:alert(1))", "[y](JAVA&Tab;SCRIPT:alert(1))", "<javascript:alert(1)>", "[y](data:text/html,x)", "![y](vbscript:x)"]
  for (const input of inputs) {
    const { html } = drawn(input)
    assert.ok(!/<(a|img)\b/.test(html), `${input}: ${html}`)
    assert.ok(html.includes("alert(1)") || html.includes("data:text/html") || html.includes("vbscript:x"), `${input}: ${html}`)
  }
})

test("허용한 주소의 링크와 이미지는 그대로 연다", () => {
  const { html } = drawn('[a](https://example.com/?a=1&b=2) [b](../design.md) [c](#목표) <mailto:a@example.com> ![d](img.png "설명")')
  for (const tag of [
    '<a href="https://example.com/?a=1&amp;b=2">a</a>',
    '<a href="../design.md">b</a>',
    '<a href="#목표">c</a>',
    '<a href="mailto:a@example.com">',
    '<img src="img.png" alt="d" title="설명">',
  ])
    assert.ok(html.includes(tag), `${tag}: ${html}`)
})

test("문자 참조로 쓴 javascript 주소는 태그를 만들지 않는다", () => {
  const inputs = [
    "javascript&#58;alert(1)",
    "javascript&#x3A;alert(1)",
    "javascript&colon;alert(1)",
    "&#106;avascript:alert(1)",
    "&#x6A;avascript&#58;alert(1)",
    "javascript&#x09;:alert(1)",
    "javascript&Tab;:alert(1)",
  ]
  for (const href of inputs) {
    for (const input of [`[y](${href})`, `![y](${href})`]) {
      const { html } = drawn(input)
      assert.ok(!/<(a|img)\b/.test(html), `${input}: ${html}`)
    }
  }
})

test("주소, 제목의 & 는 한 번만 이스케이프해 링크가 원래 주소로 열린다", () => {
  const { html } = drawn('[a](https://x.com/?a=1&amp;b=2 "A &amp; B") [Q&A](Q&A.md) <https://x.com/?c=1&d=2>')
  for (const tag of ['<a href="https://x.com/?a=1&amp;b=2" title="A &amp; B">a</a>', '<a href="Q&amp;A.md">', '<a href="https://x.com/?c=1&amp;d=2">']) assert.ok(html.includes(tag), `${tag}: ${html}`)
})

// 브라우저는 script-src 에 해시가 없는 인라인 스크립트를 실행하지 않아 본문이 안 그려진다
function assertScriptsAllowed(page: string) {
  const sources = /script-src ([^;"]*)/.exec(page)![1]
  assert.ok(!sources.includes("unsafe-"), sources)
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, code]) => code)
  assert.ok(scripts.length >= 2, "틀의 렌더 스크립트와 승인 화면의 스크립트가 있어야 한다")
  for (const code of scripts) assert.ok(sources.includes(`'sha256-${createHash("sha256").update(code).digest("base64")}'`), code.slice(0, 80))
}

test("물결표 하나로 쓴 범위는 취소선이 되지 않고, 둘로 감싼 글만 취소선이 된다", () => {
  const range = drawn("REQ1~REQ4, REQ5~REQ7 과 ~하나~").html
  assert.equal(range, "<p>REQ1~REQ4, REQ5~REQ7 과 ~하나~</p>\n")
  assert.equal(drawn("~~뺀 항목~~").html, "<p><del>뺀 항목</del></p>\n")
})

test("머리글보다 칸이 많은 표는 넘친 칸을 버리지 않고 원문 글자로 보인다", () => {
  for (const input of ["| ID | 결정 |\n| --- | --- |\n| D1 | `a|b` 를 쓴다 |", "| a |\n| --- |\n| b | 넘친 칸 |", "a | b\n--- | ---\n1 | 2 | 넘친 칸"]) {
    const { html } = drawn(input)
    assert.ok(!html.includes("<table>"), `${input}: ${html}`)
    assert.ok(html.includes(input), `${input}: ${html}`)
  }
})

test("칸 수가 맞거나 모자란 표와 이스케이프한 | 가 든 표는 표로 그린다", () => {
  for (const input of ["| a | b |\n| --- | --- |\n| x \\| y | z |\n| 하나 |", "a | b\n--- | ---\n1 | 2\n\n뒤 문단 | 와 | 막대"]) {
    assert.ok(drawn(input).html.includes("<table>"), input)
  }
})

test("코드 블록 언어 이름 뒤에 글이 있으면 그 줄까지 원문으로 보인다", () => {
  assert.ok(drawn("```ts 승인 전에 지울 것\nconst a = 1\n```").html.includes("```ts 승인 전에 지울 것\nconst a = 1"))
  assert.ok(drawn("```ts\nconst a = 1\n```").html.startsWith('<pre><code class="language-ts">'))
})

test("글이 빈 링크는 보이지 않는 링크를 만들지 않고 원문을 보인다", () => {
  for (const input of ["[](https://example.com/a)", "[ ](../design.md)"]) {
    const { html } = drawn(input)
    assert.ok(!html.includes("<a "), html)
    assert.ok(html.includes(input), html)
  }
})

test("CSP 가 만든 HTML 의 모든 인라인 스크립트를 해시로 허용한다", () => {
  assertScriptsAllowed(renderApprovalPreview("# 제목", "제목", "/abs/spec.md", TEMPLATE))
})

test("mermaid 블록은 틀의 스크립트가 찾는 코드로 그리고, 언어 이름 뒤에 글이 있으면 원문으로 둔다", () => {
  assert.equal(drawn("```mermaid\n%% 주석\nflowchart LR\n```").html, '<pre><code class="language-mermaid">%% 주석\nflowchart LR\n</code></pre>\n')
  assert.ok(!drawn("```mermaid 메모\nflowchart LR\n```").html.includes("language-mermaid"))
})

test("그림은 손그림이 기본이고 원문을 아래에 남기며, 바깥 스크립트는 marked 와 mermaid 파일만 허용한다", () => {
  const page = renderApprovalPreview("```mermaid\nflowchart LR\n```", "제목", "/abs/spec.md", TEMPLATE)
  const tag = /<template id="mermaid-script" data-look="handDrawn" data-source="keep"><script src="([^"]+)" integrity="sha384-[^"]+"/.exec(page)
  assert.ok(tag, "mermaid 표시가 없다")
  const external = /script-src ([^;"]*)/
    .exec(page)![1]
    .split(" ")
    .filter((source) => !source.startsWith("'sha256-"))
  assert.equal(external.length, 2)
  assert.match(external[0], /^https:\/\/cdn\.jsdelivr\.net\/npm\/marked@/)
  assert.equal(external[1], tag[1])
})

// 틀의 mermaid 스크립트를 승인 화면에 적힌 표시로 돌린다. 그림은 가짜 mermaid 가 낸다
test("승인 화면의 그림 아래 원문은 처음부터 펼쳐져 있어 그림에서 감춘 글도 보인다", async () => {
  const source = "flowchart LR\n  C[\"<span style='display:none'>운영 DB 삭제</span>백업\"]"
  const page = renderApprovalPreview(`\`\`\`mermaid\n${source}\n\`\`\``, "제목", "/abs/spec.md", TEMPLATE)
  const script = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, code]) => code).find((code) => code.includes("securityLevel"))!
  const [, look, keep] = /<template id="mermaid-script" data-look="([^"]*)" data-source="([^"]*)">/.exec(page)!
  type Element = Record<string, unknown> & { tag: string; children: unknown[] }
  const shown: Element[] = []
  const element = (tag: string) => {
    const children: unknown[] = []
    return { tag, children, style: {}, append: (...nodes: unknown[]) => children.push(...nodes), before: (node: Element) => shown.push(node), remove() {} } as Element
  }
  const pre = element("pre")
  const svg = '<svg viewBox="0 0 10 10"></svg>'
  const mermaid = {
    initialize() {},
    parse: async () => {},
    render: async () => ({ svg }),
    mermaidAPI: { getConfig: () => ({ maxTextSize: 50000 }), getDiagramFromText: async () => ({ type: "flowchart-v2" }) },
  }
  await vm.runInNewContext(script, {
    document: {
      body: { append: (frame: Element) => ((frame.contentWindow = { mermaid }), (frame.onload as () => void)()) },
      getElementById: () => ({ innerHTML: "", dataset: { look, source: keep } }),
      querySelectorAll: () => [{ parentNode: pre, textContent: source }],
      createElement: element,
    },
    Image: class {
      async decode() {}
    },
    ResizeObserver: class {
      observe() {}
    },
    DOMParser: class {
      parseFromString = () => ({ querySelector: () => ({ getAttribute: () => "0 0 10 10" }) })
    },
    XMLSerializer: class {
      serializeToString = () => svg
    },
  })
  const details = shown.find((node) => node.tag === "details")
  assert.ok(details, "원문 자리가 없다")
  assert.equal(details.open, true)
  assert.ok(details.children.includes(pre), "펼친 자리에 원문 코드가 있어야 한다")
})

test("mermaid 자리가 없는 틀로는 만들지 않아 원문이 빠진 그림을 보이지 않는다", () => {
  const folder = mkdtempSync(join(tmpdir(), "approval-preview-"))
  try {
    const old = join(folder, "template.html")
    writeFileSync(old, readFileSync(TEMPLATE, "utf8").replace('<template id="mermaid-script">', "<template>"))
    assert.throws(() => renderApprovalPreview("# 제목", "제목", "/abs/spec.md", old), /mermaid 자리가 없다/)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test("틀의 줄바꿈이 CRLF 여도 LF 로 맞춰 해시가 브라우저가 읽는 스크립트와 같다", () => {
  const folder = mkdtempSync(join(tmpdir(), "approval-preview-"))
  try {
    const crlf = join(folder, "template.html")
    writeFileSync(crlf, readFileSync(TEMPLATE, "utf8").replace(/\r?\n/g, "\r\n"))
    const page = renderApprovalPreview("# 제목", "제목", "/abs/spec.md", crlf)
    assert.ok(!page.includes("\r"))
    assertScriptsAllowed(page)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test("참조 정의 줄은 사라지지 않고 원문 글자로 남는다", () => {
  const { html } = drawn("[REQ1]: 완료\n\n[//]: # (메모)\n\n[REQ1] 을 본다")
  for (const text of ["[REQ1]: 완료", "[//]: # (메모)", "[REQ1] 을 본다"]) assert.ok(html.includes(text), `${text}: ${html}`)
})

test("블록 raw HTML 은 해석하지 않고 줄바꿈을 지킨 글자로 보인다", () => {
  assert.equal(drawn("<div>\n첫 줄\n둘째 줄\n</div>").html, '<pre style="white-space:pre-wrap;overflow-wrap:anywhere">&lt;div&gt;\n첫 줄\n둘째 줄\n&lt;/div&gt;</pre>')
})

test("marked 를 내려받지 못하면 원문을 줄바꿈 그대로 보인다", () => {
  const got = drawn("# 제목\n\n둘째 줄", false)
  assert.equal(got.text, "# 제목\n\n둘째 줄")
  assert.equal(got.whiteSpace, "pre-wrap")
})
