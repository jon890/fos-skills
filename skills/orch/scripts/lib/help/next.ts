// 사람이나 에이전트가 이어서 할 일이 있는 출력 줄에 `다음: <할 일>` 을 붙인다.
// 판정 낱말과 자리(줄의 앞부분)는 그대로 두고 끝에만 붙인다. 줄을 다시 읽는 쪽은 splitNext 로 떼어 내고 읽은 뒤 withNext 로 되붙인다.
const MARK = " 다음: "

// [줄에 맞출 정규식, 할 일]. 할 일이 함수면 맞은 결과로 만든다
export type NextRule = [RegExp, string | ((m: RegExpExecArray) => string)]

export function splitNext(line: string): { head: string; action: string | null } {
  const at = line.indexOf(MARK)
  return at < 0 ? { head: line, action: null } : { head: line.slice(0, at).replace(/\.$/, ""), action: line.slice(at + MARK.length) }
}

export function withNext(line: string, action: string | null): string {
  if (action === null) return line
  const head = line.replace(/\.$/, "")
  // 판정 낱말 하나뿐인 줄과 주소로 끝나는 줄에는 마침표를 붙이지 않는다. 낱말이나 주소가 달라진다
  return `${head}${/\s/.test(head) && !/https?:\/\/\S+$/.test(head) ? "." : ""}${MARK}${action}`
}

// 처음 맞는 규칙의 할 일. 없거나 이미 `다음:` 이 있으면 null 이다
export function nextAction(line: string, rules: NextRule[]): string | null {
  if (line.includes(MARK)) return null
  for (const [pattern, action] of rules) {
    const m = pattern.exec(line)
    if (m) return typeof action === "string" ? action : action(m)
  }
  return null
}
