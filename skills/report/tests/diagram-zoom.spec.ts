// 보고서 틀의 확대 스크립트가 어떤 그림을 한 번씩 연결하는지 본다.
// 템플릿의 스크립트를 가짜 문서에서 그대로 실행한다. 브라우저의 클릭, 키보드, 뷰포트는 이 검사가 대신하지 않는다.

import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { useIo } from "../../../modules/kit/io.ts"
import { tempDir } from "../../../modules/testkit/temp.ts"
import { parseHtml } from "../scripts/check-report.ts"
import { main } from "../scripts/render-mermaid.ts"

const template = readFileSync(join(import.meta.dirname, "../assets/template.html"), "utf8")

function zoomScript(): string {
  const start = template.lastIndexOf("<script>")
  const end = template.lastIndexOf("</script>")
  const script = template.slice(start + "<script>".length, end)
  const zoomAt = script.indexOf("diagram-zoom")
  const startFn = script.lastIndexOf("(function(){", zoomAt)
  assert.ok(startFn >= 0)
  return script.slice(startFn)
}

type Node = ElementNode | { nodeType: "text"; text: string }
type ElementNode = {
  nodeType: "element"
  tag: string
  parent: ElementNode | null
  childNodes: Node[]
  listeners: Record<string, ((event: { preventDefault(): void }) => void)[]>
  attrs: Map<string, string>
  style: { transform: string; removeProperty(name: string): void }
  opened: boolean
  type: string
  className: string
  readonly open: boolean
  readonly parentElement: ElementNode | null
  readonly tagName: string
  readonly children: ElementNode[]
  innerHTML: string
  textContent: string
  setAttribute(name: string, value: string): void
  getAttribute(name: string): string | null
  append(...nodes: ElementNode[]): void
  before(node: ElementNode): void
  insertBefore(node: ElementNode, ref: ElementNode | null): void
  addEventListener(type: string, fn: (event: { preventDefault(): void }) => void): void
  querySelector(sel: string): ElementNode | null
  querySelectorAll(sel: string): ElementNode[]
  closest(sel: string): ElementNode | null
  showModal(): void
  close(): void
  focus(): void
  click(): void
}

function create(tag: string, active: { current: ElementNode | null }): ElementNode {
  const el: ElementNode = {
    nodeType: "element",
    tag,
    parent: null,
    childNodes: [],
    listeners: {},
    attrs: new Map(),
    style: {
      transform: "",
      removeProperty(name: string) {
        if (name === "transform") this.transform = ""
      },
    },
    opened: false,
    type: "",
    get className() {
      return el.attrs.get("class") ?? ""
    },
    set className(value: string) {
      el.attrs.set("class", value)
    },
    get open() {
      return el.opened
    },
    get parentElement() {
      return el.parent
    },
    get tagName() {
      return el.tag.toUpperCase()
    },
    get children() {
      return el.childNodes.filter((node): node is ElementNode => node.nodeType === "element")
    },
    get textContent() {
      return el.childNodes.map((node) => (node.nodeType === "text" ? node.text : node.textContent)).join("")
    },
    set textContent(value: string) {
      el.childNodes = [{ nodeType: "text", text: value }]
    },
    setAttribute(name, value) {
      el.attrs.set(name, value)
    },
    getAttribute(name) {
      return el.attrs.get(name) ?? null
    },
    append(...nodes) {
      for (const node of nodes) {
        detach(node)
        node.parent = el
        el.childNodes.push(node)
      }
    },
    before(node) {
      if (!el.parent) throw new Error("부모 없이 before 를 불렀다")
      detach(node)
      const index = el.parent.childNodes.indexOf(el)
      el.parent.childNodes.splice(index, 0, node)
      node.parent = el.parent
    },
    insertBefore(node, ref) {
      detach(node)
      const index = ref ? el.childNodes.indexOf(ref) : el.childNodes.length
      el.childNodes.splice(index, 0, node)
      node.parent = el
    },
    addEventListener(type, fn) {
      ;(el.listeners[type] ??= []).push(fn)
    },
    querySelector(sel) {
      return queryAll(el, sel)[0] ?? null
    },
    querySelectorAll(sel) {
      return queryAll(el, sel)
    },
    closest(sel) {
      return closestOf(el, sel)
    },
    showModal() {
      el.opened = true
    },
    close() {
      el.opened = false
    },
    focus() {
      active.current = el
    },
    click() {
      for (const fn of el.listeners.click ?? []) fn({ preventDefault() {} })
    },
  }
  Object.defineProperty(el, "innerHTML", {
    set(value: string) {
      setInnerHtml(el, value, active)
    },
  })
  return el
}

