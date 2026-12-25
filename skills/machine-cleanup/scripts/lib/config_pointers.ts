// 개인 오버레이 본문에서 서버 설정 파일을 찾는다. 안내하는 꼴은 `서버 설정: <절대 경로>` 줄 하나지만,
// 다르게 적힌 것을 말없이 넘기면 설정이 있는 서버를 설정 없는 서버로 다루고 지키던 것이 정리 후보가 된다.
//
// 적힌 자리마다 다르게 본다.
//   named   "서버 설정" 을 말하는 줄. 적힌 파일은 모두 설정이어야 한다
//   section "서버 설정" 제목 아래. 설정을 쓰려던 파일이면 설정이다
//   hinted  "오버레이" 를 말하는 줄. section 과 같지만 상대 경로는 설명으로 본다
//   other   그 밖. 설정의 꼴이 맞는 파일만 설정이다
// 설정으로 본 파일이 틀렸거나 없으면 읽는 쪽(server_target.ts readEntry)이 이유를 내고 삭제가 막힌다.

import { readFileSync } from "node:fs"
import { TOP } from "./server_config.ts"

type Near = "named" | "section" | "hinted" | "other"
// paths 는 설정 줄이 가리키는 파일, bad 는 절대 경로를 읽지 못한 줄, maybe 는 파일을 읽어야 설정인지 아는 것이다
export type Pointers = { paths: string[]; bad: string[]; maybe: { path: string; near: Near }[] }

const NAMED = /서버\s*설정/
// "이 오버레이" 는 이 글 자신이다
const HINTED = /(?<!(?:^|[^가-힣])이\s*)오버레이/
// 줄 앞에 번호, 인용 기호, 서버 이름이 있어도 설정 줄로 읽는다
const SETTING = /서버\s*설정(?:\s*파일)?[*_`]*\s*[:：][*_]*\s*(.*)$/
const OLD_SETTING = /오버레이[*_`]*\s*[:：][*_]*\s*(.+)$/
// 줄이 "서버 설정" 으로 시작하면 설명 문장이 아니라 설정 줄이다
const STRICT = /^\s*(?:[-*+]\s+)?[*_`]*서버\s*설정/
// 경로로 보이는 값. `docker/npm 은 뺀다` 같은 설명은 아니다
const PATHISH = /^["'`[(<]*(?:\/|~\/|\.{1,2}\/|\$)|\.md\b|^[\w.-]+(?:\/[\w.-]+)+$/
// 줄에 적힌 Markdown 파일. 감싼 것은 공백까지 한 경로로 읽는다
const MD_FILE = /`([^`]+\.md)`|"([^"]+\.md)"|'([^']+\.md)'|([^\s"'`|()<>[\]:：]+\.md)(?![\w-])/g

const isAbsolute = (path: string): boolean => /^(?:\/(?!\/)|~\/)/.test(path)

// 줄의 값에서 경로를 읽는다. 백틱이나 따옴표로 감쌌으면 그 안, 아니면 줄 끝까지다
const pathIn = (value: string): string | null => {
  const path = (/^(["'`])(.+?)\1/.exec(value)?.[2] ?? value).trim()
  return isAbsolute(path) ? path : null
}

// `~/` 는 이 컴퓨터의 홈으로 푼다
export function pointers(text: string, home: string): Pointers {
  const full = (path: string): string => (path.startsWith("~/") ? `${home}/${path.slice(2)}` : path)
  const paths = new Set<string>()
  const bad = new Set<string>()
  const maybe: Pointers["maybe"] = []
  // "서버 설정" 제목의 깊이. 그 절 안이 아니면 0 이다. 절 안의 더 깊은 제목은 절을 바꾸지 않는다
  let section = 0
  let fenced = false
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced
    const depth = fenced ? 0 : (/^(#{1,6})\s/.exec(line)?.[1].length ?? 0)
    if (depth && depth <= section) section = 0
    if (depth && !section && NAMED.test(line)) section = depth

    const value = (SETTING.exec(line) ?? OLD_SETTING.exec(line))?.[1]
    const path = value === undefined ? null : pathIn(value)
    if (path) paths.add(full(path))
    else if (value !== undefined && (STRICT.test(line) || PATHISH.test(value))) {
      bad.add(line.trim())
      continue
    }
    // 감싸지 않은 값은 줄 끝까지가 한 경로다. 그 안의 경로를 또 읽지 않는다
    if (path && value!.trim() === path) continue
    const near: Near = NAMED.test(line) ? "named" : section ? "section" : HINTED.test(line) ? "hinted" : "other"
    // 링크의 글자(`[글자](경로)`)는 경로가 아니다
    for (const m of line.replace(/\[[^\]]*\]\(/g, "(").matchAll(MD_FILE)) {
      const file = m.slice(1).find((x) => x !== undefined)!
      if (isAbsolute(file)) maybe.push({ path: full(file), near })
      else if ((near === "named" || near === "section") && !/^\/\/|:\/\//.test(file)) bad.add(line.trim())
    }
  }
  return { paths: [...paths], bad: [...bad], maybe: maybe.filter((m) => !paths.has(m.path)) }
}

// 두 낱말이 글자 몇 개를 넣고 빼고 바꾸거나 이웃한 둘을 맞바꾸면 같아지는지 센다
function typos(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_x, j) => (i && j ? 0 : i + j)))
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
    }
  return d[a.length][b.length]
}

// 설정의 항목 이름이거나 그 오타로 보이는지
const isField = (key: string): boolean => key.startsWith("host") || Object.keys(TOP).some((name) => typos(key, name) <= (name.length < 8 ? 1 : 2))

// 이 글이 서버 설정인지, 적힌 자리에 맞춰 본다. 항목 이름만 보므로 JSON 이 깨져 있어도 안다
export function looksLikeConfig(text: string, near: Near): boolean {
  const keys = [...text.matchAll(/"([^"\n]+)"\s*:/g)].map((m) => m[1].toLowerCase())
  if (near === "other") {
    const rest = keys.filter((k) => k !== "host")
    return keys.length > rest.length && (!rest.length || rest.some(isField))
  }
  return !text.trim() || keys.some(isField) || /^\s*(?:host|aliases)\s*[:=]/im.test(text)
}

// 본문이 가리키는 설정 파일과, 절대 경로를 읽지 못한 줄
export function configFiles(text: string, home: string): { paths: string[]; bad: string[] } {
  const { paths, bad, maybe } = pointers(text, home)
  const isConfig = ({ path, near }: Pointers["maybe"][number]): boolean => {
    if (near === "named") return true
    try {
      return looksLikeConfig(readFileSync(path, "utf8"), near)
    } catch {
      return near !== "other"
    }
  }
  return { paths: [...new Set([...paths, ...maybe.filter(isConfig).map((m) => m.path)])], bad }
}
