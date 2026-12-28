#!/usr/bin/env node
// 덱 HTML 한 파일의 구조를 검사한다.
//
// 눈으로 훑어서는 놓치는 것만 본다. 장 수와 주석 번호, section 과 template 의 짝, 활성 장 개수,
// JS 문법, 이전에 남은 하드코딩 값, 노트 누락, 금지어다.
// 전역 금지어는 korean-check 에서 읽고 발표용 금지어는 아래 목록에서 읽는다.
// 세로 넘침은 렌더링해야 알 수 있으므로 --browser 로 따로 잰다.
//
// 사용법: node "$SKILL_DIR/scripts/check-deck.ts" <deck.html> [--browser]
//
// 종료 코드: 0 통과, 1 위반, 2 검사기가 돌지 못함(모르는 옵션 포함)

import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { Script } from "node:vm"
import { spawnSync, write } from "./kit/io.ts"
import { isMain } from "./kit/is-main.ts"

// 발표 고유 금지어. 전역 매핑 표에 없고 덱에서만 문제가 되는 것만 둔다.
export const DECK_BANNED = ["굳혔다", "굳혀", "띄울 곳", "확인할 방법이 없", "당연히 된다", "정직하게", "솔직히 말하면"] as const

// 전역 금지어의 단일 소스는 korean-check 의 「어색한 말 매핑 표」 다.
// 표를 읽는 규칙과 매칭 규칙(한글 조사, 영문 단어 경계, 낱말 시작 예외)도 그 검사기가 소유한다.
// 사본을 두지 않는다. 사본은 원본과 갈라지고, 실제로 갈라졌다.
// 그 검사기를 자식 프로세스로 부른다(스킬은 다른 스킬 폴더를 import 하지 않는다).
// 팀 배치의 형제 korean-check 또는 이 저장소의 내보내기 전용 원본을 쓴다.
// 다른 위치에 있으면 KOREAN_CHECK_DIR 로 그 폴더를 준다.
// 홈은 env 의 HOME 을 먼저 본다(os.homedir 와 같다). 테스트가 env 로 임시 홈을 준다
const expandUser = (path: string, env: NodeJS.ProcessEnv) => (path === "~" || path.startsWith("~/") ? (env.HOME || homedir()) + path.slice(1) : path)

// 스킬 폴더에서 저장소 루트와 korean-check 위치를 정한다. 테스트는 main 의 opts 로 임시 스킬 폴더와 env 를 준다
type Paths = { root: string; env: NodeJS.ProcessEnv; koreanCheck: string; rules: string; styleCheckers: [string, string[]][] }

function paths(skill: string, env: NodeJS.ProcessEnv): Paths {
  const parent = resolve(skill, "..")
  const root = ["skills", "export-only-skills"].includes(basename(parent)) ? resolve(parent, "..") : parent
  const sibling = join(parent, "korean-check")
  const koreanCheck = expandUser(env.KOREAN_CHECK_DIR ?? (existsSync(sibling) && statSync(sibling).isDirectory() ? sibling : join(root, "export-only-skills", "korean-check")), env)
  return { root, env, koreanCheck, rules: join(koreanCheck, "references", "korean-style.md"), styleCheckers: [[join(koreanCheck, "scripts", "korean-style-check.ts"), [process.execPath]]] }
}

const isFile = (path: string) => existsSync(path) && statSync(path).isFile()
const head = (text: string, n: number) => Array.from(text).slice(0, n).join("")
// Python str.strip() 이 공백으로 보는 글자
const SPACE = "[\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]"
const STRIP = new RegExp(`^${SPACE}+|${SPACE}+$`, "g")
const strip = (text: string) => text.replace(STRIP, "")
const LINES = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/

const splitLines = (text: string) => {
  const parts = text.split(LINES)
  if (parts.at(-1) === "") parts.pop()
  return parts
}