function detach(node: ElementNode) {
  if (!node.parent) return
  node.parent.childNodes = node.parent.childNodes.filter((child) => child !== node)
  node.parent = null
}

function descendants(root: ElementNode): ElementNode[] {
  const found: ElementNode[] = []
  for (const child of root.children) {
    found.push(child, ...descendants(child))
  }
  return found
}

function hasClass(node: ElementNode, name: string) {
  return node.className.split(/\s+/).includes(name)
}

// 스크립트가 쓴 선택자를 그대로 해석한다. `.diagram > svg` 만 돌려주면 기본 블록 검사가 통과해 버린다.
function matchCompound(node: ElementNode, compound: string): boolean {
  const token = /([a-zA-Z][\w-]*)|\.([A-Za-z_-][\w-]*)|\[([A-Za-z_:][\w:.-]*)(?:(\^)?="([^"]*)")?\]/y
  let cursor = 0
  let ok = true
  for (;;) {
    token.lastIndex = cursor
    const match = token.exec(compound)
    if (!match) break
    if (match.index !== cursor) break
    cursor = token.lastIndex
    if (match[1]) ok &&= node.tag === match[1].toLowerCase()
    else if (match[2]) ok &&= hasClass(node, match[2])
    else if (match[3]) {
      const actual = node.getAttribute(match[3])
      ok &&= actual !== null && (match[4] !== "^" || actual.startsWith(match[5] ?? ""))
    }
  }
  if (cursor !== compound.length) throw new Error(`테스트 문서가 선택자를 모른다: ${compound}`)
  return ok
}

function closestOf(node: ElementNode, sel: string): ElementNode | null {
  const compounds = sel
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "")
  if (compounds.length === 0) throw new Error(`테스트 문서가 선택자를 모른다: ${sel}`)
  let current: ElementNode | null = node
  while (current) {
    if (compounds.some((compound) => matchCompound(current as ElementNode, compound))) return current
    current = current.parent
  }
  return null
}

function queryAll(root: ElementNode, sel: string): ElementNode[] {
  const parts = sel.trim().split(/\s*>\s*/)
  if (parts.some((part) => part === "")) throw new Error(`테스트 문서가 선택자를 모른다: ${sel}`)
  let nodes = descendants(root).filter((node) => matchCompound(node, parts[0]))
  for (const part of parts.slice(1)) {
    const next: ElementNode[] = []
    for (const node of nodes) {
      for (const child of node.children) {
        if (matchCompound(child, part)) next.push(child)
      }
    }
    nodes = next
  }
  return nodes
}

function setInnerHtml(el: ElementNode, html: string, active: { current: ElementNode | null }) {
  el.childNodes = []
  const stack = [el]
  parseHtml(html, {
    start(tag, attrs) {
      const child = create(tag, active)
      for (const [name, value] of attrs) child.setAttribute(name, value ?? "")
      stack.at(-1)!.append(child)
      stack.push(child)
    },
    startend(tag, attrs) {
      const child = create(tag, active)
      for (const [name, value] of attrs) child.setAttribute(name, value ?? "")
      stack.at(-1)!.append(child)
    },
    end() {
      stack.pop()
    },
    data(text) {
      stack.at(-1)!.childNodes.push({ nodeType: "text", text })
    },
  })
}

