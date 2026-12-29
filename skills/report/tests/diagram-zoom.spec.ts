// 보고서 틀의 확대 스크립트가 어떤 그림을 한 번씩 연결하는지 본다.
// 템플릿의 스크립트를 가짜 문서에서 그대로 실행한다. 브라우저의 클릭, 키보드, 뷰포트는 이 검사가 대신하지 않는다.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { parseHtml } from "../scripts/check-report.ts"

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
  readonly children: ElementNode[]
  textContent: string
  setAttribute(name: string, value: string): void
  getAttribute(name: string): string | null
  append(...nodes: ElementNode[]): void
  before(node: ElementNode): void
  insertBefore(node: ElementNode, ref: ElementNode | null): void
  addEventListener(type: string, fn: (event: { preventDefault(): void }) => void): void
  querySelector(sel: string): ElementNode | null
  querySelectorAll(sel: string): ElementNode[]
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

function queryAll(root: ElementNode, sel: string): ElementNode[] {
  if (sel === ".diagram > svg[viewBox]" || sel === ".diagram > svg") {
    const viewBoxOnly = sel.endsWith("[viewBox]")
    const found: ElementNode[] = []
    for (const node of descendants(root)) {
      if (!hasClass(node, "diagram")) continue
      for (const child of node.children) {
        if (child.tag !== "svg") continue
        if (viewBoxOnly && !child.getAttribute("viewBox")) continue
        found.push(child)
      }
    }
    return found
  }
  if (sel === "button" || sel === "figcaption") {
    return descendants(root).filter((node) => node.tag === sel)
  }
  if (sel.startsWith(".")) {
    const name = sel.slice(1)
    return descendants(root).filter((node) => hasClass(node, name))
  }
  throw new Error(`테스트 문서가 선택자를 모른다: ${sel}`)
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
  const original = document.createElement
  document.createElement = (tag: string) => {
    const el = original(tag)
    const inner = Object.getOwnPropertyDescriptor(el, "innerHTML")
    if (!inner) {
      Object.defineProperty(el, "innerHTML", {
        set(value: string) {
          setInnerHtml(el, value, active)
        },
      })
    }
    return el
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

test("viewBox 가 없는 기본 Mermaid 그림도 한 번만 확대 대상이 되고 눌러 확대가 보인다", () => {
  const dom = mount()
  const plain = figure(dom.document, { id: "report-mermaid-plain" }, "서비스가 요청을 받아 처리한다.")
  runZoom(dom)
  const buttons = previews(dom.document)
  assert.deepEqual(buttons.map(connectedId), ["report-mermaid-plain"])
  assert.equal(buttons[0].querySelector(".diagram-hint")?.textContent, "눌러 확대")
  assert.equal(plain.cap.parentElement, plain.fig)
  assert.equal(plain.cap.textContent, "서비스가 요청을 받아 처리한다.")
  assert.match(template, /\.diagram-hint\{[^}]*font-size:13px/)
})

test("기존 그림은 설명을 유지한 채 연결되고 관련 없는 SVG 와 그림 안의 SVG 는 빠진다", () => {
  const dom = mount()
  const hand = figure(dom.document, { id: "hand-svg", viewBox: "0 0 10 10" }, "이미 SVG 로 둔 그림이다.")
  const mixed = figure(dom.document, { id: "report-mermaid-mixed" }, "그림과 장식이 함께 있다.")
  const icon = element(dom.document, "svg", { id: "icon-unrelated" })
  mixed.fig.append(icon)
  const nested = element(dom.document, "svg", { id: "marker", viewBox: "0 0 4 4" })
  hand.svg.append(nested)
  const loose = element(dom.document, "svg", { id: "loose-icon", viewBox: "0 0 16 16" })
  const paragraph = element(dom.document, "p")
  paragraph.append(loose)
  dom.document.body.append(paragraph)

  runZoom(dom)
  assert.deepEqual(previews(dom.document).map(connectedId).sort(), ["hand-svg", "report-mermaid-mixed"])
  assert.equal(icon.parentElement, mixed.fig)
  assert.equal(nested.parentElement, hand.svg)
  assert.equal(loose.parentElement, paragraph)
  assert.equal(hand.cap.textContent, "이미 SVG 로 둔 그림이다.")
})

test("여러 그림에서 연 그림만 확대되고 닫으면 그 버튼으로 포커스가 돌아온다", () => {
  const dom = mount()
  figure(dom.document, { id: "report-mermaid-first" }, "첫째 흐름이다.")
  figure(dom.document, { id: "report-mermaid-second", viewBox: "0 0 20 10" }, "둘째 흐름이다.")
  runZoom(dom)
  const buttons = previews(dom.document)
  assert.equal(buttons.length, 2)
  for (const button of buttons) assert.equal(button.type, "button")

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
  figure(dom.document, { id: "report-mermaid-again" }, "한 번만 연결한다.")
  figure(dom.document, { id: "hand-again", viewBox: "0 0 8 8" }, "기존 그림도 한 번이다.")
  runZoom(dom)
  runZoom(dom)
  assert.equal(previews(dom.document).length, 2)
  assert.equal(descendants(dom.document.body).filter((node) => hasClass(node, "diagram-zoom")).length, 1)
})
