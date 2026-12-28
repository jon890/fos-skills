// 모델이 쓴 글을 GitHub 댓글의 글로 바꾼다. 글이 접는 칸이나 숨은 기록을 깨지 못하게 자리마다 이스케이프한다.

type Block = { code: boolean; text: string }

/** 여러 줄로 쓰는 글. 코드 밖의 HTML 은 글자로 보이게 한다. 코드 안은 GitHub 가 사람을 부르지 않아 그대로 둔다. */
export function plain(text: string): string {
  return blocks(text)
    .map((block) => (block.code ? inert(block.text) : prose(block.text)))
    .join("\n")
}

// 코드 블록으로 받는 모양. 3칸 이내로 들여 쓴 줄과 목록 표시 하나 바로 뒤뿐이다.
// 백틱 뒤의 설명에 백틱이 있으면 블록이 아니라 줄 안의 코드다.
const OPENING = /^( {0,3}(?:(?:[-*+]|\d{1,9}[.)]) {1,3})?)(`{3,}(?=[^`]*$)|~{3,})(.*)$/

/**
 * 글과 코드 블록을 나누고, 코드 블록은 줄 머리에서 열고 꼭 닫는 모양으로 다시 쓴다.
 * 아는 모양만 블록으로 받고 나머지 표시는 글자로 바꾼다. 그래서 우리가 연 것 말고는 블록이 열리지 않는다.
 * 모델의 표시를 그대로 두면 GitHub 가 우리와 다르게 짝지을 때 댓글의 나머지가 모두 코드가 된다.
 */
function blocks(text: string): Block[] {
  const found: Block[] = []
  const lines = text.trim().split(/\r?\n/)
  let words: string[] = []
  const flush = () => {
    if (words.length > 0) found.push({ code: false, text: words.join("\n") })
    words = []
  }
  for (let at = 0; at < lines.length; at++) {
    const [, before, fence, info] = OPENING.exec(lines[at]) ?? []
    if (!fence) {
      words.push(literal(lines[at]))
      continue
    }
    flush()
    const code: string[] = []
    while (++at < lines.length) {
      const [, gap, end] = /^( *)(`{3,}|~{3,})[ \t]*$/.exec(lines[at]) ?? []
      if (end?.startsWith(fence) && Math.abs(gap.length - before.length) <= 3) break
      // 목록 안에 있던 블록은 여는 자리만큼의 들여쓰기를 뺀다.
      const spaces = /^ */.exec(lines[at])![0].length
      code.push(lines[at].slice(Math.min(spaces, before.length)))
    }
    // 내용에 든 백틱보다 길게 써서 내용이 블록을 닫지 못하게 한다.
    const runs = code.join("\n").match(/`+/g) ?? []
    const mark = "`".repeat(Math.max(3, ...runs.map((run) => run.length + 1)))
    const name = info.replaceAll("`", "").trim()
    found.push({
      code: true,
      text: [`${mark}${name}`, ...code, mark].join("\n"),
    })
  }
  flush()
  return found
}

// 한 줄 안의 코드. literal 을 거친 줄에는 짝이 맞는 것만 남는다.
const SPAN = /(``[^`\n]+``|`[^`\n]+`)/

/**
 * 블록이 아닌 줄의 백틱과 물결을 정리한다. 길이가 같은 한두 개짜리 백틱이 짝수로 있을 때만 줄 안의 코드로 남긴다.
 * 그 밖의 백틱과 세 개 이상의 물결은 숫자 엔티티로 바꿔 글자로만 보이게 한다.
 */
function literal(line: string): string {
  const asText = (marks: string) => Array.from(marks, (char) => `&#${char.charCodeAt(0)};`).join("")
  const runs = line.match(/`+/g) ?? []
  const paired = runs.length % 2 === 0 && runs.every((run) => run.length <= 2 && run === runs[0]) && !line.includes("\\`")
  if (!paired) return line.replace(/\\*`+|~{3,}/g, asText)
  // GitHub 는 코드 안의 엔티티를 풀지 않으므로 코드 밖의 물결만 바꾼다.
  return line
    .split(SPAN)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/~{3,}/g, asText)))
    .join("")
}

function prose(text: string): string {
  return text
    .split(SPAN)
    .map((part, index) => (index % 2 === 1 ? inert(part) : unmention(part).replace(/<(?=[a-z/!?])/gi, "&lt;")))
    .join("")
}

/** GitHub 가 우리와 다르게 짝지은 코드 안에서도 접는 태그나 숨은 기록으로 읽히지 않게 한다. 보이는 글자는 같다. */
function inert(code: string): string {
  return code.replace(/<(?=\/?(?:details|summary)\b|!--)/gi, "<\u200b")
}

/** 한 줄로 쓰는 글. `<summary>`, 링크 글, 목록, 지적 제목에 함께 쓴다. 서식 가운데 백틱 코드만 살린다. */
export function inline(text: string): string {
  return (
    oneLine(text)
      // 길이가 같은 백틱끼리 짝지은 것만 코드다. 세 칸마다 글, 백틱, 코드가 온다.
      .split(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/)
      .map((part, index) => {
        if (index % 3 === 1) return ""
        return index % 3 === 2 ? `<code>${entities(part)}</code>` : entities(unmention(part))
      })
      .join("")
  )
}

/** 접는 칸. 제목은 HTML 로 읽히므로 inline 을 거친 글만 준다. */
export function folded(title: string, content: string): string {
  return `<details>\n<summary>${title}</summary>\n\n${content}\n\n</details>`
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function unmention(text: string): string {
  return text.replace(/@(?=[A-Za-z0-9])/g, "@\u200b")
}

/** 숫자 엔티티는 글자로만 보이고 Markdown 이나 HTML 의 문법이 되지 못한다. */
function entities(text: string): string {
  return text.replace(/[&<>"'|[\]*_~`\\$]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char] ?? `&#${char.charCodeAt(0)};`)
}