function mount() {
  const active: { current: ElementNode | null } = { current: null }
  const body = create("body", active)
  const document = {
    body,
    createElement: (tag: string) => create(tag, active),
    querySelectorAll: (sel: string) => queryAll(body, sel),
    get activeElement() {
      return active.current
    },
  }
  return { document, window: { addEventListener() {} } }
}

function element(document: ReturnType<typeof mount>["document"], tag: string, attrs: Record<string, string> = {}, text = "") {
  const node = document.createElement(tag)
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value)
  if (text) node.textContent = text
  return node
}

function figure(document: ReturnType<typeof mount>["document"], svgAttrs: Record<string, string>, caption: string) {
  const fig = element(document, "figure", { class: "diagram" })
  const svg = element(document, "svg", svgAttrs)
  const cap = element(document, "figcaption", {}, caption)
  fig.append(svg, cap)
  document.body.append(fig)
  return { fig, svg, cap }
}

function runZoom(dom: ReturnType<typeof mount>) {
  const script = zoomScript()
  const runner = new Function("document", "window", script)
  runner(dom.document, dom.window)
}

function previews(document: ReturnType<typeof mount>["document"]) {
  return descendants(document.body).filter((node) => node.tag === "button" && hasClass(node, "diagram-preview"))
}

function connectedId(button: ElementNode) {
  return button.children.find((child) => child.tag === "svg")?.getAttribute("id")
}

function stageId(dialog: ElementNode) {
  const stage = dialog.querySelector(".diagram-stage")
  return stage?.children.find((child) => child.tag === "svg")?.getAttribute("id")
}

const MIXED_MAIN = `<h1>확대 동작 확인</h1><h2>기본 입력</h2><pre><code class="language-mermaid">---
config:
  look: handDrawn
---
flowchart LR
  A[입력]:::source --&gt; B[완료]:::result
  classDef source fill:#e1f3e8,stroke:#1d7a46
  classDef result fill:#dbeafe,stroke:#1d4ed8
</code></pre><h2>설명이 있는 그림</h2><figure class="diagram"><pre><code class="language-mermaid">---
config:
  look: handDrawn
---
flowchart LR
  A[입력]:::source --&gt; B[완료]:::result
  classDef source fill:#e1f3e8,stroke:#1d7a46
  classDef result fill:#dbeafe,stroke:#1d4ed8
</code></pre><figcaption>두 번째 그림</figcaption></figure><svg viewBox="0 0 20 20" width="20"><circle cx="10" cy="10" r="8"/></svg>`

function fakeCli(command: string, args: string[]) {
  assert.equal(command, "npx")
  const arg = (name: string) => args[args.indexOf(name) + 1]
  const svgId = arg("--svgId")
  assert.match(svgId, /^report-mermaid-/)
  writeFileSync(arg("--output"), `<svg id="${svgId}" viewBox="0 0 80 30"><svg id="marker" viewBox="0 0 4 4"></svg></svg>`)
  return { status: 0, stdout: "", stderr: "" }
}

