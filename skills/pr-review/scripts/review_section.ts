#!/usr/bin/env node
// 내 PR 본문에서 표시 사이의 `## 독립 리뷰` 절만 읽거나 바꾼다. 표시 밖의 글은 한 글자도 바꾸지 않는다.
//
// 사용법:
//   node review_section.ts <PR주소>            지금 절을 낸다. 없으면 아무것도 내지 않는다
//   node review_section.ts <PR주소> <절파일>   절을 바꾼다. 없으면 끝 안내 줄 앞이나 본문 끝에 표시와 함께 넣는다
//
// 종료 코드:
//   0  성공
//   1  GitHub 호출 실패. 또는 등록된 본문이 보낸 것과 다르다
//   2  사용법 오류. 또는 절의 자리를 하나로 정하지 못하거나 절 파일의 꼴이 틀렸다. 등록하지 않았다
//   4  다른 계정의 PR 이다(checkout_pr.ts 와 같다)
//   5  누구의 PR 인지 확인하지 못했다
//
// Markdown 을 해석해 절의 끝을 찾지 않는다. 목록 안의 코드 블록이나 밑줄로 만든 제목을 잘못 읽으면 다른 글을 지운다.
// 표시는 한 줄 전체가 그 글일 때만 인정한다. 시작과 끝이 하나씩 순서대로 있지 않거나,
// 표시 없이 제목만 있거나(코드 블록 안이어도), 시작 표시가 코드 블록 안에 있어 보이면 고치지 않고 멈춘다.
//
// 본문은 등록하기 바로 전에 다시 읽는다. 앞에서 읽은 본문으로 쓰면 그 사이 다른 사람이 고친 것이 사라진다.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { findings } from "./check_reply_body.ts"
import { ownPull } from "./checkout_pr.ts"
import { parseArgs } from "./collect_review.ts"
import { capture, isMain, write } from "./io.ts"
import { normalizeNewlines, pyStrip } from "./kit/py.ts"

const START = "<!-- independent-review:start -->"
const END = "<!-- independent-review:end -->"
const TITLE = /^[ \t>*+-]*##[ \t]+독립 리뷰[ \t]*#*[ \t]*$/
const NOTICE = /^(🤖|_Generated\b|Co-Authored-By:)/i

const USAGE = `사용법:
    review_section.ts <PR주소>            지금 "## 독립 리뷰" 절을 낸다
    review_section.ts <PR주소> <절파일>   그 절만 바꾼다

종료 코드: 0 성공, 1 GitHub 호출 실패나 등록 결과가 다름, 2 사용법이나 본문, 절의 꼴 오류, 4 다른 계정의 PR, 5 확인하지 못함
`

class SectionError extends Error {}

// text 는 줄바꿈을 뺀 줄, start 와 next 는 원문에서 이 줄과 다음 줄이 시작하는 자리다
type Line = { text: string; start: number; next: number }

const linesOf = (body: string): Line[] => [...body.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)].filter((m) => m[0]).map((m) => ({ text: m[1], start: m.index, next: m.index + m[0].length }))