// Python repr(str) 의 글자. 작은따옴표를 우선하고, 출력할 수 없는 글자(제어·서식·공백류 글자)는 이스케이프한다
export function pyRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'"
  let out = ""
  for (const ch of text) {
    const code = ch.codePointAt(0) as number
    if (ch === "\\") out += "\\\\"
    else if (ch === quote) out += `\\${quote}`
    else if (ch === "\n") out += "\\n"
    else if (ch === "\r") out += "\\r"
    else if (ch === "\t") out += "\\t"
    else if (ch !== " " && /[\p{C}\p{Z}]/u.test(ch)) {
      out += code < 0x100 ? `\\x${code.toString(16).padStart(2, "0")}` : code < 0x10000 ? `\\u${code.toString(16).padStart(4, "0")}` : `\\U${code.toString(16).padStart(8, "0")}`
    } else out += ch
  }
  return `${quote}${out}${quote}`
}

// korean-check 검사기가 보는 전역 금지어를 덱의 산문에서 찾는다. 낱말을 처음 나온 차례로 낸다.
// 검사기가 없으면 null 이다. 매핑 표에서 금지어를 뽑지 못해 검사기가 돌지 못하면 오류를 던진다.
function globalBanned(prose: string, p: Paths): string[] | null {
  const checker = p.styleCheckers.find(([path]) => isFile(path))
  if (!isFile(p.rules) || !checker) return null
  const dir = mkdtempSync(join(tmpdir(), "check-deck-"))
  try {
    const md = join(dir, "prose.md")
    // 줄마다 역슬래시를 붙여 표 행, 펜스, 제목, 링크 정의로 읽혀 검사에서 빠지지 않게 한다
    writeFileSync(
      md,
      `${splitLines(prose)
        .map((line) => `\\${line}`)
        .join("\n")}\n`,
    )
    const done = spawnSync(checker[1][0], [...checker[1].slice(1), checker[0], md], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, KOREAN_STYLE_RULES: p.rules } })
    if (done.status !== 0 && done.status !== 1) throw new Error(`매핑 표에서 금지어를 추출하지 못했다: ${p.rules}`)
    const terms: string[] = []
    for (const line of splitLines(done.stdout ?? "")) {
      const m = /금지어 "(.*)" \(열 \d+.*? — (.*)$/.exec(line)
      // 덱은 편집 훅이 보지 않으므로 고칠 말을 여기서 함께 알린다
      const found = m && `${m[1]} (${m[2]})`
      if (found && !terms.includes(found)) terms.push(found)
    }
    return terms
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 파일을 UTF-8 로 읽고 줄바꿈을 \n 으로 바꾼다. UTF-8 이 아니면 옛 명령처럼 오류로 멈춘다
function readText(path: string): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path)).replace(/\r\n?/g, "\n")
}

// 태그 이름 뒤부터 > 까지. 따옴표는 = 뒤에서만 값을 감싼다. 그 안의 < 와 > 는 태그가 아니다
const ATTRS = "(?:=\\s*(?:\"[^\"]*\"|'[^']*')|=(?!\\s*[\"'])|[^=>])*>"
// 안쪽을 태그로 읽지 않는 요소
const OPAQUE = "script|style|title|textarea|xmp|iframe|noembed|noframes"
// 앞에서부터 주석, CDATA, 안쪽을 태그로 읽지 않는 요소, 태그 순으로 읽는다. 이름은 태그일 때만 묶음에 남는다.
// <title/> 같은 자체 닫힘은 태그로 남기고 unpaired 가 SVG 안인지 보고 판정한다
const TAGS = new RegExp(`<!--(?:-?>|[\\s\\S]*?--!?>)|<!\\[CDATA\\[[\\s\\S]*?\\]\\]>|<(${OPAQUE})(?=[\\s/>])${ATTRS}(?<!/>)[\\s\\S]*?</\\1(?=[\\s/>])[^>]*>|<(/?)([a-z][^\\s/>]*)${ATTRS}`, "gi")