test("기본 입력은 figure 없이 렌더된 SVG 이고 그 그림만 확대되며 다른 그림의 설명을 가져가지 않는다", (t) => {
  const dir = tempDir("diagram-zoom-", t)
  const file = join(dir, "report.html")
  const chrome = join(dir, "chrome")
  writeFileSync(chrome, "", { mode: 0o755 })
  const start = template.indexOf("<main>")
  const end = template.indexOf("</main>")
  assert.ok(start >= 0 && end > start)
  writeFileSync(file, `${template.slice(0, start)}<main>${MIXED_MAIN}${template.slice(end)}`)

  const out = { 1: "", 2: "" }
  const saved = process.env.REPORT_CHROME_PATH
  process.env.REPORT_CHROME_PATH = chrome
  const previous = useIo({ write: (fd, text) => void (out[fd] += text), spawnSync: fakeCli as never })
  let code = 1
  try {
    code = main([file])
  } finally {
    useIo(previous)
    if (saved === undefined) delete process.env.REPORT_CHROME_PATH
    else process.env.REPORT_CHROME_PATH = saved
  }
  assert.equal(code, 0, out[2])

  const html = readFileSync(file, "utf8")
  assert.doesNotMatch(html, /language-mermaid/)
  assert.match(zoomScript(), /svg\[id\^="report-mermaid-"\]/)
  assert.match(zoomScript(), /\.diagram > svg\[viewBox\]/)
  const mainHtml = html.slice(html.indexOf("<main>"), html.indexOf("</main>") + "</main>".length)
  const dom = mount()
  dom.document.body.innerHTML = mainHtml

  const rootId = /^report-mermaid-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  const roots = descendants(dom.document.body).filter((node) => node.tag === "svg" && rootId.test(node.getAttribute("id") || ""))
  assert.deepEqual(
    roots.map((node) => node.parentElement?.tag),
    ["main", "figure"],
  )
  const nested = descendants(dom.document.body).filter((node) => (node.getAttribute("id") || "").endsWith("-marker"))
  assert.equal(nested.length, 2)
  for (const node of nested) assert.equal(node.parentElement?.tag, "svg")

  runZoom(dom)
  const buttons = previews(dom.document)
  assert.deepEqual(
    buttons.map((button) => button.getAttribute("aria-label")),
    ["흐름도 확대 보기", "흐름도 확대 보기 (두 번째 그림)"],
  )
  assert.equal(buttons[0].querySelector(".diagram-hint")?.textContent, "눌러 확대")
  assert.equal(buttons[0].parentElement?.tag, "main")
  assert.equal(buttons[1].parentElement?.tag, "figure")
  const caption = descendants(dom.document.body).find((node) => node.tag === "figcaption")
  assert.equal(caption?.textContent, "두 번째 그림")
  assert.equal(caption?.parentElement?.tag, "figure")
  assert.equal(caption?.parentElement, buttons[1].parentElement)
  const unrelated = descendants(dom.document.body).find((node) => node.tag === "svg" && node.getAttribute("width") === "20")
  assert.equal(unrelated?.parentElement?.tag, "main")
  for (const node of nested) assert.equal(node.parentElement?.tag, "svg")

  const bareId = connectedId(buttons[0])
  buttons[0].click()
  const dialog = descendants(dom.document.body).find((node) => hasClass(node, "diagram-zoom"))
  assert.ok(dialog)
  assert.equal(dialog.open, true)
  assert.equal(stageId(dialog), bareId)
  dialog.querySelectorAll("button")[2]?.click()
  assert.equal(dialog.open, false)
  assert.equal(dom.document.activeElement, buttons[0])
  assert.equal(connectedId(buttons[0]), bareId)

  runZoom(dom)
  assert.equal(previews(dom.document).length, 2)
  assert.equal(descendants(dom.document.body).filter((node) => hasClass(node, "diagram-zoom")).length, 1)
  assert.match(template, /\.diagram-hint\{[^}]*font-size:13px/)
})

