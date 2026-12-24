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
