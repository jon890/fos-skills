// hook 이 Bash 명령을 볼 때 명령이 아닌 글자를 가리고, 명령 조각으로 나눈다.
//
// 커밋 메시지, heredoc 본문, 주석에 든 `cd x;`, `git push`, `--wait ... &` 는 실행되는 명령이 아니다.
// 그런 글자로 거부하면 정상 호출이 막힌다(2026-10-21 heredoc 본문의 `check --wait` 와 `&` 로 거부된 일이 있었다).
//
//     stripHeredocs  heredoc 본문과 끝 표지 줄을 지운다. 여는 줄은 남긴다. 따옴표, 주석, 산술식, `${ }`, 배열 첨자 안의 `<<` 는 heredoc 이 아니고, `"$( )"` 안은 heredoc 이다.
//                    끝 표지가 없으면 heredoc 으로 잘못 읽었을 수 있어 뒤 글을 지우지 않는다
//     liveHeredocBodies 구분자를 인용하지 않은 heredoc 의 본문들. 셸이 그 안의 `$( )` 와 백틱을 실행한다
//     liveExpansions 셸이 펼치는 `${` 마다 거기서부터의 원문. 작은따옴표, 주석, 이스케이프, 구분자를 인용한 heredoc 본문에 든 것은 뺀다.
//                    산술식 `(( ))` 안은 내지 않는다. 아래의 것이 나오면 따옴표의 짝이 확실하지 않아 그 뒤도 내지 않는다.
//                    끝 표지를 찾지 못한 heredoc(구분자를 인용하지 않았으면 그 본문은 낸다), 큰따옴표 안 `${ }` 에 겹친 따옴표, `"$( )"` 안의 `case`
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

// live 는 구분자를 인용하지 않아 셸이 본문을 펼치는 heredoc 이다
export type Heredoc = { end: string; tabs: boolean; live: boolean }