test("기존 그림은 설명을 유지한 채 연결되고 관련 없는 SVG 와 그림 안의 SVG 는 빠진다", () => {
  const dom = mount()
  const hand = figure(dom.document, { id: "hand-svg", viewBox: "0 0 10 10" }, "이미 SVG 로 둔 그림이다.")
  const mixed = figure(dom.document, { id: "report-mermaid-mixed" }, "그림과 장식이 함께 있다.")
  const icon = element(dom.document, "svg", { id: "icon-unrelated" })
  mixed.fig.append(icon)
  const nested = element(dom.document, "svg", { id: "report-mermaid-mixed-marker", viewBox: "0 0 4 4" })
  mixed.svg.append(nested)
  const loose = element(dom.document, "svg", { id: "loose-icon", viewBox: "0 0 16 16" })
  const paragraph = element(dom.document, "p")
  paragraph.append(loose)
  dom.document.body.append(paragraph)

  runZoom(dom)
  assert.deepEqual(previews(dom.document).map(connectedId).sort(), ["hand-svg", "report-mermaid-mixed"])
  assert.equal(icon.parentElement, mixed.fig)
  assert.equal(nested.parentElement, mixed.svg)
  assert.equal(loose.parentElement, paragraph)
  assert.equal(hand.cap.textContent, "이미 SVG 로 둔 그림이다.")
  assert.equal(hand.cap.parentElement, hand.fig)
})

test("figure 밖에 둔 기본 그림은 뒤 그림의 설명을 붙이지 않고 연 그림만 확대된다", () => {
  const dom = mount()
  const bare = element(dom.document, "svg", { id: "report-mermaid-first" })
  dom.document.body.append(bare)
  figure(dom.document, { id: "report-mermaid-second", viewBox: "0 0 20 10" }, "둘째 흐름이다.")
  runZoom(dom)
  const buttons = previews(dom.document)
  assert.equal(buttons.length, 2)
  for (const button of buttons) assert.equal(button.type, "button")
  assert.equal(buttons[0].getAttribute("aria-label"), "흐름도 확대 보기")
  assert.equal(buttons[1].getAttribute("aria-label"), "흐름도 확대 보기 (둘째 흐름이다.)")

  buttons[0].click()
  const dialog = descendants(dom.document.body).find((node) => hasClass(node, "diagram-zoom"))
  assert.ok(dialog)
  assert.equal(dialog.open, true)
  assert.equal(stageId(dialog), "report-mermaid-first")
  const tools = dialog.querySelectorAll("button")
  tools[2]?.click()
  assert.equal(dialog.open, false)
  assert.equal(dom.document.activeElement, buttons[0])
  assert.equal(connectedId(buttons[0]), "report-mermaid-first")

  buttons[1].click()
  assert.equal(stageId(dialog), "report-mermaid-second")
  tools[2]?.click()
  assert.equal(dom.document.activeElement, buttons[1])
})

test("확대 스크립트를 다시 실행해도 같은 그림에 버튼이 겹치지 않는다", () => {
  const dom = mount()
  dom.document.body.append(element(dom.document, "svg", { id: "report-mermaid-again" }))
  figure(dom.document, { id: "hand-again", viewBox: "0 0 8 8" }, "기존 그림도 한 번이다.")
  runZoom(dom)
  runZoom(dom)
  assert.equal(previews(dom.document).length, 2)
  assert.equal(descendants(dom.document.body).filter((node) => hasClass(node, "diagram-zoom")).length, 1)
})

test("확대 창이 열린 채 스크립트를 다시 실행해도 버튼과 창이 늘지 않고 열린 그림이 남는다", () => {
  const dom = mount()
  dom.document.body.append(element(dom.document, "svg", { id: "report-mermaid-open" }))
  figure(dom.document, { id: "report-mermaid-other", viewBox: "0 0 8 8" }, "다른 그림이다.")
  runZoom(dom)
  const buttons = previews(dom.document)
  assert.equal(buttons.length, 2)
  buttons[0].click()
  const dialogs = () => descendants(dom.document.body).filter((node) => hasClass(node, "diagram-zoom"))
  assert.equal(dialogs().length, 1)
  assert.equal(stageId(dialogs()[0]), "report-mermaid-open")
  runZoom(dom)
  assert.equal(previews(dom.document).length, 2)
  assert.equal(dialogs().length, 1)
  assert.equal(dialogs()[0].open, true)
  assert.equal(stageId(dialogs()[0]), "report-mermaid-open")
})
