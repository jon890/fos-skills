// 문서와 설정에서 읽지 않는 글(HTML 주석, 코드 블록)을 비운다. 줄 수는 그대로라 줄 번호가 바뀌지 않는다.
// check_feature.ts, spec_history.ts, verify_task.ts, overlay_paths.ts, overlay_values.ts 가 불러 쓴다. 단독 실행 명령은 없다.

// 코드 블록이나 인라인 코드 안의 `<!--` 는 주석이 아니다
const COMMENT = /(^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\2|`[^`\n]*`)|<!--[\s\S]*?-->/gm

export function withoutComments(text: string): string {
  return text.replace(COMMENT, (all, code) => (code ? all : all.replace(/[^\n]/g, "")))
}

// 정보 문자열에 백틱이 있으면 코드 블록이 아니라 줄 처음의 인라인 코드다
const FENCE_OPEN = /^\s*(`{3,}(?!.*`)|~{3,})/
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/

// 주석과 코드 블록을 뺀 글. 설정 표처럼 본문에 적은 것만 읽을 때 쓴다
export function bodyText(text: string): string {
  let fence: string | null = null
  return withoutComments(text)
    .split("\n")
    .map((line) => {
      if (fence === null) {
        fence = FENCE_OPEN.exec(line)?.[1] ?? null
        return fence === null ? line : ""
      }
      const close = FENCE_CLOSE.exec(line)?.[1]
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null
      return ""
    })
    .join("\n")
}
