#!/usr/bin/env node
// 내 PR 본문의 `## 독립 리뷰` 절만 읽거나 바꾼다. 본문의 다른 글은 한 글자도 바꾸지 않는다.
//
// 사용법:
//   node review_section.ts <PR주소>            지금 절을 낸다. 없으면 아무것도 내지 않는다
//   node review_section.ts <PR주소> <절파일>   절을 바꾼다. 없으면 끝 안내 줄 앞이나 본문 끝에 더한다
//
// 종료 코드:
//   0  성공
//   1  GitHub 호출 실패. 또는 등록된 본문이 보낸 것과 다르다
//   2  사용법 오류. 또는 절의 자리를 하나로 정하지 못하거나 절 파일의 꼴이 틀렸다. 등록하지 않았다
//   4  다른 계정의 PR 이다(checkout_pr.ts 와 같다)
//   5  누구의 PR 인지 확인하지 못했다
//
// 본문은 등록하기 바로 전에 다시 읽는다. 앞에서 읽은 본문으로 쓰면 그 사이 다른 사람이 고친 것이 사라진다.
//
// 절은 제목부터 다음 줄의 앞까지다. 코드 블록과 여러 줄 주석 안은 보지 않는다.
//   1, 2단계 제목(밑줄로 만든 제목 포함), 구분선, 줄 처음의 HTML 주석, 끝 안내 줄(🤖, _Generated, Co-Authored-By)
// 절 파일에 이런 줄이 들면 다음에 바꿀 때 남으므로 거절한다.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { findings } from "./check_reply_body.ts"
import { ownPull } from "./checkout_pr.ts"
import { parseArgs } from "./collect_review.ts"
import { capture, isMain, write } from "./io.ts"
import { normalizeNewlines, pyStrip } from "./kit/py.ts"

const TITLE = /^ {0,3}##[ \t]+독립 리뷰[ \t]*#*[ \t]*$/
const HEADING = /^ {0,3}#{1,2}([ \t]|$)/
const UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/
const RULE = /^ {0,3}([-*_])[ \t]*(\1[ \t]*){2,}$/
const NOTICE = /^(🤖|_Generated\b|Co-Authored-By:)/i
const COMMENT = /^ {0,3}<!--/
const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})(.*)$/

const USAGE = `사용법:
    review_section.ts <PR주소>            지금 "## 독립 리뷰" 절을 낸다
    review_section.ts <PR주소> <절파일>   그 절만 바꾼다

종료 코드: 0 성공, 1 GitHub 호출 실패나 등록 결과가 다름, 2 사용법이나 본문, 절의 꼴 오류, 4 다른 계정의 PR, 5 확인하지 못함
`

class SectionError extends Error {}

// text 는 줄바꿈을 뺀 줄, start 는 원문에서 줄이 시작하는 자리다. plain 은 코드 블록과 주석 밖이라는 뜻이다
type Line = { text: string; start: number; plain: boolean }

function scan(body: string): Line[] {
  const lines: Line[] = []
  let fence = ""
  let comment = false
  for (const m of body.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)) {
    if (m[0] === "") continue
    const text = m[1]
    lines.push({ text, start: m.index, plain: !fence && !comment })
    if (comment) comment = !text.includes("-->")
    else if (fence) {
      const close = FENCE.exec(text)
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length && !close[2].trim()) fence = ""
    } else {
      fence = FENCE.exec(text)?.[1] ?? ""
      const open = text.replace(/`[^`]*`/g, "").lastIndexOf("<!--")
      if (!fence && open >= 0) comment = !text.replace(/`[^`]*`/g, "").includes("-->", open)
    }
  }
  if (fence || comment) throw new SectionError("닫히지 않은 코드 블록이나 주석이 있다")
  return lines
}

function endsSection(lines: Line[], at: number): boolean {
  const { text, plain } = lines[at]
  if (!plain) return false
  if (HEADING.test(text) || RULE.test(text) || COMMENT.test(text) || NOTICE.test(text)) return true
  // 목록과 표, 들여 쓴 줄 아래의 --- 는 제목이 아니다
  return /^[^\s|>*+-]/.test(text) && at + 1 < lines.length && UNDERLINE.test(lines[at + 1].text)
}

