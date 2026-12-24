// report 의 render-mermaid 명령 경계 테스트. 프로세스를 띄우지 않는다.
// main 을 직접 부르고 io.ts 의 useIo 로 출력과 자식 실행(npx 의 mermaid-cli)을 바꿔 끼운다. 가짜 렌더러는 받은 인자와 설정 파일을 확인하고 SVG 를 쓴다.

import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { tempDir } from "../../../modules/testkit/temp.ts"
import { useIo } from "../../../modules/kit/io.ts"
import { main } from "../scripts/render-mermaid.ts"

const code = (source: string) => `<pre><code class='language-mermaid'>${source}</code></pre>`
const wrap = (content: string) => `<html><body><figure class="diagram">${content}<figcaption>서비스에 요청을 보낸다.</figcaption></figure></body></html>`

type Spawned = { status: number; stdout: string; stderr: string }

// npx --yes @mermaid-js/mermaid-cli@... 를 대신한다. 실패할 원문은 1, 밖의 자원을 쓰는 원문은 그 SVG, 나머지는 id 가 겹치는 SVG 를 쓴다
function fakeNpx(command: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }): Spawned {
  assert.equal(command, "npx")
  const arg = (name: string) => args[args.indexOf(name) + 1]
  assert.match(args[1], /^@mermaid-js\/mermaid-cli@/)
  assert.equal(opts?.env?.PUPPETEER_SKIP_DOWNLOAD, "true")
  assert.equal(JSON.parse(readFileSync(arg("--puppeteerConfigFile"), "utf8")).executablePath, process.env.REPORT_CHROME_PATH)
  assert.equal(JSON.parse(readFileSync(arg("--configFile"), "utf8")).look, "handDrawn")
  const source = readFileSync(arg("--input"), "utf8")
  if (source === "invalid") return { status: 1, stdout: "", stderr: "가짜 렌더러 실패\n" }
  if (source === "external") {
    writeFileSync(arg("--output"), '<svg><image href="https://example.com/image.png"/></svg>')
    return { status: 0, stdout: "", stderr: "" }
  }
  assert.equal(source, "flowchart LR\nA --> B")
  writeFileSync(arg("--output"), `<svg id="${arg("--svgId")}"><defs><g id="dot"/></defs><use href="#dot" fill="url(#dot)"/></svg>`)
  return { status: 0, stdout: "", stderr: "" }
}

// main 을 부른다. REPORT_CHROME_PATH 는 부르는 동안만 process.env 에 둔다
function run(file: string, chrome: string) {
  const out = { 1: "", 2: "" }
  const saved = process.env.REPORT_CHROME_PATH
  process.env.REPORT_CHROME_PATH = chrome
  const previous = useIo({ write: (fd, text) => void (out[fd] += text), spawnSync: fakeNpx as never })
  try {
    return { code: main([file]), stdout: out[1], stderr: out[2] }
  } finally {
    useIo(previous)
    if (saved === undefined) delete process.env.REPORT_CHROME_PATH
    else process.env.REPORT_CHROME_PATH = saved
  }
}

test("가짜 렌더러로 성공한 블록만 바꾸고 재실행해도 유지한다", (t) => {
  const dir = tempDir("render-mermaid-", t)
  const file = join(dir, "report.html")
  const chrome = join(dir, "chrome")
  writeFileSync(chrome, "", { mode: 0o755 })
  const ignored = `<!-- ${code("invalid")} -->`
  const source = code("flowchart LR\nA --&gt; B")
  const original = wrap(ignored + source + code("invalid") + source + code("external"))
  writeFileSync(file, original)

  const done = run(file, chrome)
  assert.equal(done.code, 1, done.stderr)
  assert.match(done.stderr, /classDef/)
  assert.match(done.stderr, /가짜 렌더러 실패/)
  assert.match(done.stderr, /밖의 자원/)
  const html = readFileSync(file, "utf8")
  const ids = [...html.matchAll(/id="([^"]+-dot)"/g)].map((match) => match[1])
  assert.equal(ids.length, 2)
  assert.notEqual(ids[0], ids[1])
  for (const id of ids) assert.ok(html.includes(`href="#${id}" fill="url(#${id})"`))
  assert.ok(html.includes(ignored))
  assert.ok(html.includes(code("invalid")))
  assert.ok(html.includes(code("external")))
  assert.ok(html.includes("<figcaption>서비스에 요청을 보낸다.</figcaption>"))
  assert.equal(run(file, chrome).code, 1)
  assert.equal(readFileSync(file, "utf8"), html)
})

test("원문에 이스케이프하지 않은 태그가 있어 못 읽은 블록은 줄 번호와 이유를 알리고 1 이다", (t) => {
  const dir = tempDir("render-mermaid-", t)
  const file = join(dir, "report.html")
  const chrome = join(dir, "chrome")
  writeFileSync(chrome, "", { mode: 0o755 })
  const broken = code("flowchart LR\nA[앞<br/>뒤] --&gt; B")

  writeFileSync(file, wrap(broken))
  const alone = run(file, chrome)
  assert.equal(alone.code, 1)
  assert.match(alone.stderr, /report\.html:1: .*&lt;/)
  assert.equal(readFileSync(file, "utf8"), wrap(broken))

  writeFileSync(file, wrap(`${code("flowchart LR\nA --&gt; B")}\n${broken}`))
  const mixed = run(file, chrome)
  assert.equal(mixed.code, 1)
  assert.match(mixed.stderr, /report\.html:3: /)
  const html = readFileSync(file, "utf8")
  assert.ok(html.includes("<svg"))
  assert.ok(html.includes(broken))
})

test("UTF-8 이 아닌 보고서는 글자를 깨뜨려 다시 쓰지 않고 2 로 끝낸다", (t) => {
  const dir = tempDir("render-mermaid-", t)
  const file = join(dir, "report.html")
  const chrome = join(dir, "chrome")
  writeFileSync(chrome, "", { mode: 0o755 })
  // EUC-KR 로 저장한 「가나」 가 든 보고서
  const original = Buffer.concat([Buffer.from("<p>"), Buffer.from([0xb0, 0xa1, 0xb3, 0xaa]), Buffer.from(`</p>${wrap(code("flowchart LR\nA --&gt; B"))}`)])
  writeFileSync(file, original)
  const done = run(file, chrome)
  assert.equal(done.code, 2, done.stderr)
  assert.deepEqual(readFileSync(file), original)
})

test("Chrome 이 없으면 원문을 그대로 두고 이유를 알린다", (t) => {
  const dir = tempDir("render-mermaid-", t)
  const file = join(dir, "report.html")
  const html = wrap(code("flowchart LR"))
  writeFileSync(file, html)
  const done = run(file, join(dir, "missing-chrome"))
  assert.equal(done.code, 1)
  assert.match(done.stderr, /설치된 Chrome 을 찾지 못해/)
  assert.equal(readFileSync(file, "utf8"), html)
})

test("인자가 하나가 아니면 사용법을 알리고 2 다", () => {
  const out = { 1: "", 2: "" }
  const previous = useIo({ write: (fd, text) => void (out[fd] += text) })
  try {
    assert.equal(main([]), 2)
  } finally {
    useIo(previous)
  }
  assert.equal(out[2], "Error: 사용법: render-mermaid.ts 보고서.html\n")
})