// 다음 태그가 끝 태그면 그 이름을 읽는다
const NEXT_END_TAG = /^[^<]*<\/([^\s/>]*)[\s/>]/

// 짝이 맞지 않는 section 과 template 을 찾는다. 둘 중 하나가 닫히지 않으면 브라우저가 뒤의 장을 그 안에 넣어 화면에서 사라진다
function unpaired(src: string): string[] {
  const found: string[] = []
  const open: { tag: string; line: number }[] = []
  let line = 1
  let counted = 0
  let foreign = 0
  for (const m of src.matchAll(TAGS)) {
    const tag = m[3]?.toLowerCase()
    const selfClosing = m[0].endsWith("/>")
    if ((tag === "svg" || tag === "math") && !selfClosing) foreign = Math.max(0, foreign + (m[2] ? -1 : 1))
    // 안쪽을 글로 읽는 요소의 자체 닫힘은 SVG 와 MathML 안에서만 닫힌다. HTML 에서는 끝 태그까지 뒤 내용을 삼킨다. 바로 뒤에서 닫으면 삼키는 것이 없다
    const swallows = tag && !m[2] && selfClosing && !foreign && OPAQUE.split("|").includes(tag) && NEXT_END_TAG.exec(src.slice(m.index + m[0].length))?.[1].toLowerCase() !== tag
    if (tag !== "section" && tag !== "template" && !swallows) continue
    for (; counted < m.index; counted++) if (src[counted] === "\n") line++
    if (swallows) {
      found.push(`${line}줄: <${tag}/> 는 닫힌 태그가 아니다. </${tag}> 로 닫는다`)
      continue
    }
    if (!m[2]) {
      open.push({ tag, line })
      continue
    }
    if (!open.some((element) => element.tag === tag)) {
      found.push(`${line}줄: 여는 태그 없이 </${tag}> 가 나온다`)
      continue
    }
    for (let element = open.pop()!; element.tag !== tag; element = open.pop()!) found.push(`${element.line}줄: <${element.tag}> 가 닫히지 않고 </${tag}> 를 만났다`)
  }
  for (const element of open) found.push(`${element.line}줄: <${element.tag}> 가 닫히지 않았다`)
  return found
}

const WORD = "[\\p{L}\\p{N}_]"