// `<<` 바로 뒤의 구분자. 따옴표와 역슬래시는 구분자의 글자가 아니다. 구분자가 없으면 null 이다
function heredocMark(command: string, at: number): { mark: Heredoc; next: number } | null {
  const found = /^(-?)[ \t]*((?:\\[^\n]|'[^'\n]*'|"[^"\n]*"|[^ \t\n;&|()<>'"\\])+)/.exec(command.slice(at, at + 1_000))
  if (!found) return null
  const end = found[2].replace(/'([^']*)'|"([^"]*)"|\\(.)/g, (_, single, double, one) => single ?? double ?? one)
  return { mark: { end, tabs: found[1] === "-", live: !/['"\\]/.test(found[2]) }, next: at + found[0].length }
}

// at 에서 시작하는 본문을 끝 표지까지 읽는다. close 는 이 heredoc 을 감싼 `$( )` 나 백틱을 닫는 글자다.
// 구분자를 인용하지 않았으면(live) 셸은 줄 끝의 역슬래시를 먼저 이어 붙인 줄을 표지와 견준다.
// `$( )` 와 백틱 안에서는 `EOF)` 처럼 표지 뒤에 닫는 글자가 있는 줄도 끝이고, 표지 뒤의 글은 명령이다
export function heredocBody(command: string, at: number, { end, tabs, live }: Heredoc, close: string | null): { body: string; next: number; closed: boolean } {
  const body: string[] = []
  let closed = false
  while (at < command.length) {
    const joined: string[] = []
    let stop: number
    for (;;) {
      const to = command.indexOf("\n", at)
      stop = to < 0 ? command.length : to
      const raw = command.slice(at, stop)
      at = to < 0 ? stop : to + 1
      const continued = live && to >= 0 && (/\\+$/.exec(raw.slice(-1_000))?.[0].length ?? 0) % 2 === 1
      joined.push(continued ? raw.slice(0, -1) : raw)
      if (!continued) break
    }
    const line = tabs ? joined.join("").replace(/^\t+/, "") : joined.join("")
    closed = line === end
    if (closed) break
    if (close !== null && line.startsWith(end) && line.includes(close, end.length)) {
      at = stop - (line.length - end.length)
      closed = true
      break
    }
    body.push(line)
  }
  return { body: body.join("\n"), next: at, closed }
}

// `((` 로 연 산술식이 끝난 다음 자리. `))` 로 닫히지 않으면(겹친 하위 셸) null, 끝까지 닫히지 않으면 undefined 다
function arithmeticEnd(command: string, at: number): number | null | undefined {
  let depth = 0
  for (let i = at; i < command.length; i++) {
    if (command[i] === "\\") i++
    else if (command[i] === "'" || command[i] === '"') {
      // 따옴표 속 괄호는 세지 않는다. 산술식이 아니라 `(((a)); echo "(")` 같은 하위 셸일 수 있다
      const quote = command[i++]
      while (i < command.length && command[i] !== quote) i += quote === '"' && command[i] === "\\" ? 2 : 1
    } else if (command[i] === "(") depth++
    else if (command[i] === ")" && --depth === 0) return command[i - 1] === ")" ? i + 1 : null
  }
  return undefined
}

// `[` 가 `a[1<<1]=9` 나 `a=([1<<1]=9)` 의 첨자를 여는가. 셸은 대입의 첨자 안에서만 `<<` 를 연산자로 읽지 않는다
function opensSubscript(command: string, at: number): boolean {
  if (!/(?:^|[\s;&|()])(?:[A-Za-z_]\w*)?$/.test(command.slice(Math.max(0, at - 200), at))) return false
  let depth = 0
  for (let i = at; i < Math.min(command.length, at + 1_000) && command[i] !== "\n"; i++) {
    if (command[i] === "[") depth++
    else if (command[i] === "]" && --depth === 0) return /^\+?=/.test(command.slice(i + 1, i + 3))
  }
  return false
}

const BODY = "본문"
const MAX_UNCLOSED = 20
const CASE = /^[\s;&|(){}`]case[\s\\]/

// joint 는 줄 잇기(역슬래시 줄바꿈)를 바꿀 글이다. 낱말 가운데서 이은 경로를 읽으려면 빈 글을 준다
export function stripHeredocs(command: string, joint = " "): string {
  return readHeredocs(command, false, joint).text
}

// 본문의 `$( )` 안에 다시 겹친 heredoc 의 본문도 낸다
export function liveHeredocBodies(command: string): string[] {
  const bodies = readHeredocs(command).live
  for (let i = 0; i < bodies.length; i++) bodies.push(...readHeredocs(bodies[i], true).live)
  return bodies
}

export function liveExpansions(command: string): string[] {
  const texts = [command]
  const found: string[] = []
  for (let i = 0; i < texts.length; i++) {
    const { expansions, live, sure } = readHeredocs(texts[i], i > 0)
    for (const at of expansions) found.push(texts[i].slice(at))
    texts.push(...live.slice(0, sure))
  }
  return found
}

// inBody 면 command 는 heredoc 본문이다. 따옴표도 글자이고 `$( )` 와 백틱 안만 명령이다
function readHeredocs(command: string, inBody = false, joint = " "): { text: string; live: string[]; expansions: number[]; sure: number } {
  const live: string[] = []
  const expansions: number[] = []
  // 따옴표의 짝을 잘못 읽었을 수 있는가. expansions 와 sure(live 가운데 그 전에 읽은 개수)만 정하고 text 와 live 는 바꾸지 않는다
  let unsure = false
  let sure = 0
  // 큰따옴표 바로 안에서 열린 `${` 마다 그때의 open 길이
  const braces: number[] = []
  let out = ""
  let at = 0
  // 열려 있는 `"`, `(`, 백틱, `${`, `$[`, 배열 첨자를 닫을 글자. 맨 끝이 `"` 면 글자이고, `}` 나 `]` 면 따옴표와 치환만 읽는 값이고, 그 밖은 명령이다
  const open: string[] = inBody ? [BODY] : []
  let pending: Heredoc[] = []
  // 닫히지 않은 괄호가 많으면 그때마다 끝까지 찾지 않는다
  let unclosed = 0
  // 끝 표지를 찾지 못한 heredoc. 같은 것을 다시 찾지 않고, 많으면 더 찾지 않는다
  const missing = new Set<string>()
  const take = (to: number) => {
    out += command.slice(at, to)
    at = to
  }
  while (at < command.length) {
    const char = command[at]
    const close = open.at(-1)
    const quoted = close === '"' || close === BODY
    const value = close === "}" || close === "]"
    if (char === "\\") {
      if (command[at + 1] === "\n") {
        out += joint
        at += 2
      } else take(at + 2)
      continue
    }
    if (!unsure && command.startsWith("${", at)) expansions.push(at)
    if (close === '"') {
      const inBrace = braces.at(-1) === open.length
      if (command.startsWith("${", at)) braces.push(open.length)
      else if (inBrace && char === "}") braces.pop()
      // 안쪽 따옴표가 글자인지 새 따옴표인지는 연산자와 셸마다 다르다
      else if (inBrace && (char === '"' || char === "'")) unsure = true
    } else if (close === ")" && char === "c" && CASE.test(command.slice(Math.max(0, at - 1), at + 5)) && open.some((mark) => mark === '"' || mark === BODY)) {
      // 패턴의 `)` 를 `$( )` 의 끝으로 읽는다
      unsure = true
    }
    if (char === close) open.pop()
    else if (char === "`") open.push("`")
    else if (!quoted && (command.startsWith("${", at) || command.startsWith("$[", at))) {
      open.push(command[at + 1] === "{" ? "}" : "]")
      take(at + 2)
      continue
    } else if (command.startsWith("$(", at) || (char === "(" && !quoted && !value)) {
      const from = char === "$" ? at + 1 : at
      const end = unclosed < MAX_UNCLOSED && command.startsWith("((", from) ? arithmeticEnd(command, from) : null
      if (end) {
        take(end)
        continue
      }
      if (end === undefined) unclosed++
      open.push(")")
      take(from + 1)
      continue
    } else if (!quoted) {
      if (char === '"') open.push('"')
      else if (char === "'") {
        const ansi = command[at - 1] === "$"
        let end = at + 1
        while (end < command.length && command[end] !== "'") end += ansi && command[end] === "\\" ? 2 : 1
        take(end + 1)
        continue
      } else if (value) {
        // 첨자 안에 겹친 `[` 만 센다. `${ }` 안의 괄호, `#`, `<<` 는 글자다
        if (char === "[" && close === "]") open.push("]")
      } else if (char === "[" && opensSubscript(command, at)) open.push("]")
      else if (char === "#" && (at === 0 || /[\s;&|()]/.test(command[at - 1]))) {
        const end = command.indexOf("\n", at)
        take(end < 0 ? command.length : end)
        continue
      } else if (command.startsWith("<<<", at)) {
        take(at + 3)
        continue
      } else if (command.startsWith("<<", at)) {
        const found = heredocMark(command, at + 2)
        if (found) pending.push(found.mark)
        take(found?.next ?? at + 2)
        continue
      } else if (char === "\n" && pending.length > 0) {
        take(at + 1)
        const outer = open.findLast((mark) => mark === ")" || mark === "`") ?? null
        for (const mark of pending) {
          const key = JSON.stringify([mark, outer])
          if (missing.has(key) || missing.size >= MAX_UNCLOSED) continue
          const { body, next, closed } = heredocBody(command, at, mark, outer)
          // 끝 표지가 없으면 셸은 끝까지 본문으로 읽지만, 여기서 시프트를 잘못 읽었을 수도 있다. 본문으로도 명령으로도 보게 둔다
          if (mark.live && (closed || (missing.size === 0 && !inBody))) live.push(body)
          if (!unsure) sure = live.length
          if (closed) at = next
          else {
            missing.add(key)
            unsure = true
          }
        }
        pending = []
        continue
      }
    }
    take(at + 1)
  }
  return { text: out, live, expansions, sure }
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

