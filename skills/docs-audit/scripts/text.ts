// 명령들이 함께 쓰는 Python 꼴 문자열 함수와 출력, 표준 입력, 자식 실행, 진입 판정.
// Python 의 str.splitlines, str.strip, 정규식 \s 와 같은 글자를 공백과 줄 끝으로 본다(JS 의 \s 와 \x1c~\x1f, \x85, \ufeff 가 다르다).
// 테스트는 useIo 로 출력, 표준 입력, 자식 실행을 바꿔 끼워 프로세스 없이 main 을 부른다. 바꾸지 않으면 실제 fd 와 실제 프로세스를 쓴다.

import { readStdinBytes } from "./kit/io.ts"

export { spawnSync, useIo, write } from "./kit/io.ts"
export { isMain } from "./kit/is-main.ts"

// 표준 입력 전체를 UTF-8 로 읽는다. 잘못된 바이트는 U+FFFD 로 바꾼다
export function readStdin(): string {
  return readStdinBytes().toString("utf8")
}

// str 정규식의 \s 와 str.isspace 가 공백으로 보는 글자의 클래스
export const SPACE = "[\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]"
const STRIP = new RegExp(`^${SPACE}+|${SPACE}+$`, "g")
const RSTRIP = new RegExp(`${SPACE}+$`)

export const strip = (text: string) => text.replace(STRIP, "")
export const rstrip = (text: string) => text.replace(RSTRIP, "")

// str.splitlines(). \n, \r\n, \r 말고도 \v, \f, \x1c, \x1d, \x1e, \x85, \u2028, \u2029 에서 나누고, 끝이 줄바꿈이면 빈 줄을 더하지 않는다
export function splitLines(text: string): string[] {
  const parts = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
  if (parts.at(-1) === "") parts.pop()
  return parts
}
