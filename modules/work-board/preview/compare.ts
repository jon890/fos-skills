// 글자는 그대로 전달한다. 화면에서는 각 영역을 textContent로만 표시한다.
export type Comparison =
  | { canApprove: false; reason: string }
  | { canApprove: true; kind: "new"; after: string }
  | { canApprove: true; kind: "explicit" | "revision"; before: string; after: string; context?: string }

export const blocked = (reason: string): Comparison => ({ canApprove: false, reason })

// 생성기마다 본문을 담는 위치가 정해져 있다. HTML이나 옆 파일로 본문을 추측하지 않는다.
export function embeddedBody(html: string): string | null {
  const head = html.indexOf("</head>")
  if (head < 0 || !html.slice(0, head).includes('<meta name="generator" content="content-preview">')) return null
  const slots = [...html.matchAll(/<script type="text\/markdown" id="src">|<script type="text\/plain" id="md">/g)]
  if (slots.length !== 1 || slots[0].index < head) return null
  const start = slots[0].index + slots[0][0].length
  const end = html.indexOf("</script>", start)
  if (end < 0) return null
  const body = html.slice(start, end)
  return slots[0][0].includes('"md"') ? body.replace(/^\r?\n/, "").replace(/\r?\n$/, "") : body
}

// 코드 예시 안의 제목은 구분선이 아니다.
function sections(text: string) {
  const headers: { label: string; side: string; start: number; end: number }[] = []
  let fence = ""
  for (const line of text.matchAll(/^.*$/gm)) {
    const marker = /^ {0,3}(\x60{3,}|~{3,})/.exec(line[0])?.[1]
    if (fence) {
      if (marker?.startsWith(fence) && line[0].trim() === marker) fence = ""
      continue
    }
    if (marker) fence = marker
    const end = line.index + line[0].length
    const atx = /^ {0,3}#{1,6}[ \t]+(변경|수정)[ \t]*(전|후)(?:[ \t]+#+)?[ \t]*$/.exec(line[0])
    if (atx) {
      headers.push({ label: atx[1], side: atx[2], start: line.index, end })
      continue
    }
    const title = /^ {0,3}(변경|수정)[ \t]*(전|후)[ \t]*$/.exec(line[0])
    if (!title) continue
    const underline = /^\r?\n {0,3}(?:=+|-+)[ \t]*(?=\r?\n|$)/.exec(text.slice(end))
    if (underline) headers.push({ label: title[1], side: title[2], start: line.index, end: end + underline[0].length })
  }
  return headers
}

export function comparePreview(text: string, previous: () => string | null | undefined): Comparison {
  if (!text.trim()) return blocked("시안 원문이 비어 있어요")
  const headers = sections(text)
  if (headers.length) {
    const [a, b] = headers
    if (headers.length !== 2 || a.side !== "전" || b.side !== "후" || a.label !== b.label) return blocked("변경 전후를 구분할 수 없어요")
    const before = text
      .slice(a.end, b.start)
      .replace(/^\r?\n/, "")
      .replace(/\r?\n$/, "")
    const after = text.slice(b.end).replace(/^\r?\n/, "")
    if (!before.trim() || !after.trim()) return blocked("변경 전후 원문이 빠졌어요")
    return { canApprove: true, kind: "explicit", before, after, ...(a.start ? { context: text.slice(0, a.start) } : {}) }
  }
  const before = previous()
  if (before === undefined) return { canApprove: true, kind: "new", after: text }
  if (!before?.trim()) return blocked("직전 시안 원문을 확인할 수 없어요")
  return { canApprove: true, kind: "revision", before, after: text }
}