// 갈래마다 첫 글자로 갈려 되짚지 않는다
const LEAD = /^(?:\s+|\$?\(|[A-Za-z_]\w*\+?=(?!\$\()\S*(?=\s)|(?:\{|!|if|then|elif|else|while|until|do|time|env|command|exec)(?=\s))+/
const SUBSTITUTED = /^[A-Za-z_]\w*\+?=\$\(/

export function commandStart(masked: string, { start, end }: Piece): number {
  let at = start
  for (let tries = 0; ; tries++) {
    at += LEAD.exec(masked.slice(at, end))?.[0].length ?? 0
    const assigned = SUBSTITUTED.exec(masked.slice(at, end))
    if (!assigned) return at
    at += assigned[0].length
    // 겹친 치환마다 닫는 괄호를 끝까지 찾지 않는다
    if (tries < 20) at = afterSubstitution(masked, at, end) ?? at
  }
}

// `이름=$(...) 명령` 의 명령 자리. 이 조각에서 닫히지 않거나 뒤에 리다이렉션뿐이면 null 이고, 그때는 `$(` 안이 명령이다
function afterSubstitution(masked: string, from: number, end: number): number | null {
  let depth = 1
  for (let i = from; i < end; i++) {
    if (masked[i] === "(") depth++
    else if (masked[i] === ")" && --depth === 0) {
      const rest = /^\S*\s+(?=[^\s)])(?!\d*[<>])/.exec(masked.slice(i + 1, end))
      return rest ? i + 1 + rest[0].length : null
    }
  }
  return null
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
