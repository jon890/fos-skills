// hook 이 Bash 명령을 볼 때 명령이 아닌 글자를 가리고, 명령 조각으로 나눈다.
//
// 커밋 메시지, heredoc 본문, 주석에 든 `cd x;`, `git push`, `--wait ... &` 는 실행되는 명령이 아니다.
// 그런 글자로 거부하면 정상 호출이 막힌다(2026-10-21 heredoc 본문의 `check --wait` 와 `&` 로 거부된 일이 있었다).
//
//     stripHeredocs  heredoc 본문과 끝 표지 줄을 지운다. 여는 줄은 남긴다. 따옴표, 주석, 산술식 안의 `<<` 는 heredoc 이 아니고, `"$( )"` 안은 heredoc 이다
//     literalHeredocs 따옴표 구분자의 `"$(cat <<'EOF' ...)"` 를 replace 가 본문으로 만든 글로 바꾼다. 셸 확장 없이 값을 알 수 있는 꼴이다
//     stripComments  주석을 지운다. 따옴표 안의 `#` 는 그대로 둔다
//     stripRedirects 리다이렉션의 연산자와 대상을 같은 길이의 공백으로 바꾼다. 대상 파일 이름을 인자로 읽지 않을 때 쓴다.
//                    따옴표 안은 그대로 둔다. 대상에 든 명령 치환은 공백으로 바꾸지 못한다
//     mask           따옴표 안, 주석, 리다이렉션(`2>&1`, `&>`)을 같은 길이의 다른 글자로 바꾼다.
//                    위치가 그대로라 가린 글에서 찾은 자리로 원문의 값을 읽을 수 있다
//     pieces         가린 글을 `&&`, `||`, `;`, `|`, `&`, 줄바꿈으로 나눈 { join, start, end } 목록.
//                    join 은 앞 연결자이고 첫 조각은 null 이다. 연산자 뒤 줄바꿈은 이어 쓰기라 나누지 않는다
//     commandStart   조각에서 앞의 대입, 제어문, `(`, `{`, `이름=$(`, `env`, `command`, `exec` 를 지난 자리. 가린 글에 대 본다
//     commandWords   조각 하나의 원문을 따옴표를 푼 낱말로 나누고, 앞의 대입과 셸 제어문(`if`, `do`, `(` 등), `env` 같은 감싸는 명령을 뺀다.
//                    첫 낱말이 실제로 실행되는 명령이다. 변수와 명령 치환은 풀지 않고 글자 그대로 둔다
//     commandCall    commandWords 의 낱말과, 그 명령을 감싼 `env -C <폴더>`(`--chdir`)의 폴더를 바깥쪽부터 낸다
//     hookCommand    stdin 의 hook JSON 에서 Bash 명령을 읽는다. 읽지 못한 입력이나 Bash 가 아닌 도구는 null 이다.
//                    command 가 문자열이 아니면 빈 문자열이다. hook 은 null 이면 통과시킨다. 테스트는 text 로 입력을 넘긴다
//     directRun      hook 파일을 node 로 바로 띄웠는가. 테스트가 import 할 때는 false 라 main 을 부르지 않는다

import { readFileSync } from "node:fs"
import { isMain } from "../../../modules/kit/is-main.ts"

// 줄 잇기(역슬래시 줄바꿈)는 지운 뒤라 `\\[^\n]` 가 이스케이프 한 글자다
export const QUOTED = /'[^']*'|"(?:\\[^\n]|[^"\\])*"/g
// 이스케이프, 따옴표, 주석을 앞에서부터 한 번에 읽는다. 따로 찾으면 주석의 아포스트로피(`# don't`)나 `\'` 를 따옴표의 시작으로 읽어 뒤 명령을 가린다
const LITERAL = /\\[^\n]|\$'(?:\\[^]|[^'\\])*'|'[^']*'|"(?:\\[^\n]|[^"\\])*"|(?<![^\s;&|()])#[^\n]*/g
const REDIRECT = /\d*>&\d*-?|&>>?|<&\d*-?/g
const CONTINUED = /(&&|\|\||\|)([ \t]*\n)+/g
const OPERATOR = /&&|\|\||\|&|;|\n|\||&/g

