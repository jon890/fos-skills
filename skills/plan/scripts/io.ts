// 이 폴더의 명령이 함께 쓰는 출력, 표준 입력, 자식 실행, 진입 판정. 본문은 kit 에 있고 여기서는 표준 입력과 자식 출력을 글자로 풀고 Python 꼴 오류를 만든다.
// 테스트는 useIo 로 출력, 표준 입력, 자식 실행을 바꿔 끼워 프로세스 없이 main 을 부른다.

import { readStdinBytes, returncode, spawnSync } from "./kit/io.ts"
import { normalizeNewlines, pyDecode, pyReadText } from "./kit/py.ts"

export { returncode, spawnSync, useIo, write } from "./kit/io.ts"
export { isMain } from "./kit/is-main.ts"

// sys.stdin.read(). POSIX 의 표준 입력은 줄바꿈을 바꾸지 않는다(파일을 읽는 read_text 와 다르다). UTF-8 이 아니면 던진다
export function readStdin(): string {
  return pyDecode(readStdinBytes())
}

export type Captured = { code: number; stdout: string; stderr: string }

// subprocess.run(capture_output=True, text=True) 와 같다. stdout 과 stderr 를 줄바꿈을 \n 으로 바꿔 읽는다.
// 실행 파일을 띄우지 못하면 던진다. 신호로 끝난 자식은 0 이 아닌 코드로 센다
export function capture(argv: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Captured {
  const done = spawnSync(argv[0], argv.slice(1), { cwd: opts.cwd, env: opts.env, stdio: ["inherit", "pipe", "pipe"], maxBuffer: 1 << 30 })
  if (done.error) throw done.error
  return {
    code: returncode(done),
    stdout: normalizeNewlines(pyDecode(done.stdout)),
    stderr: normalizeNewlines(pyDecode(done.stderr)),
  }
}

// 명령을 돌리지 못한 경우를 가리는 오류. 부르는 쪽이 「검사를 실행하지 못했다」 로 알리고 2 로 끝낸다
export class ValueError extends Error {}

const ERRNO: Record<string, [number, string]> = {
  ENOENT: [2, "No such file or directory"],
  EACCES: [13, "Permission denied"],
  ENOTDIR: [20, "Not a directory"],
  EISDIR: [21, "Is a directory"],
  EEXIST: [17, "File exists"],
  ELOOP: [40, "Too many levels of symbolic links"],
}

// Python OSError 의 문구. 파일 이름을 따옴표로 둘러 붙인다
export function osErrorText(error: NodeJS.ErrnoException, path?: string): string {
  const known = error.code ? ERRNO[error.code] : undefined
  if (!known) return error.message
  const target = path ?? error.path
  return `[Errno ${known[0]}] ${known[1]}${target ? `: '${target}'` : ""}`
}

// Path.read_text(encoding="utf-8"). 줄바꿈을 \n 으로 바꾸고 UTF-8 이 아니면 던진다. 파일 오류의 문구는 Python OSError 를 따른다
export function readTextFile(path: string): string {
  try {
    return pyReadText(path)
  } catch (error) {
    const failure = error as NodeJS.ErrnoException
    if (typeof failure?.code === "string" && failure.code in ERRNO) failure.message = osErrorText(failure, path)
    throw error
  }
}

// OSError 와 ValueError(JSON 해석, UTF-8 해석 포함)에 해당하는 오류인가. 그 밖의 오류는 프로그램 결함이라 그대로 던진다
export function isExpected(error: unknown): error is Error {
  if (error instanceof ValueError || error instanceof SyntaxError) return true
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  return typeof code === "string" && (code in ERRNO || code === "ERR_ENCODING_INVALID_ENCODED_DATA" || code.startsWith("E"))
}

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 }