// 원문에서 절이 차지하는 [시작, 끝). 끝의 빈 줄은 절에 넣지 않는다. 절이 없으면 넣을 자리로 시작과 끝이 같다
export function sectionRange(body: string): [start: number, end: number] {
  const lines = scan(body)
  const offset = (at: number) => lines[at]?.start ?? body.length
  const titles = lines.flatMap((line, at) => (line.plain && TITLE.test(line.text) ? [at] : []))
  if (titles.length > 1) throw new SectionError('"## 독립 리뷰" 절이 둘 이상이다')
  if (titles.length === 1) {
    let end = titles[0] + 1
    while (end < lines.length && !endsSection(lines, end)) end++
    while (!lines[end - 1].text.trim()) end--
    return [offset(titles[0]), offset(end)]
  }
  // 본문 끝에 이어진 안내 줄과 그 앞의 구분선
  let at = lines.length
  let footer = lines.length
  while (at > 0 && lines[at - 1].plain && (!lines[at - 1].text.trim() || NOTICE.test(lines[at - 1].text) || RULE.test(lines[at - 1].text))) {
    at--
    if (lines[at].text.trim()) footer = at
  }
  return [offset(footer), offset(footer)]
}

export function replaceSection(body: string, section: string): string {
  const [start, end] = sectionRange(body)
  const eol = body.includes("\r\n") ? "\r\n" : "\n"
  const text = section.replaceAll("\n", eol)
  const before = body.slice(0, start)
  const after = body.slice(end)
  if (start !== end) return before + text + after
  const gap = !before || /(\r\n|\n){2}$/.test(before) ? "" : before.endsWith("\n") ? eol : eol + eol
  return before + gap + text + (after ? eol : "") + after
}

// 절 파일을 읽어 줄바꿈을 \n 하나로 끝나게 맞춘다
function loadSection(file: string): string {
  let text: string
  try {
    text = `${normalizeNewlines(readFileSync(file, "utf8")).trim()}\n`
  } catch (error) {
    throw new SectionError(`절 파일을 읽지 못했다: ${(error as Error).message}`)
  }
  const [start, end] = sectionRange(text)
  if (start !== 0 || end !== text.length) throw new SectionError('절 파일은 "## 독립 리뷰" 로 시작하고 다른 제목, 구분선, 줄 처음의 주석, 끝 안내 줄이 없어야 한다')
  const tokens = findings(Buffer.from(text)).filter(([, kind]) => kind === "재트리거 토큰")
  if (tokens.length) throw new SectionError(`절 파일에 재트리거 토큰이 있다. 백틱으로 감싼다: ${tokens.map(([no, , token]) => `${no}번째 줄 ${token}`).join(", ")}`)
  return text
}

function edit(url: string, file: string | undefined): number {
  const parsed = parseArgs([url])!
  const at = parsed[0].indexOf("/")
  const api = ["gh", "api", "--hostname", parsed[0].slice(0, at), `repos/${parsed[0].slice(at + 1)}/${parsed[1]}/pulls/${parsed[2]}`]
  const section = file === undefined ? undefined : loadSection(file)

  if (section !== undefined) {
    const own = ownPull(url)
    if (typeof own === "number") return own
  }

  const call = (argv: string[]): string | null => {
    const done = capture(argv)
    if (done.code === 0) return (JSON.parse(done.stdout) as { body: string | null }).body ?? ""
    write(2, `${pyStrip(done.stderr) || pyStrip(done.stdout)}\n`)
    return null
  }
  const body = call(api)
  if (body === null) return 1
  if (section === undefined) {
    write(1, normalizeNewlines(body.slice(...sectionRange(body))))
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
    write(2, `등록된 본문이 보낸 것과 다르다. PR 에서 직접 확인한다: ${url}\n`)
    return 1
  }
  write(1, `"## 독립 리뷰" 절만 바꿨다: ${url}\n`)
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