// 앞의 세 갈래는 따옴표와 이스케이프라 그대로 둔다. 숫자는 낱말 전체가 숫자일 때만 파일 기술자다
const REDIRECTION = /'[^']*'|"(?:\\.|[^"\\])*"|\\.|(?:&>>?|(?:(?<![^\s;&|()])\d+)?(?:<<<|<<-?|<>|<&|<|>>|>\||>&|>))[ \t]*(?:[^\s;&|()<>'"\\]|\\.|'[^']*'|"(?:\\.|[^"\\])*")*/g

export type Piece = { join: string | null; start: number; end: number }

// `<<` 바로 뒤의 구분자. 따옴표와 역슬래시는 구분자의 글자가 아니다. 구분자가 없으면 null 이다
function heredocMark(command: string, at: number): { end: string; tabs: boolean; next: number } | null {
  const found = /^(-?)[ \t]*((?:\\[^\n]|'[^'\n]*'|"[^"\n]*"|[^ \t\n;&|()<>'"\\])+)/.exec(command.slice(at, at + 1_000))
  if (!found) return null
  return { end: found[2].replace(/'([^']*)'|"([^"]*)"|\\(.)/g, (_, single, double, one) => single ?? double ?? one), tabs: found[1] === "-", next: at + found[0].length }
}

// 셸은 `$( )` 와 백틱 안에서 `EOF)` 처럼 구분자 뒤에 닫는 글자가 있는 줄도 heredoc 의 끝으로 읽는다
export function closesInside(line: string, end: string, open: readonly string[]): boolean {
  const close = open.findLast((mark) => mark !== '"')
  return close !== undefined && line.startsWith(end) && line.includes(close, end.length)
}

// `((` 로 연 산술식이 끝난 다음 자리. `))` 로 닫히지 않으면(겹친 하위 셸) null, 끝까지 닫히지 않으면 undefined 다
function arithmeticEnd(command: string, at: number): number | null | undefined {
  let depth = 0
  for (let i = at; i < command.length; i++) {
    if (command[i] === "(") depth++
    else if (command[i] === ")" && --depth === 0) return command[i - 1] === ")" ? i + 1 : null
  }
  return undefined
}

export function stripHeredocs(command: string): string {
  let out = ""
  let at = 0
  // 열려 있는 `"`, `(`, 백틱을 닫을 글자. 맨 끝이 `"` 일 때만 글자이고 그 밖은 명령이다
  const open: string[] = []
  let pending: { end: string; tabs: boolean }[] = []
  // 닫히지 않은 괄호를 한 번 만났으면 다시 끝까지 찾지 않는다
  let balanced = true
  const take = (to: number) => {
    out += command.slice(at, to)
    at = to
  }
  while (at < command.length) {
    const char = command[at]
    const close = open.at(-1)
    if (char === "\\") {
      if (command[at + 1] === "\n") {
        out += " "
        at += 2
      } else take(at + 2)
      continue
    }
    if (char === close) open.pop()
    else if (char === "`") open.push("`")
    else if (command.startsWith("$(", at) || (char === "(" && close !== '"')) {
      const from = char === "$" ? at + 1 : at
      const end = balanced && command.startsWith("((", from) ? arithmeticEnd(command, from) : null
      if (end) {
        take(end)
        continue
      }
      if (end === undefined) balanced = false
      open.push(")")
      take(from + 1)
      continue
    } else if (close !== '"') {
      if (char === '"') open.push('"')
      else if (char === "'") {
        const ansi = command[at - 1] === "$"
        let end = at + 1
        while (end < command.length && command[end] !== "'") end += ansi && command[end] === "\\" ? 2 : 1
        take(end + 1)
        continue
      } else if (char === "#" && (at === 0 || /[\s;&|()]/.test(command[at - 1]))) {
        const end = command.indexOf("\n", at)
        take(end < 0 ? command.length : end)
        continue
      } else if (command.startsWith("<<<", at)) {
        take(at + 3)
        continue
      } else if (command.startsWith("<<", at)) {
        const mark = heredocMark(command, at + 2)
        if (mark) pending.push(mark)
        take(mark?.next ?? at + 2)
        continue
      } else if (char === "\n" && pending.length > 0) {
        take(at + 1)
        for (const { end, tabs } of pending) {
          while (at < command.length) {
            const to = command.indexOf("\n", at)
            const raw = command.slice(at, to < 0 ? command.length : to)
            const line = tabs ? raw.replace(/^\t+/, "") : raw
            if (closesInside(line, end, open)) {
              at += raw.length - line.length + end.length
              break
            }
            at = to < 0 ? command.length : to + 1
            if (line === end) break
          }
        }
        pending = []
        continue
      }
    }
    take(at + 1)
  }
  return out
}

const LITERAL_HEREDOC = /"\$\([ \t]*cat[ \t]+<<[ \t]*(['"])([^'"\r\n]+)\1[ \t]*\r?\n([\s\S]*?)^\2\r?\n[ \t]*\)"/gm

export function literalHeredocs(command: string, replace: (body: string) => string): string {
  const quoteStarts = new Set([...command.matchAll(LITERAL)].filter((match) => match[0][0] === '"').map((match) => match.index))
  return command.replace(LITERAL_HEREDOC, (all, _quote: string, delimiter: string, body: string, index: number) =>
    !quoteStarts.has(index) || body.split(/\r?\n/).includes(delimiter) ? all : replace(body.replace(/\n+$/, "")),
  )
}

export function stripComments(text: string): string {
  return text.replace(LITERAL, (found) => (found[0] === "#" ? "" : found))
}

export function stripRedirects(text: string): string {
  return text.replace(REDIRECTION, (found) => (/^['"\\]/.test(found) ? found : " ".repeat(found.length)))
}

export function mask(text: string): string {
  const blank = (s: string) => s[0] + "_".repeat(s.length - 2) + s[s.length - 1]
  const spaces = (s: string) => " ".repeat(s.length)
  let masked = text.replace(LITERAL, (found) => {
    if (found[0] === "#") return spaces(found)
    if (found[0] === "\\") return found
    return found[0] === "$" ? "$" + blank(found.slice(1)) : blank(found)
  })
  masked = masked.replace(REDIRECT, spaces)
  // 연산자 뒤 줄바꿈은 같은 길이의 공백으로 바꿔 한 명령으로 잇는다
  return masked.replace(CONTINUED, (all: string, op: string) => op + " ".repeat(all.length - op.length))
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

// 갈래마다 첫 글자나 `$(` 로 갈려 되짚지 않는다. `이름=$(` 는 그 안의 명령이 시작하는 자리다
const LEAD = /^(?:\s+|(?:[A-Za-z_]\w*\+?=)?\$\(|\(|[A-Za-z_]\w*\+?=(?!\$\()\S*(?=\s)|(?:\{|!|if|then|elif|else|while|until|do|time|env|command|exec)(?=\s))+/

export function commandStart(masked: string, { start, end }: Piece): number {
  return start + (LEAD.exec(masked.slice(start, end))?.[0].length ?? 0)
}

const PREFIXES = new Set(["(", ")", "{", "if", "then", "elif", "else", "while", "until", "do", "!", "time", "env", "command", "exec"])

// 감싸는 명령의 옵션 가운데 다음 낱말을 값으로 받는 것. 값을 실행 명령으로 읽지 않게 함께 뺀다
const PREFIX_VALUE_FLAGS: Record<string, readonly string[]> = {
  env: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"],
  exec: ["-a"],
}

export function commandCall(piece: string): { words: string[]; chdirs: string[] } {
  const chdirs: string[] = []
  const words = (piece.match(/[()]|(?:[^\s()"'\\]|\\.|"(?:\\.|[^"\\])*"|'[^']*')+/g) ?? []).map((word) =>
    word.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_, single, double) => single ?? double).replace(/\\(.)/g, "$1"),
  )
  while (words.length) {
    if (/^[A-Za-z_]\w*=/.test(words[0])) {
      words.shift()
      continue
    }
    if (!PREFIXES.has(words[0])) break
    const prefix = words.shift() ?? ""
    const valued = PREFIX_VALUE_FLAGS[prefix] ?? []
    while (words[0]?.startsWith("-")) {
      const [flag, value] = words.splice(0, valued.includes(words[0]) ? 2 : 1)
      if (prefix !== "env") continue
      const chdir = flag === "-C" || flag === "--chdir" ? value : /^(?:--chdir=|-C)(.+)$/.exec(flag)?.[1]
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

export function directRun(meta: { main?: boolean; url: string }): boolean {
  return isMain(meta.url, meta.main)
}

// 훅 입력(stdin 의 JSON)에서 Bash 명령과 작업 디렉터리를 읽는다. 테스트는 text 를 넘겨 stdin 없이 부른다
export function hookInvocation(text?: string): { command: string; cwd: string } | null {
  let data: unknown
  try {
    data = JSON.parse(text ?? readFileSync(0, "utf8"))
  } catch {
    return null
  }
  if (typeof data !== "object" || data === null) return null
  const hook = data as { cwd?: unknown; tool_name?: unknown; tool_input?: { command?: unknown } | null }
  if (hook.tool_name !== "Bash") return null
  const command = hook.tool_input?.command
  return {
    command: typeof command === "string" ? command : "",
    cwd: typeof hook.cwd === "string" ? hook.cwd : process.cwd(),
  }
}