export function main(argv: string[], opts: { skill?: string; env?: NodeJS.ProcessEnv } = {}): number {
  const p = paths(opts.skill ?? resolve(import.meta.dirname, ".."), opts.env ?? process.env)
  const args = argv.filter((a) => !a.startsWith("-"))
  const useBrowser = argv.includes("--browser")
  const unknown = argv.filter((a) => a.startsWith("-") && a !== "--browser")
  if (unknown.length) write(2, `모르는 옵션: ${unknown.join(" ")}\n`)
  if (unknown.length || args.length !== 1) {
    write(2, "사용법: check-deck.ts <deck.html> [--browser]\n")
    return 2
  }
  const path = args[0]
  if (!isFile(path)) {
    write(2, `파일이 없다: ${path}\n`)
    return 2
  }
  let src: string
  try {
    src = readText(path)
  } catch (error) {
    // 잡지 않으면 node 가 1 로 끝나 위반으로 읽힌다
    write(2, `파일을 읽지 못했다: ${path} (${(error as Error).message})\n`)
    return 2
  }

  const bad: string[] = []
  const note: string[] = []

  // 속성 순서를 고정하지 않는다. data-title 이 먼저 오면 장이 0개로 세어져
  // "장 주석 개수가 다르다" 라는 엉뚱한 지적으로 나온다.
  const sectionTag = new RegExp(`<section(?!${WORD})[^>]*(?<!${WORD})class="slide[^"]*"[^>]*>`, "gu")
  const tags = src.match(sectionTag) ?? []
  const sections: string[] = []
  for (const tag of tags) {
    const m = /data-title="([^"]*)"/.exec(tag)
    if (m) sections.push(m[1])
  }
  if (tags.length !== sections.length) bad.push(`data-title 이 없는 장이 ${tags.length - sections.length}개다`)
  const comments = [...src.matchAll(/(?<![^\n])<!-- (\p{Nd}{2}) -->/gu)].map((m) => m[1])
  note.push(`장 ${sections.length}개`)

  if (comments.length !== sections.length) {
    bad.push(`장 주석 ${comments.length}개와 section ${sections.length}개가 다르다`)
  } else {
    const want = comments.map((_, n) => String(n + 1).padStart(2, "0"))
    const first = comments.findIndex((c, i) => c !== want[i])
    if (first >= 0) bad.push(`장 주석 번호가 어긋난다: ${first + 1}번째가 <!-- ${comments[first]} -->`)
  }

  const nActive = (src.match(new RegExp(`class="slide[^"]*(?<!${WORD})active(?!${WORD})`, "gu")) ?? []).length
  if (nActive !== 1) bad.push(`active 장이 ${nActive}개다. 정확히 1개여야 한다`)

  bad.push(...unpaired(src))

  const emptyTitles = sections.flatMap((t, i) => (strip(t) === "" ? [i + 1] : []))
  if (emptyTitles.length) bad.push(`data-title 이 빈 장: [${emptyTitles.join(", ")}]`)

  const nNote = src.split('<template class="note">').length - 1
  if (nNote !== sections.length) bad.push(`노트가 ${nNote}개, 장이 ${sections.length}개다. 장마다 노트가 있어야 한다`)

  // 이전 버전에서 남은 하드코딩 값. JS 가 매번 채우므로 파일에 값이 남으면 낡은 것이다.
  for (const [elId, label] of [
    ["pageno", "쪽 표시"],
    ["ovgrid", "개요 버튼"],
    ["sv-body", "스크립트 패널"],
  ]) {
    const m = new RegExp(`id="${elId}"[^>]*>([\\s\\S]*?)</`).exec(src)
    if (m && strip(m[1])) bad.push(`${label}(${elId}) 에 옛 내용이 박혀 있다: ${pyRepr(head(m[1], 40))}`)
  }

  const scripts = [...src.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  if (scripts.length !== 1) {
    // script 글자는 오류 문에 적는 태그 이름이다. 개수는 이 검사가 센 숫자이고 HTML 로 넣지 않는다.
    bad.push(`<script> 블록이 ${scripts.length}개다. 1개여야 한다`) // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag
  } else {
    // 브라우저처럼 일반 스크립트로 읽기만 하고 실행하지 않는다.
    // node --check 는 CommonJS 나 모듈로 읽어, 브라우저에서 멈추는 최상위 return, await, import 를 통과시킨다
    try {
      new Script(scripts[0], { filename: "deck.js" })
    } catch (error) {
      bad.push(`JS 문법 오류: ${splitLines(String((error as Error).stack))[0]}`)
    }
  }

  // 산문만 남긴다. 전역 검사기가 코드 블록과 코드 스팬을 빼는 것과 같은 이유다.
  // style 과 script 는 코드라 CSS 의 baseline·clamp 이 금지어로 걸린다 (실측).
  let prose = src.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
  prose = prose.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
  prose = prose.replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/g, "")
  let terms: string[] | null
  try {
    terms = globalBanned(prose, p)
  } catch (error) {
    write(2, `${(error as Error).message}\n`)
    return 2
  }
  if (terms === null) {
    note.push(`${p.koreanCheck} 가 없어 전역 금지어를 못 봤다`)
    terms = []
  }
  for (const term of terms) bad.push(`금지어: ${term}`)
  for (const w of DECK_BANNED) if (prose.includes(w)) bad.push(`금지어: ${w}`)

  for (const line of note) write(1, `· ${line}\n`)
  if (useBrowser) bad.push(...browserOverflow(path, p))
  if (bad.length) {
    write(1, "\n")
    for (const line of bad) write(1, `✗ ${line}\n`)
    return 1
  }
  write(1, "통과\n")
  return 0
}