// git 이 줄 단위 출력에서 따옴표로 감싼 경로를 원래 경로로 푼다(core.quotePath). 감싸지 않은 줄은 그대로다
export function gitPath(line: string): string {
  if (line.length < 2 || !line.startsWith('"') || !line.endsWith('"')) return line
  const bytes: Buffer[] = []
  for (const part of line.slice(1, -1).match(/\\[0-7]{3}|\\[abtnvfr"\\]|[^\\]+|\\/g) ?? []) {
    if (/^\\[0-7]{3}$/.test(part)) bytes.push(Buffer.from([parseInt(part.slice(1), 8)]))
    else if (part.length === 2 && part[0] === "\\") bytes.push(Buffer.from([C_ESCAPES[part[1]]]))
    else bytes.push(Buffer.from(part, "utf8"))
  }
  return Buffer.concat(bytes).toString("utf8")
}

// 아래는 문서와 설정에서 읽지 않는 글(HTML 주석, 코드 블록)을 비운다. 줄 수는 그대로라 줄 번호가 바뀌지 않는다.
// 커밋 훅에 몇 파일만 복사해 쓰는 곳이 있어 overlay_paths.ts 와 overlay_values.ts 가 새 파일을 import 하지 않게 여기에 둔다.

// 여는 펜스. 목록 안에 4칸 넘게 들여 쓴 펜스도 펜스로 본다. 목록 표시(`1. `)나 인용 표시(`> `)와 같은 줄에서도 연다.
// 백틱 펜스의 뒤에 백틱이 또 있으면 펜스가 아니라 코드 스팬이다.
const FENCE = /^((?:\s*(?:>|(?:[-*+]|\d+[.)])(?=\s)))*)\s*(`{3,}(?!.*`)|~{3,})/
const FENCE_END = /^\s*(`{3,}|~{3,})\s*$/
const QUOTE = /^(?:\s*>)+/

// 탭을 4칸 자리까지 늘려 센 칸 수
const columns = (text: string) => [...text].reduce((at, char) => (char === "\t" ? at + 4 - (at % 4) : at + 1), 0)

// 줄을 차례로 받아 코드 블록의 줄인지 낸다. 여는 줄이면 "open", 그 안과 닫는 줄이면 "inside", 밖이면 null 이다.
// canOpen 이 false 면 그 줄에서 새로 열지 않는다
export function fenceReader(): (line: string, canOpen?: boolean) => "open" | "inside" | null {
  let fence: { token: string; quoted: boolean; indent: number } | null = null
  return (line, canOpen = true) => {
    // 인용이나 목록 항목이 끝나면 그 안에서 연 펜스도 끝난다
    if (fence?.quoted && !QUOTE.test(line)) fence = null
    if (fence && line.trim() !== "" && columns(/^\s*/.exec(line)![0]) < fence.indent) fence = null
    if (fence) {
      const token = FENCE_END.exec(fence.quoted ? line.replace(QUOTE, "") : line)?.[1]
      if (token && token[0] === fence.token[0] && token.length >= fence.token.length) fence = null
      return "inside"
    }
    const open = canOpen ? FENCE.exec(line) : null
    if (!open) return null
    const quoted = open[1].includes(">")
    fence = { token: open[2], quoted, indent: open[1] !== "" && !quoted ? columns(open[0].slice(0, -open[2].length)) : 0 }
    return "open"
  }
}

type VisibleLine = { text: string; code: boolean; commentOnly: boolean }

function visibleLines(text: string): VisibleLine[] {
  const fence = fenceReader()
  const lines = text.split("\n")
  const lastEnd = lines.findLastIndex((line) => line.includes("-->"))
  let inComment = false
  return lines.map((line, index) => {
    if (!inComment && fence(line)) return { text: line, code: true, commentOnly: false }
    let out = ""
    let commented = inComment
    let at = 0
    while (at < line.length) {
      if (inComment) {
        const end = line.indexOf("-->", at)
        if (end < 0) break
        inComment = false
        at = end + 3
        continue
      }
      // 코드 스팬은 여는 백틱과 같은 개수의 백틱에서 끝난다. 그 안의 `<!--` 는 주석이 아니다
      const ticks = /^`+/.exec(line.slice(at))?.[0]
      if (ticks) {
        const close = [...line.slice(at + ticks.length).matchAll(/`+/g)].find(([run]) => run === ticks)
        const span = close ? line.slice(at, at + ticks.length + close.index + ticks.length) : ticks
        out += span
        at += span.length
        continue
      }
      // 닫지 않은 주석은 주석으로 보지 않는다. 그 뒤의 글을 모두 잃는다
      if (line.startsWith("<!--", at) && (line.includes("-->", at + 4) || index < lastEnd)) {
        inComment = commented = true
        at += 4
        continue
      }
      out += line[at++]
    }
    return { text: out, code: false, commentOnly: commented && out.trim() === "" }
  })
}

export function withoutComments(text: string): string {
  return visibleLines(text)
    .map((line) => line.text)
    .join("\n")
}

// 주석만 든 줄은 빈 줄로 남기지 않고 뺀다. 빈 줄이 문단을 끊는 자리에서 쓴다. 줄 번호는 달라진다
export function withoutCommentLines(text: string): string {
  return visibleLines(text)
    .filter((line) => !line.commentOnly)
    .map((line) => line.text)
    .join("\n")
}

// 주석과 코드 블록을 뺀 글. 설정 표처럼 본문에 적은 것만 읽을 때 쓴다
export function bodyText(text: string): string {
  return visibleLines(text)
    .map((line) => (line.code ? "" : line.text))
    .join("\n")
}
