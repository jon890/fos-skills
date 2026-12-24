// 이 폴더의 명령이 함께 쓰는 출력, 표준 입력, 자식 실행, 진입 판정. 본문은 kit 에 있고 여기서는 표준 입력을 글자로 푼다.
// 테스트는 useIo 로 출력, 표준 입력, 자식 실행을 바꿔 끼워 프로세스 없이 main 을 부른다.

import { readStdinBytes } from "./kit/io.ts"
import { normalizeNewlines, pyDecode, pyReadText } from "./kit/py.ts"

export { spawnSync, useIo, write } from "./kit/io.ts"
export { isMain } from "./kit/is-main.ts"

// sys.stdin.read(). POSIX 의 표준 입력은 줄바꿈을 바꾸지 않는다(파일을 읽는 read_text 와 다르다). UTF-8 이 아니면 던진다
export function readStdin(): string {
  return pyDecode(readStdinBytes())
}

// 문서 맨 앞의 BOM 하나를 뗀다. 남겨 두면 첫 줄의 `---` 나 `|` 를 알아보지 못한다. 줄 수는 그대로다
const withoutBom = (text: string): string => (text.startsWith("\ufeff") ? text.slice(1) : text)

// 검사할 문서의 바이트를 글자로 푼다. UTF-8 이 아니면 던진다
export function decodeDocument(data: Buffer): string {
  return withoutBom(normalizeNewlines(pyDecode(data)))
}

export function readDocument(path: string): string {
  return withoutBom(pyReadText(path))
}
