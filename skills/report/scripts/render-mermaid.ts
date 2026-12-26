#!/usr/bin/env node
import { randomUUID } from "node:crypto"
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { spawnSync, write } from "../../../modules/kit/io.ts"
import { isMain } from "../../../modules/kit/is-main.ts"
import { check, parseHtml } from "./check-report.ts"
import { classDefNames, dropClassPathStroke } from "./hand-drawn.ts"

const MERMAID_CLI = "@mermaid-js/mermaid-cli@12.2.0"

// blocks 는 그림으로 바꿀 블록, missed 는 language-mermaid 코드가 있지만 블록으로 읽지 못한 줄 번호다
function findBlocks(html: string) {
  const blocks: { start: number; end: number; line: number; source: string }[] = []
  const unread = new Map<number, number>()
  let pre: { start: number; line: number; source: string; code: number; state: "before" | "inside" | "after" } | undefined
  parseHtml(html, {
    start(tag, attrs, line, offset) {
      const mermaid = tag === "code" && attrs.some(([name, value]) => name === "class" && value?.split(/\s+/).includes("language-mermaid"))
      if (mermaid) unread.set(offset, line)
      if (tag === "pre") {
        pre = { start: offset, line, source: "", code: -1, state: "before" }
      } else if (pre?.state === "before" && mermaid) {
        pre.state = "inside"
        pre.code = offset
      } else {
        pre = undefined
      }
    },
    startend() {
      pre = undefined
    },
    end(tag, _line, offset) {
      if (!pre) return
      if (tag === "code" && pre.state === "inside") {
        pre.state = "after"
        return
      }
      if (tag === "pre" && pre.state === "after") {
        blocks.push({ start: pre.start, end: offset, line: pre.line, source: pre.source.trim() })
        unread.delete(pre.code)
      }
      pre = undefined
    },
    data(text) {
      if (pre?.state === "inside") pre.source += text
      else if (text.trim()) pre = undefined
    },
  })
  return { blocks, missed: [...unread.values()] }
}

function findChrome(): string | undefined {
  const override = process.env.REPORT_CHROME_PATH
  const candidates = override
    ? [override]
    : [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        ...(process.env.PATH ?? "")
          .split(delimiter)
          .filter(Boolean)
          .flatMap((dir) => ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].map((name) => join(dir, name))),
      ]
  return candidates.find((candidate) => {
    try {
      accessSync(candidate, constants.X_OK)
      return statSync(candidate).isFile()
    } catch {
      return false
    }
  })
}

function render(source: string, dir: string): string {
  const input = join(dir, "diagram.mmd")
  const output = join(dir, "diagram.svg")
  const svgId = `report-mermaid-${randomUUID()}`
  writeFileSync(input, source)
  rmSync(output, { force: true })
  const result = spawnSync(
    "npx",
    [
      "--yes",
      MERMAID_CLI,
      "--input",
      input,
      "--output",
      output,
      "--configFile",
      join(dir, "mermaid.json"),
      "--puppeteerConfigFile",
      join(dir, "puppeteer.json"),
      "--svgId",
      svgId,
      "--backgroundColor",
      "transparent",
      "--no-font-embed",
      "--quiet",
    ],
    {
      encoding: "utf8",
      env: { ...process.env, PUPPETEER_SKIP_DOWNLOAD: "true" },
      timeout: 120_000,
    },
  )
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr.trim() || `mermaid-cli 종료 코드 ${result.status}`)
  const svg = readFileSync(output, "utf8").trim()
  if (!/^<svg[\s>][\s\S]*<\/svg>$/.test(svg)) throw new Error("SVG 출력이 없다")
  const problems = check("report.html", `<html><body>${svg}</body></html>`)
  if (problems.length) throw new Error(problems.map(([, , message]) => message).join("\n"))
  return dropClassPathStroke(scopeSvgIds(svg, svgId), classDefNames(source))
}

