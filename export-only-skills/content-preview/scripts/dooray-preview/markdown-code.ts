// 링크 검사에서 펜스 코드 블록을 가린다. 원문의 표시 글을 읽을 수 있도록 길이와 줄바꿈을 보존한다.
const FENCE = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/u
const QUOTE = /^ {0,3}> ?/u
const LIST_ITEM = /^ {0,3}([-+*]|\d{1,9}[.)])(?: {1,4}(?=\S)| |$)/u
const HEADING_OR_BREAK = /^ {0,3}(?:#{1,6}(?: |$)|(?:\* *){3,}$|(?:- *){3,}$|(?:_ *){3,}$)/u

type Container = { kind: 'quote' } | { kind: 'list'; indent: number; marker: string }
type Fence = { line: number; delimiter: string }

function blank(text: string): string {
  return text.replace(/[^\r\n]/g, ' ')
}

function expandTabs(line: string): string {
  let extra = 0
  return line.replace(/\t/gu, (_, index: number) => {
    const width = 4 - ((index + extra) % 4)
    extra += width - 1
    return ' '.repeat(width)
  })
}

function maskContainerPrefix(line: string, width: number): string {
  let index = 0
  for (let column = 0; column < width; index++) {
    column += line[index] === '\t' ? 4 - (column % 4) : 1
  }
  return blank(line.slice(0, index)) + line.slice(index)
}

function continueContainer(line: string, container: Container): string | undefined {
  if (container.kind === 'quote') {
    const quote = QUOTE.exec(line)
    return quote ? line.slice(quote[0].length) : undefined
  }
  if (!line.trim() || line.startsWith(' '.repeat(container.indent))) return line.slice(container.indent)
}

function startContainer(line: string, paragraph: boolean, previous?: Container): { container: Container; width: number } | undefined {
  const quote = QUOTE.exec(line)
  if (quote) return { container: { kind: 'quote' }, width: quote[0].length }
  if (HEADING_OR_BREAK.test(line)) return
  const item = LIST_ITEM.exec(line)
  if (item) {
    const marker = item[1].slice(-1)
    const sibling = previous?.kind === 'list' && previous.marker === marker
    const ordered = marker === '.' || marker === ')'
    // 파싱하던 목록의 다음 항목을 제외하면, 문단을 끊는 번호 목록은 1로 시작해야 한다.
    if (paragraph && !sibling && (!line.slice(item[0].length).trim() || (ordered && Number.parseInt(item[1], 10) !== 1))) return
    const width = item[0].length
    return { container: { kind: 'list', indent: item[0].endsWith(' ') ? width : width + 1, marker }, width }
  }
}

export function* maskedBlocks(md: string): Generator<{ offset: number; text: string }> {
  const lines = md.split(/(?<=\n)|(?<=\r)(?!\n)/u)
  const containers: Container[] = []
  const blockStarts = new Set<number>()
  let fence: Fence | undefined
  let paragraph = false

  for (const [index, line] of lines.entries()) {
    const expanded = expandTabs(line).replace(/\r?\n$|\r$/u, '')
    let content = expanded
    let depth = 0
    for (const container of containers) {
      const rest = continueContainer(content, container)
      if (rest === undefined) break
      content = rest
      depth++
    }
    const previous = containers[depth]
    let next = startContainer(content, paragraph, previous)
    const lazyLine = paragraph && content.trim().length > 0 && !next && !HEADING_OR_BREAK.test(content) && !FENCE.test(content)
    if (previous && !lazyLine) {
      containers.length = depth
      fence = undefined
      blockStarts.add(index)
    }

    if (fence) {
      blockStarts.add(index)
      const end = FENCE.exec(content)
      if (end && end[1][0] === fence.delimiter[0] && end[1].length >= fence.delimiter.length && !end[2].trim()) {
        for (let row = fence.line; row <= index; row++) lines[row] = blank(lines[row])
        fence = undefined
        blockStarts.add(index + 1)
      }
      continue
    }

    if (next) blockStarts.add(index)
    while (next) {
      containers.push(next.container)
      content = content.slice(next.width)
      next = startContainer(content, false)
    }

    if (!content.trim()) {
      paragraph = false
      blockStarts.add(index + 1)
      continue
    }

    const start = FENCE.exec(content)
    if (start && (start[1][0] !== '`' || !start[2].includes('`'))) {
      fence = { line: index, delimiter: start[1] }
      paragraph = false
      blockStarts.add(index)
      // 닫는 줄이 확인될 때까지 여는 줄과 본문을 그대로 둔다.
      continue
    }
    lines[index] = maskContainerPrefix(line, expanded.length - content.length)
    paragraph = !HEADING_OR_BREAK.test(content)
    if (!paragraph) {
      blockStarts.add(index)
      blockStarts.add(index + 1)
    }
  }

  // 링크 표시 글은 같은 블록 안에서만 줄을 넘을 수 있다.
  blockStarts.add(lines.length)
  let start = 0
  let offset = 0
  for (const end of blockStarts) {
    const block = lines.slice(start, end).join('')
    if (block.length > 0) yield { offset, text: block }
    offset += block.length
    start = end
  }
}
