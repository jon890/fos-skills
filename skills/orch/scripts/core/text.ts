// Python 의 str.splitlines 가 나누는 줄 경계. 지시서의 줄을 옛 명령(spec-line, spec-lint)과 같게 나눈다. spec-lint 가 줄 번호를 셀 때도 쓴다
export const LINE_BREAK: RegExp = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/

export function taskFirstLine(text: string): { text: string; line: number } | null {
  let fence = ''
  const lines = text.split('\n').map((line) => {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (mark) {
      if (!fence) fence = mark
      else if (mark[0] === fence[0] && mark.length >= fence.length) fence = ''
      return ''
    }
    return fence ? '' : line
  })
  const at = lines.findIndex((line) => /^##\s+할 일(?:\s.*)?$/.test(line))
  if (at < 0) return null
  let index = at + 1
  while (index < lines.length && !lines[index].trim()) index++
  const raw = index < lines.length && !/^#{1,6}\s/.test(lines[index]) ? lines[index] : ''
  return {
    text: raw
      .trim()
      .replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
      .replaceAll('**', '')
      .trim(),
    line: raw ? index + 1 : at + 1,
  }
}
