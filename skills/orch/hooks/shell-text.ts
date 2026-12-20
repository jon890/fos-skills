// hook 이 Bash 명령을 볼 때 명령이 아닌 글자를 가리고, 명령 조각으로 나눈다.
//
// 커밋 메시지, heredoc 본문, 주석에 든 `cd x;`, `git push`, `--wait ... &` 는 실행되는 명령이 아니다.
// 그런 글자로 거부하면 정상 호출이 막힌다(2026-10-21 heredoc 본문의 `check --wait` 와 `&` 로 거부된 일이 있었다).
//
//     stripHeredocs  heredoc 본문과 끝 표지 줄을 지운다. 여는 줄은 남긴다
//     stripRedirects 리다이렉션의 연산자와 대상을 같은 길이의 공백으로 바꾼다. 대상 파일 이름을 인자로 읽지 않을 때 쓴다.
//                    따옴표 안은 그대로 둔다. 대상에 든 명령 치환은 공백으로 바꾸지 못한다
//     mask           따옴표 안, 주석, 리다이렉션(`2>&1`, `&>`)을 같은 길이의 다른 글자로 바꾼다.
//                    위치가 그대로라 가린 글에서 찾은 자리로 원문의 값을 읽을 수 있다
//     pieces         가린 글을 `&&`, `||`, `;`, `|`, `&`, 줄바꿈으로 나눈 { join, start, end } 목록.
//                    join 은 앞 연결자이고 첫 조각은 null 이다. 연산자 뒤 줄바꿈은 이어 쓰기라 나누지 않는다
//     commandWords   조각 하나의 원문을 따옴표를 푼 낱말로 나누고, 앞의 대입과 셸 제어문(`if`, `do`, `(` 등), `env` 같은 감싸는 명령을 뺀다.
//                    첫 낱말이 실제로 실행되는 명령이다. 변수와 명령 치환은 풀지 않고 글자 그대로 둔다
//     commandCall    commandWords 의 낱말과, 그 명령을 감싼 `env -C <폴더>`(`--chdir`)의 폴더를 바깥쪽부터 낸다
//     hookCommand    stdin 의 hook JSON 에서 Bash 명령을 읽는다. 읽지 못한 입력이나 Bash 가 아닌 도구는 null 이다.
//                    command 가 문자열이 아니면 빈 문자열이다. hook 은 null 이면 통과시킨다. 테스트는 text 로 입력을 넘긴다
//     directRun      hook 파일을 node 로 바로 띄웠는가. 테스트가 import 할 때는 false 라 main 을 부르지 않는다

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// `<<<` here-string, `$((1<<2))` 같은 시프트는 heredoc 이 아니다
const HEREDOC = /(?<![<\w])<<(?!<)-?\s*(['"]?)([A-Za-z_]\w*)\1/
// 줄 잇기(역슬래시 줄바꿈)는 지운 뒤라 `\\[^\n]` 가 이스케이프 한 글자다
export const QUOTED = /'[^']*'|"(?:\\[^\n]|[^"\\])*"/g
const COMMENT = /(?:(?<=\s)|^)#[^\n]*/gm
const REDIRECT = /\d*>&\d*-?|&>>?|<&\d*-?/g
const CONTINUED = /(&&|\|\||\|)([ \t]*\n)+/g
const OPERATOR = /&&|\|\||\|&|;|\n|\||&/g

// 앞의 세 갈래는 따옴표와 이스케이프라 그대로 둔다. 숫자는 낱말 전체가 숫자일 때만 파일 기술자다
const REDIRECTION = /'[^']*'|"(?:\\.|[^"\\])*"|\\.|(?:&>>?|(?:(?<![^\s;&|()])\d+)?(?:<<<|<<-?|<>|<&|<|>>|>\||>&|>))[ \t]*(?:[^\s;&|()<>'"\\]|\\.|'[^']*'|"(?:\\.|[^"\\])*")*/g

export type Piece = { join: string | null; start: number; end: number }

export function stripHeredocs(command: string): string {
  const out: string[] = []
  let end: string | null = null
  for (const line of command.replaceAll('\\\n', ' ').split('\n')) {
    if (end !== null) {
      if (line.trim() === end) end = null
      continue
    }
    out.push(line)
    const m = HEREDOC.exec(line)
    if (m) end = m[2]
  }
  return out.join('\n')
}

export function stripRedirects(text: string): string {
  return text.replace(REDIRECTION, (found) => (/^['"\\]/.test(found) ? found : ' '.repeat(found.length)))
}

export function mask(text: string): string {
  const blank = (s: string) => s[0] + '_'.repeat(s.length - 2) + s[s.length - 1]
  const spaces = (s: string) => ' '.repeat(s.length)
  let masked = text.replace(QUOTED, blank)
  masked = masked.replace(COMMENT, spaces)
  masked = masked.replace(REDIRECT, spaces)
  // 연산자 뒤 줄바꿈은 같은 길이의 공백으로 바꿔 한 명령으로 잇는다
  return masked.replace(CONTINUED, (all: string, op: string) => op + ' '.repeat(all.length - op.length))
}

export function pieces(masked: string): Piece[] {
  const out: Piece[] = []
  let start = 0
  let join: string | null = null
  for (const m of masked.matchAll(OPERATOR)) {
    out.push({ join, start, end: m.index })
    join = m[0]
    start = m.index + m[0].length
  }
  out.push({ join, start, end: masked.length })
  return out
}

const PREFIXES = new Set(['(', ')', '{', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', 'time', 'env', 'command', 'exec'])

// 감싸는 명령의 옵션 가운데 다음 낱말을 값으로 받는 것. 값을 실행 명령으로 읽지 않게 함께 뺀다
const PREFIX_VALUE_FLAGS: Record<string, readonly string[]> = {
  env: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'],
  exec: ['-a'],
}

export function commandCall(piece: string): { words: string[]; chdirs: string[] } {
  const chdirs: string[] = []
  const words = (piece.match(/[()]|(?:[^\s()"'\\]|\\.|"(?:\\.|[^"\\])*"|'[^']*')+/g) ?? []).map((word) =>
    word.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_, single, double) => single ?? double).replace(/\\(.)/g, '$1'),
  )
  while (words.length) {
    if (/^[A-Za-z_]\w*=/.test(words[0])) {
      words.shift()
      continue
    }
    if (!PREFIXES.has(words[0])) break
    const prefix = words.shift() ?? ''
    const valued = PREFIX_VALUE_FLAGS[prefix] ?? []
    while (words[0]?.startsWith('-')) {
      const [flag, value] = words.splice(0, valued.includes(words[0]) ? 2 : 1)
      if (prefix !== 'env') continue
      const chdir = flag === '-C' || flag === '--chdir' ? value : /^(?:--chdir=|-C)(.+)$/.exec(flag)?.[1]
      if (chdir) chdirs.push(chdir)
    }
  }
  return { words, chdirs }
}

export function commandWords(piece: string): string[] {
  return commandCall(piece).words
}

export function hookCommand(text?: string): string | null {
  return hookInvocation(text)?.command ?? null
}

// import.meta.main 은 Node 24.2 부터 있다. 그 전 node 에서 hook 이 아무것도 하지 않고 통과시키지 않게 경로도 비교한다
export function directRun(meta: { main?: boolean; url: string }): boolean {
  if (meta.main) return true
  const script = process.argv[1]
  try {
    return !!script && existsSync(script) && realpathSync(script) === realpathSync(fileURLToPath(meta.url))
  } catch {
    return false
  }
}

// 훅 입력(stdin 의 JSON)에서 Bash 명령과 작업 디렉터리를 읽는다. 테스트는 text 를 넘겨 stdin 없이 부른다
export function hookInvocation(text?: string): { command: string; cwd: string } | null {
  let data: unknown
  try {
    data = JSON.parse(text ?? readFileSync(0, 'utf8'))
  } catch {
    return null
  }
  if (typeof data !== 'object' || data === null) return null
  const hook = data as { cwd?: unknown; tool_name?: unknown; tool_input?: { command?: unknown } | null }
  if (hook.tool_name !== 'Bash') return null
  const command = hook.tool_input?.command
  return {
    command: typeof command === 'string' ? command : '',
    cwd: typeof hook.cwd === 'string' ? hook.cwd : process.cwd(),
  }
}