// 플러그인 래퍼, 스킬 안의 드라이버, 개인 링크 순으로 찾는다.
function findDriver(p: Paths): string | null {
  for (const candidate of [join(p.root, "bin", "browser-driver"), join(p.root, "skills", "browser", "browser-driver", "browser_driver.ts"), expandUser("~/.claude/scripts/browser-driver", p.env)]) {
    try {
      if (!isFile(candidate)) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // 실행할 수 없는 후보는 건너뛴다.
    }
  }
  return null
}

function drive(driver: string, args: string[], seconds: number): { status: number | null; stdout: string; stderr: string } {
  const done = spawnSync(driver, args, { encoding: "utf8", timeout: seconds * 1000, maxBuffer: 64 * 1024 * 1024 })
  if (done.error) {
    const code = (done.error as NodeJS.ErrnoException).code
    throw new Error(code === "ETIMEDOUT" ? `Command '[${[driver, ...args].map(pyRepr).join(", ")}]' timed out after ${seconds} seconds` : done.error.message)
  }
  return { status: done.status, stdout: done.stdout ?? "", stderr: done.stderr ?? "" }
}

// 측정 스크립트가 장을 하나도 찾지 못했을 때 내는 값. 빈 글자는 넘침이 없다는 뜻이다
const NO_SLIDES = "NO_SLIDES"

// 세로 넘침을 잰다.
//
// 드라이버가 아예 없는 것과 있는데 실패한 것을 구분한다.
// 없으면 건너뛰고, 실패는 위반으로 낸다. `--browser` 통과 여부가 판정 기준인데
// 실패를 통과로 끝내면 종료 코드로 둘을 구분할 수 없다.
function browserOverflow(path: string, p: Paths): string[] {
  const driver = findDriver(p)
  if (!driver) {
    write(1, "· browser-driver 가 없어 넘침을 못 봤다\n")
    return []
  }
  const url = pathToFileURL(resolve(path)).href
  let handle = ""
  try {
    const page = drive(driver, ["open", url, "20000"], 90)
    const lines = splitLines(strip(page.stdout))
    if (page.status !== 0 || !lines.length) return [`브라우저 검사: 탭을 열지 못했다 ${head(strip(page.stderr), 80)}`]
    handle = lines.at(-1) as string
    const js =
      'var r=[];var ss=document.querySelectorAll("section.slide");' +
      'for(var k=0;k<ss.length;k++){var s=ss[k];var w=s.classList.contains("active");' +
      's.style.display="flex";var o=s.scrollHeight-s.clientHeight;' +
      'if(o>2)r.push((k+1)+" "+s.dataset.title+" +"+o+"px");' +
      'if(!w)s.style.display="";}ss.length?r.join(" | "):"' +
      NO_SLIDES +
      '"'
    const out = drive(driver, ["js", handle, js], 90)
    if (out.status !== 0) return [`브라우저 검사: 측정에 실패했다 ${head(strip(out.stderr), 80)}`]
    const found = strip(out.stdout)
    if (found === NO_SLIDES) return ["브라우저 검사: 연 화면에 장이 없다. 덱이 열리지 않았다"]
    if (found) return [`세로 넘침: ${found}`]
    write(1, "· 세로 넘침 없음\n")
    return []
  } catch (error) {
    return [`브라우저 검사가 돌지 못했다: ${(error as Error).message}`]
  } finally {
    // 예외로 빠져나가도 탭을 남기지 않는다.
    if (handle) {
      try {
        drive(driver, ["close", handle], 30)
      } catch {
        // 닫기 실패는 알릴 수 없다. 결과는 이미 정해졌다
      }
    }
  }
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
