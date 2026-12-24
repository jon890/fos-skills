// 마크다운의 코드 블록(``` 나 ~~~)을 줄 단위로 가른다.
//
// 여는 줄과 닫는 줄은 CommonMark 를 따른다. 닫는 줄은 여는 줄과 같은 글자로 그 길이 이상이고 뒤에 글이 없어야 한다. 그래서 ~~~ 블록 안의 ``` 나
// ```` 블록 안의 ``` 는 블록을 닫지 않는다. 백틱 블록의 여는 줄은 언어 이름 자리에 백틱이 없어야 한다(한 줄짜리 ```코드``` 는 블록이 아니다).
// CommonMark 와 다르게 들여쓰기 깊이를 보지 않는다. 목록 안에 들여 쓴 블록도 블록으로 읽으려는 것이다.
// `1. ```sh` 처럼 목록 표시와 같은 줄에서 여는 블록도 읽는다. 닫는 줄에는 목록 표시가 올 수 없다.
// 닫지 않은 블록은 글의 끝까지다. 4칸 들여쓰기 코드와 인용문, HTML 주석은 다루지 않는다.
// 줄은 부르는 쪽이 나눈다. 줄 끝에 \r 이 남아 있어도 된다.

// text 블록 밖, open 여는 줄, code 블록 안, close 닫는 줄
export type LineKind = "text" | "open" | "code" | "close"

const MARK = /^\s*(`{3,}|~{3,})(.*)$/su
// 목록 표시 뒤의 빈칸이 다섯 칸 이상이면 들여쓰기 코드라 여는 줄이 아니다
const LISTED_MARK = /^\s*(?:(?:[-*+]|\d{1,9}[.)])[ \t]{1,4})*(`{3,}|~{3,})(.*)$/su

export function lineKinds(lines: readonly string[]): LineKind[] {
  let fence = ""
  return lines.map((line) => {
    const [, mark, rest] = (fence ? MARK : LISTED_MARK).exec(line) ?? []
    if (fence) {
      if (mark === undefined || mark[0] !== fence[0] || mark.length < fence.length || rest.trim() !== "") return "code"
      fence = ""
      return "close"
    }
    if (mark === undefined || (mark[0] === "`" && rest.includes("`"))) return "text"
    fence = mark
    return "open"
  })
}

// 코드 블록과 그 표시 줄을 빈 줄로 바꾼다. 줄 번호는 그대로다
export function blankCode(lines: readonly string[]): string[] {
  const kinds = lineKinds(lines)
  return lines.map((line, at) => (kinds[at] === "text" ? line : ""))
}

// 코드 블록과 그 표시 줄을 뺀 줄
export function withoutCode(lines: readonly string[]): string[] {
  const kinds = lineKinds(lines)
  return lines.filter((_, at) => kinds[at] === "text")
}
