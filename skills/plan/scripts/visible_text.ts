// 문서와 설정에서 읽지 않는 글(HTML 주석, 코드 블록)을 비운다. 줄 수는 그대로라 줄 번호가 바뀌지 않는다.
// check_feature.ts, spec_history.ts, verify_task.ts, adr-docs.ts, overlay_paths.ts, overlay_values.ts 가 불러 쓴다. 단독 실행 명령은 없다.

// 여는 펜스. 목록 안에 4칸 넘게 들여 쓴 펜스도 펜스로 본다. 목록 표시(`1. `)나 인용 표시(`> `)와 같은 줄에서도 연다.
// 백틱 펜스의 뒤에 백틱이 또 있으면 펜스가 아니라 코드 스팬이다.
const FENCE = /^((?:\s*(?:>|(?:[-*+]|\d+[.)])(?=\s)))*)\s*(`{3,}(?!.*`)|~{3,})/
const FENCE_END = /^\s*(`{3,}|~{3,})\s*$/
const QUOTE = /^(?:\s*>)+/

// 탭을 4칸 자리까지 늘려 센 칸 수
const columns = (text: string) => [...text].reduce((at, char) => (char === "\t" ? at + 4 - (at % 4) : at + 1), 0)

// 줄을 차례로 받아 코드 블록의 줄인지 낸다. 여는 줄이면 "open", 그 안과 닫는 줄이면 "inside", 밖이면 null 이다.
// canOpen 이 false 면 그 줄에서 새로 열지 않는다
export function fenceReader(): (line: string, canOpen?: boolean) => "open" | "inside" | null {
  let fence: { token: string; quoted: boolean; indent: number } | null = null
  return (line, canOpen = true) => {
    // 인용이나 목록 항목이 끝나면 그 안에서 연 펜스도 끝난다
    if (fence?.quoted && !QUOTE.test(line)) fence = null
    if (fence && line.trim() !== "" && columns(/^\s*/.exec(line)![0]) < fence.indent) fence = null
    if (fence) {
      const token = FENCE_END.exec(fence.quoted ? line.replace(QUOTE, "") : line)?.[1]
      if (token && token[0] === fence.token[0] && token.length >= fence.token.length) fence = null
      return "inside"
    }
    const open = canOpen ? FENCE.exec(line) : null
    if (!open) return null
    const quoted = open[1].includes(">")
    fence = { token: open[2], quoted, indent: open[1] !== "" && !quoted ? columns(open[0].slice(0, -open[2].length)) : 0 }
    return "open"
  }
}

type VisibleLine = { text: string; code: boolean; commentOnly: boolean }

function visibleLines(text: string): VisibleLine[] {
  const fence = fenceReader()
  const lines = text.split("\n")
  const lastEnd = lines.findLastIndex((line) => line.includes("-->"))
  let inComment = false
  return lines.map((line, index) => {
    if (!inComment && fence(line)) return { text: line, code: true, commentOnly: false }
    let out = ""
    let commented = inComment
    let at = 0
    while (at < line.length) {
      if (inComment) {
        const end = line.indexOf("-->", at)
        if (end < 0) break
        inComment = false
        at = end + 3
        continue
      }
      // 코드 스팬은 여는 백틱과 같은 개수의 백틱에서 끝난다. 그 안의 `<!--` 는 주석이 아니다
      const ticks = /^`+/.exec(line.slice(at))?.[0]
      if (ticks) {
        const close = [...line.slice(at + ticks.length).matchAll(/`+/g)].find(([run]) => run === ticks)
        const span = close ? line.slice(at, at + ticks.length + close.index + ticks.length) : ticks
        out += span
        at += span.length
        continue
      }
      // 닫지 않은 주석은 주석으로 보지 않는다. 그 뒤의 글을 모두 잃는다
      if (line.startsWith("<!--", at) && (line.includes("-->", at + 4) || index < lastEnd)) {
        inComment = commented = true
        at += 4
        continue
      }
      out += line[at++]
    }
    return { text: out, code: false, commentOnly: commented && out.trim() === "" }
  })
}

export function withoutComments(text: string): string {
  return visibleLines(text)
    .map((line) => line.text)
    .join("\n")
}

// 주석만 든 줄은 빈 줄로 남기지 않고 뺀다. 빈 줄이 문단을 끊는 자리에서 쓴다. 줄 번호는 달라진다
export function withoutCommentLines(text: string): string {
  return visibleLines(text)
    .filter((line) => !line.commentOnly)
    .map((line) => line.text)
    .join("\n")
}

// 주석과 코드 블록을 뺀 글. 설정 표처럼 본문에 적은 것만 읽을 때 쓴다
export function bodyText(text: string): string {
  return visibleLines(text)
    .map((line) => (line.code ? "" : line.text))
    .join("\n")
}
