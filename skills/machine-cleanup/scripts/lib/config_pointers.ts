// 개인 오버레이 본문에서 서버 설정 파일을 찾는다. 설정으로 등록하는 것은 아래 두 꼴의 줄뿐이다.
//   서버 설정: <절대 경로>
//   <이름> 오버레이: <절대 경로>
//
// 그 밖의 글에서 설정을 짐작하지 않는다. 설정을 다르게 적었을 수 있는 줄은 unsure 로 내고, 부르는 쪽이 삭제를 막는다.
// 말없이 넘기면 설정이 있는 서버를 설정 없는 서버로 다루고, 설정이 지키던 것이 정리 후보가 된다.
// `.md` 파일을 가리키는 줄과 "서버 설정", "오버레이" 를 말하며 파일을 가리키는 줄이 그 대상이다.
// 가리킨 파일을 모두 읽었고 설정 항목도 다른 파일을 가리키는 말도 없을 때만 넘긴다. 파일을 가리키지 않는 설명은 보지 않는다.

import { readFileSync } from "node:fs"
import { TOP } from "./server_config.ts"

const SETTING = /(?:서버\s*설정(?:\s*파일)?|오버레이)[*_`]*\s*[:：][*_]*\s*(.*)$/
// 줄이 "서버 설정:" 으로 시작하면 값이 무엇이든 설정을 등록하려던 줄이다
const STRICT = /^\s*(?:[-*+]\s+)?[*_`]*서버\s*설정(?:\s*파일)?[*_`]*\s*[:：]/
const NAMED = /서버\s*설정|오버레이/
const ABSOLUTE = /^(?:\/(?![/\s])|~\/)/
// 줄 안에서 절대 경로가 시작하는 자리. `infra/web.md`, `$HOME/web.md`, 웹 주소의 가운데는 아니다
const START = /(?<![\w가-힣.~$}/-])(?:~\/|\/(?![/\s]))/g
const JSON_VALUE = /(?:```|~~~)\s*json|(?<!\$)\{\s*["'“‘]?\w+["'”’]?\s*[:：]/i
const ITEM = new RegExp(`(?<![\\w.-])(?:${Object.keys(TOP).join("|")})["'”’\`*]*\\s*[:：=|]`, "i")

// 줄이 가리키는 파일마다, 절대 경로로 읽을 수 있는 후보. 경로에 공백이 있을 수 있어 긴 것부터 본다. 후보가 없으면 읽을 수 없는 파일이다
function pointed(line: string): string[][] {
  const starts = [...line.matchAll(START)].map((m) => m.index)
  const ends = [...line.matchAll(/\.md(?![\w-])/gi)].map((m) => m.index + 3)
  const files = ends.map((end) => starts.filter((at) => at < end).map((at) => line.slice(at, end)))
  if (!NAMED.test(line)) return files
  // 설정을 말하는 줄에서는 확장자가 다른 절대 경로도 본다
  const paths = starts.map((at) => /^[^\s"'`()[\]<>|,가-힣]+/.exec(line.slice(at))![0])
  return [...files, ...paths.filter((path) => !/\.md\b/i.test(path)).map((path) => [path])]
}

// 눈에 같아 보이는 글로 맞춘다. 보이지 않는 글자를 빼고 자모로 풀린 한글(NFD)을 모은다. 이모지에 붙는 U+FE0F 는 흔해 그대로 둔다.
// 막을지 볼 때만 쓴다. 맞춘 줄로 설정을 등록하면 적힌 것과 다른 경로를 연다
const plain = (text: string): string => text.replace(/(?!\uFE0F)\p{Default_Ignorable_Code_Point}/gu, "").normalize("NFC")

// 확인하지 못한 글이다. NUL 과 U+FFFD 는 UTF-8 이 아닌 글이고, 다른 파일이나 설정을 말하면 그쪽에 진짜 설정이 있을 수 있다
const ELSEWHERE = /[\0\uFFFD]|\.md(?![\w-])|서버\s*설정|오버레이/i

// 읽었고 설정 항목이 없다고 확인한 파일인지
function harmless(candidates: string[]): boolean {
  for (const path of candidates)
    try {
      const text = readFileSync(path, "utf8")
      // 글자를 빼면 옆 글자에 붙어 안 보이는 것도 있어 원래 글도 본다
      return Boolean(text.trim()) && ![JSON_VALUE, ITEM, ELSEWHERE].some((re) => re.test(text) || re.test(plain(text)))
    } catch {
      continue
    }
  return false
}

export const lineAt = (text: string, index: number): number => text.slice(0, index).split("\n").length
export const codeOf = (char: string): string => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`

// paths 는 등록된 설정 파일, unsure 는 설정인지 확인하지 못한 줄이다. `~/` 는 이 컴퓨터의 홈으로 푼다
export function configFiles(raw: string, home: string): { paths: string[]; unsure: string[] } {
  const text = raw.replace(/^\uFEFF/, "")
  const full = (path: string): string => path.replace(/^~(?=\/)/, home)
  const paths = new Set<string>()
  const unsure = new Set<string>()
  for (const body of [text, plain(text)]) {
    const json = JSON_VALUE.exec(body)
    if (json) unsure.add(`${lineAt(body, json.index)}번째 줄부터 적힌 JSON 값`)
  }
  for (const [n, line] of text.split(/\r?\n/).entries()) {
    const value = SETTING.exec(line)?.[1]
    // 백틱이나 따옴표로 감쌌으면 그 안, 아니면 줄 끝까지가 경로다
    const path = value && (/^(["'`])(.+?)\1/.exec(value)?.[2] ?? value).trim()
    const listed = path && ABSOLUTE.test(path) ? path : ""
    if (listed) paths.add(full(listed))
    const rest = listed ? line.replace(listed, "") : line
    const wrong = !listed && value !== undefined && (STRICT.test(line) || /^(?:[$~]|\.{1,2}\/|\S*\/\S*$)/.test(path!))
    if (wrong || !pointed(rest).every((files) => harmless(files.map(full)))) unsure.add(line.trim())
    const same = plain(rest)
    if (same !== rest && (NAMED.test(same) || /\.md(?![\w-])/i.test(same))) {
      const odd = [...rest].find((char, at) => char !== [...same][at])!
      unsure.add(`${n + 1}번째 줄의 보이지 않거나 풀어 쓴 글자 ${codeOf(odd)} 를 지우거나 줄을 새로 적는다`)
    }
  }
  return { paths: [...paths], unsure: [...unsure] }
}