// 이 줄들이 끝난 자리가 코드 블록 안일 수 있는가. 멈출지만 정하므로, 애매하면 안이라고 본다
function maybeInFence(lines: Line[]): boolean {
  let open: { mark: string; column: number; nested: boolean } | null = null
  for (const line of lines) {
    const text = line.text.replaceAll("\t", "    ")
    if (!open) {
      // 목록과 인용 안에서 연 것도 센다
      const m = /^((?: |>|[-*+] |\d+[.)] )*)(`{3,}(?=[^`]*$)|~{3,})/.exec(text)
      if (m) open = { mark: m[2], column: m[1].length, nested: m[1].trim() !== "" || m[1].length > 3 }
      continue
    }
    const close = /^([ >]*)(`{3,}|~{3,}) *$/.exec(text)
    if (!close || close[2][0] !== open.mark[0] || close[2].length < open.mark.length || close[1].length > open.column + 3) continue
    // 목록이나 인용이 끝난 뒤의 울타리는 닫는 줄이 아니라 새로 여는 줄이다
    if (open.nested && close[1].length < open.column) return true
    open = null
  }
  return open !== null
}

// 두 표시 사이의 [시작, 끝). 표시와 제목이 모두 없으면 null 이다
function between(lines: Line[]): [start: number, end: number] | null {
  const starts = lines.filter((line) => line.text === START)
  const ends = lines.filter((line) => line.text === END)
  if (starts.length === 1 && ends.length === 1 && starts[0].start < ends[0].start) {
    if (maybeInFence(lines.slice(0, lines.indexOf(starts[0])))) {
      throw new SectionError("시작 표시 앞에 닫히지 않은 코드 블록이 있어 보인다. 고치지 않았다. 코드 블록을 닫거나, 예시로 적은 표시면 그 두 줄 앞에 공백을 넣은 뒤 다시 돌린다")
    }
    return [starts[0].next, ends[0].start]
  }
  if (starts.length || ends.length) throw new SectionError(`본문에 ${START} 와 ${END} 가 하나씩 순서대로 있지 않다. 고치지 않았다`)
  if (lines.some((line) => TITLE.test(line.text))) {
    throw new SectionError(
      `"## 독립 리뷰" 제목은 있는데 표시가 없다. 고치지 않았다. 본문을 새로 읽어 그 절의 바로 앞줄에 ${START}, 바로 뒷줄에 ${END} 만 넣어 등록한 뒤 다시 돌린다. 예시로 적은 제목이면 코드 블록 밖 본문 끝에 빈 표시 두 줄을 넣는다`,
    )
  }
  return null
}

// 새 절을 넣을 자리. 본문 끝에 이어진 안내 줄과 그 앞의 구분선보다 앞이다
function insertAt(body: string, lines: Line[]): number {
  const blank = (at: number) => at < 0 || !lines[at].text.trim()
  let at = body.length
  for (let i = lines.length - 1; i >= 0; i--) {
    if (blank(i)) continue
    // 글 바로 아래의 --- 는 구분선이 아니라 그 글을 제목으로 만든다
    const rule = at < body.length && lines[i].text === "---" && blank(i - 1)
    if (!rule && !NOTICE.test(lines[i].text)) break
    at = lines[i].start
  }
  return at
}

function replaceSection(body: string, section: string): string {
  const lines = linesOf(body)
  const range = between(lines)
  const eol = body.includes("\r\n") ? "\r\n" : "\n"
  const at = insertAt(body, lines)
  const [before, after] = range ? [body.slice(0, range[0]), body.slice(range[1])] : [body.slice(0, at), body.slice(at)]

  let text = section
  if (!range) {
    const gap = !before || /(\r\n|\n){2}$/.test(before) ? "" : before.endsWith("\n") ? "\n" : "\n\n"
    text = `${gap}${START}\n${section}${END}\n${after ? "\n" : ""}`
  }
  const next = before + text.replaceAll("\n", eol) + after

  // 등록할 본문에서 자리를 다시 찾아, 표시 밖이 원문 그대로인지 본다
  const found = between(linesOf(next))
  const kept = found && next.slice(0, found[0]).startsWith(before) && next.slice(found[1]).endsWith(after)
  if (!kept || normalizeNewlines(next.slice(...found)) !== section) throw new SectionError("절 밖의 글이 달라져 등록하지 않았다")
  return next
}

// 절 파일을 읽어 줄바꿈을 \n 하나로 끝나게 맞춘다
function loadSection(file: string): string {
  let text: string
  try {
    text = `${normalizeNewlines(readFileSync(file, "utf8")).trim()}\n`
  } catch (error) {
    throw new SectionError(`절 파일을 읽지 못했다: ${(error as Error).message}`)
  }
  const lines = linesOf(text).map((line) => line.text)
  if (lines[0] !== "## 독립 리뷰" || lines.includes(START) || lines.includes(END)) throw new SectionError('절 파일은 "## 독립 리뷰" 로 시작하고 표시를 담지 않아야 한다. 표시는 이 명령이 넣는다')
  const found = findings(Buffer.from(text))
  const list = (of: string) => found.flatMap(([no, kind, token]) => (kind === of ? [`${no}번째 줄 ${token}`] : [])).join(", ")
  const tokens = list("재트리거 토큰")
  if (tokens) throw new SectionError(`절 파일에 재트리거 토큰이 있다. 백틱으로 감싼다: ${tokens}`)
  const links = list("auto-link")
  if (links) write(2, `절 파일에 GitHub 이 자동으로 링크하는 글이 있다. 의도한 참조가 아니면 백틱으로 감싸 다시 돌린다: ${links}\n`)
  return text
}

function edit(url: string, file: string | undefined): number {
  const section = file === undefined ? undefined : loadSection(file)
  const own = ownPull(url)
  if (typeof own === "number") return own
  // 받은 주소가 아니라 작성자를 확인한 조회가 돌려준 주소를 쓴다. 확인한 PR 과 고치는 PR 이 늘 같다
  const checked = own.pull.url ?? ""
  const parsed = parseArgs([checked])
  if (!parsed) throw new SectionError(`PR 주소를 읽지 못했다: ${checked}`)
  const at = parsed[0].indexOf("/")
  const api = ["gh", "api", "--hostname", parsed[0].slice(0, at), `repos/${parsed[0].slice(at + 1)}/${parsed[1]}/pulls/${parsed[2]}`]

  const call = (argv: string[]): string | null => {
    const done = capture(argv)
    if (done.code === 0) return (JSON.parse(done.stdout) as { body: string | null }).body ?? ""
    write(2, `${pyStrip(done.stderr) || pyStrip(done.stdout)}\n`)
    return null
  }
  const body = call(api)
  if (body === null) return 1
  if (section === undefined) {
    const range = between(linesOf(body))
    if (range) write(1, normalizeNewlines(body.slice(...range)))
    return 0
  }

  const next = replaceSection(body, section)
  const dir = mkdtempSync(join(tmpdir(), "review-section-"))
  let saved: string | null
  try {
    const input = join(dir, "body.json")
    writeFileSync(input, JSON.stringify({ body: next }))
    saved = call([...api, "--method", "PATCH", "--input", input])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  if (saved === null) return 1
  const same = (text: string) => normalizeNewlines(text).trimEnd()
  if (same(saved) !== same(next)) {
    write(2, `등록된 본문이 보낸 것과 다르다. PR 에서 직접 확인한다: ${checked}\n`)
    return 1
  }
  write(1, `"## 독립 리뷰" 절만 바꿨다: ${checked}\n`)
  return 0
}

export function main(args: string[]): number {
  if (args.length < 1 || args.length > 2 || !args[0].startsWith("https://") || !parseArgs([args[0]])) {
    write(2, USAGE)
    return 2
  }
  try {
    return edit(args[0], args[1])
  } catch (error) {
    if (!(error instanceof SectionError)) throw error
    write(2, `${error.message}\n`)
    return 2
  }
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