// Mermaid 는 SVG 루트 id 를 받아도 시퀀스의 actor0 같은 id 를 재사용한다.
// CLI 가 직렬화한 속성과 SVG 내부 참조에 각 그림의 접두어를 붙인다.
function scopeSvgIds(svg: string, svgId: string): string {
  const tag = /<[a-z][\w:.-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi
  const attribute = /\s([\w:.-]+)="([^"]*)"/g
  const ids = new Map<string, string>()
  for (const match of svg.matchAll(tag)) {
    for (const [, name, value] of match[0].matchAll(attribute)) {
      if (name === "id" && value !== svgId && !value.startsWith(`${svgId}-`)) {
        ids.set(value, `${svgId}-${value}`)
      }
    }
  }
  if (ids.size === 0) return svg
  const scoped = svg.replace(tag, (markup) =>
    markup.replace(attribute, (attr, name: string, value: string) => {
      if (name === "id") return ` id="${ids.get(value) ?? value}"`
      if (name === "aria-labelledby" || name === "aria-describedby") {
        return ` ${name}="${value.replace(/\S+/g, (id) => ids.get(id) ?? id)}"`
      }
      if ((name === "href" || name === "xlink:href") && value.startsWith("#")) {
        return ` ${name}="#${ids.get(value.slice(1)) ?? value.slice(1)}"`
      }
      return attr
    }),
  )
  return scoped.replace(/url\((['"]?)#([^'")\s]+)\1\)/g, (ref, quote: string, id: string) => (ids.has(id) ? `url(${quote}#${ids.get(id)}${quote})` : ref))
}

function renderFile(file: string): number {
  // UTF-8 이 아닌 파일을 느슨하게 읽으면 깨진 글자를 되쓴다. 읽지 못한 것으로 멈춘다
  const html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file))
  const { blocks, missed } = findBlocks(html)
  for (const line of missed) {
    write(2, `${file}:${line}: Mermaid 코드 블록을 읽지 못해 그대로 두었다. <pre><code> 안에는 글만 두고 <, > 는 &lt;, &gt; 로 적는다.\n`)
  }
  if (blocks.length === 0) return missed.length ? 1 : 0
  const chrome = findChrome()
  if (!chrome) {
    write(2, "설치된 Chrome 을 찾지 못해 Mermaid 코드 블록을 그대로 두었다. REPORT_CHROME_PATH 로 실행 파일을 지정할 수 있다.\n")
    return 1
  }

  const dir = mkdtempSync(join(tmpdir(), "report-mermaid-"))
  try {
    writeFileSync(join(dir, "puppeteer.json"), JSON.stringify({ executablePath: chrome }))
    writeFileSync(join(dir, "mermaid.json"), JSON.stringify({ look: "handDrawn", htmlLabels: false }))
    const parts: string[] = []
    let offset = 0
    let failed = missed.length > 0
    for (const block of blocks) {
      if (/^\s*(?:flowchart|graph)\b/m.test(block.source) && !/^\s*classDef\s/m.test(block.source)) {
        write(2, `${file}:${block.line}: classDef 로 노드 종류마다 색을 지정한다.\n`)
      }
      try {
        const svg = render(block.source, dir)
        parts.push(html.slice(offset, block.start), svg)
        offset = block.end
      } catch (error) {
        failed = true
        write(2, `${file}:${block.line}: Mermaid 렌더링에 실패해 코드 블록을 그대로 두었다. ${String(error)}\n`)
      }
    }
    if (offset > 0) writeFileSync(file, parts.join("") + html.slice(offset))
    return failed ? 1 : 0
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 명령 본체. argv 는 명령 이름 뒤의 인자다. 종료 코드 0 모두 바꿨거나 블록이 없다, 1 바꾸지 못한 블록이 있다, 2 인자나 파일 오류
export function main(argv: string[]): number {
  try {
    if (argv.length !== 1) throw new Error("사용법: render-mermaid.ts 보고서.html")
    return renderFile(argv[0])
  } catch (error) {
    write(2, `${String(error)}\n`)
    return 2
  }
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
