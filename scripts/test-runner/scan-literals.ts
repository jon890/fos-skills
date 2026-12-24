// 테스트 소스의 문자열 리터럴을 차례로 낸다. check-subcommand-tests.ts 와 check-no-process-tests.ts 가 함께 쓴다.
// TypeScript 로 파싱하지 않는 근사치다. 주석과 정규식 리터럴은 건너뛰고, `${}` 가 든 템플릿은 값이 정해지지 않아 내지 않는다.

export type Literal = { value: string; start: number; end: number }

// `/` 앞에 이 글자나 낱말이 오면 나눗셈이 아니라 정규식 리터럴의 시작이다. test-select.ts 의 extractRefs 와 같은 기준이다
const REGEX_AFTER_CHAR = new Set("(,=:[!&|?{};+-*%<>~^")
const REGEX_AFTER_WORD = /(?:^|[^\w$])(?:return|typeof|case|in|of|void|yield|await|delete|throw|new|else|do)$/

// 위치 i 의 `/` 가 정규식 리터럴을 여는지. prev 는 주석과 공백이 아닌 앞 글자다(문자열 뒤면 따옴표, 맨 앞이면 빈 글자)
function opensRegex(source: string, i: number, prev: string): boolean {
  if (prev === "" || REGEX_AFTER_CHAR.has(prev)) return true
  return /[\w$]/.test(prev) && REGEX_AFTER_WORD.test(source.slice(Math.max(0, i - 12), i).trimEnd())
}

// 정규식 리터럴 본문을 건너뛴 다음 위치. 문자 클래스 안의 `/` 와 이스케이프는 끝으로 보지 않는다.
// 줄이 끝날 때까지 닫히지 않으면 정규식이 아니었던 것으로 보고 `/` 다음 글자부터 다시 읽는다
function skipRegex(source: string, i: number): number {
  let j = i + 1
  let inClass = false
  while (j < source.length && source[j] !== "\n") {
    const c = source[j]
    if (c === "\\") j++
    else if (c === "[") inClass = true
    else if (c === "]") inClass = false
    else if (c === "/" && !inClass) {
      j++
      while (j < source.length && /[a-z]/.test(source[j])) j++
      return j
    }
    j++
  }
  return i + 1
}

// 주석을 같은 길이의 공백으로 바꾼다. 줄과 위치는 그대로다
export function blankComments(source: string): string {
  const comments: { start: number; end: number }[] = []
  scanLiterals(source, comments)
  let out = ""
  let at = 0
  for (const { start, end } of comments) {
    out += source.slice(at, start) + source.slice(start, end).replace(/[^\n]/g, " ")
    at = end
  }
  return out + source.slice(at)
}

// 템플릿 식 안의 리터럴은 코드로 읽는다. comments 를 주면 주석의 위치를 담는다
export function scanLiterals(source: string, comments: { start: number; end: number }[] = []): Literal[] {
  const out: Literal[] = []
  // 템플릿 식 안의 중괄호 깊이. 0 이 되면 템플릿 본문으로 돌아간다
  const templates: number[] = []
  let i = 0
  // 주석과 공백이 아닌 마지막 글자. 정규식과 나눗셈을 가린다
  let prev = ""
  const template = (from: number): number => {
    // from 은 템플릿 본문의 첫 글자. 끝 백틱 다음이나 `${` 다음 위치를 낸다
    let j = from
    while (j < source.length) {
      const c = source[j]
      if (c === "\\") j += 2
      else if (c === "`") return j + 1
      else if (c === "$" && source[j + 1] === "{") {
        templates.push(0)
        return j + 2
      } else j++
    }
    return j
  }
  while (i < source.length) {
    const c = source[i]
    if (c === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i)
      const end = nl < 0 ? source.length : nl
      comments.push({ start: i, end })
      i = end
    } else if (c === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2)
      const end = close < 0 ? source.length : close + 2
      comments.push({ start: i, end })
      i = end
    } else if (c === "/" && opensRegex(source, i, prev)) {
      i = skipRegex(source, i)
      prev = "/"
    } else if (c === "'" || c === '"') {
      let j = i + 1
      while (j < source.length && source[j] !== c && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1
      out.push({ value: source.slice(i + 1, j), start: i, end: j + 1 })
      i = j + 1
      prev = c
    } else if (c === "`") {
      const before = templates.length
      const next = template(i + 1)
      if (templates.length === before) {
        out.push({ value: source.slice(i + 1, next - 1), start: i, end: next })
        prev = "`"
      } else prev = "{"
      i = next
    } else if (templates.length > 0 && c === "{") {
      templates[templates.length - 1]++
      prev = c
      i++
    } else if (templates.length > 0 && c === "}") {
      if (templates[templates.length - 1] === 0) {
        templates.pop()
        const before = templates.length
        i = template(i + 1)
        // 템플릿이 끝났으면 값 뒤, 다음 `${` 로 들어갔으면 식의 처음이다
        prev = templates.length > before ? "{" : "`"
      } else {
        templates[templates.length - 1]--
        prev = c
        i++
      }
    } else {
      if (!/\s/.test(c)) prev = c
      i++
    }
  }
  return out
}
