// 승인과 명령을 묶는 규칙. 설정이 정한 명령의 꼴(approval.commands), 카드에 적은 명령 앞부분(thenRun), 실행하려는 명령을 낱말로 견준다.
// 쓰는 곳: 설정 검사(core/config-keys.ts, core/machine-config.ts), `orch board approval add --then-run`, Bash 훅(hooks/block-unapproved.ts).
// 훅의 사전 확인이 Bash 명령마다 읽는다. 무거운 모듈을 불러오지 않는다.
//
// 꼴: `chat send` 처럼 명령과 하위 명령을 공백 하나로 이은 글. 실행 파일은 폴더를 빼고 이름만 견준다(`/opt/bin/chat send` 도 맞는다).
//     낱말 사이의 옵션과 그 값일 수 있는 낱말 하나는 건너뛴다(`chat --profile work send`).
// 승인의 앞부분: 낱말이 처음부터 차례로 같아야 맞는다. 꼴만 적고 대상을 적지 않은 앞부분은 명령 전체와 같을 때만 맞는다.
//     대상은 옵션이 아닌 낱말, `--room=1` 처럼 값을 붙인 옵션, 음수다.
//     앞부분에 있는 옵션이 뒤에 다시 나오면 맞지 않는다. 뒤의 값이 대상을 바꿀 수 있다. 짧은 옵션은 값을 붙여 쓸 수 있어(`-Ro/b`) 앞 두 글자로 견준다.
//     명령 앞의 환경 변수도 같아야 한다. 이름이 비밀값인 변수는 견주지 않고 어디에도 적지 않는다.

import { ASSIGNMENT, layers, programName } from "./shell-args.ts"

const SHAPE = /^(?!-)[\w./@:+-]+(?: (?!-)[\w./@:+-]+)*$/
const OPTION = /^--?[A-Za-z0-9][\w-]*$/

// 꼴의 낱말. 받을 수 없는 값이면 null 이다
export const shapeWords = (value: unknown): string[] | null => (typeof value === "string" && SHAPE.test(value) ? value.split(" ") : null)
export const isOptionName = (value: unknown): value is string => typeof value === "string" && OPTION.test(value)

// 실제로 쓰지 않는 호출의 옵션. 설정 approval.skip_options 가 더한다
export const DEFAULT_SKIP_OPTIONS: readonly string[] = ["--dry-run", "--help"]

// 셸의 낱말 하나. 따옴표와 역슬래시를 함께 읽는다
const WORD = /(?:\\[^]|'[^']*'|"(?:\\[^]|[^"\\])*"|[^ \t\r\n;&|()<>'"\\])+/y
const PART = /\\([^])|'([^']*)'|"((?:\\[^]|[^"\\])*)"/g

function rawWord(source: string, at: number): string | null {
  WORD.lastIndex = at
  return WORD.exec(source)?.[0] ?? null
}

// 셸이 값을 바꾸지 않는가. 변수, 명령 치환, 파일 이름 무늬, 중괄호와 물결표 확장이 있으면 거짓이다
function isLiteral(raw: string): boolean {
  const bare = raw.replace(PART, (_all, _escaped, _single, double?: string) => (double !== undefined && /[$`]/.test(double.replace(/\\[^]/g, "")) ? "$" : "_"))
  return !/[$`*?[{]|(?:^|[=:])~/.test(bare)
}

// source 의 at 에서 시작하는 낱말이 적힌 글자 그대로 명령에 넘어가는가
export function literalAt(source: string, at: number): boolean {
  const raw = rawWord(source, at)
  return raw !== null && isLiteral(raw)
}

// 글자 그대로 넘어가는 낱말로만 이뤄진 명령 하나를 낱말로 나눈다. 연산자, 리다이렉션, 변수가 있거나 비었으면 null 이다
export function literalWords(source: string): string[] | null {
  const words: string[] = []
  for (let at = 0; ;) {
    while (/[ \t\r\n]/.test(source[at] ?? "")) {
      // 명령 뒤의 줄바꿈은 다음 명령을 시작한다
      if (source[at] === "\n" && words.length > 0 && source.slice(at).trim() !== "") return null
      at++
    }
    if (at >= source.length) return words.length > 0 ? words : null
    const raw = rawWord(source, at)
    if (raw === null || raw.startsWith("#") || !isLiteral(raw)) return null
    words.push(
      raw.replace(PART, (_all, escaped?: string, single?: string, double?: string) => {
        if (escaped !== undefined) return escaped === "\n" ? "" : escaped
        return single ?? (double ?? "").replace(/\\(["\\$`\n])/g, (_, char: string) => (char === "\n" ? "" : char))
      }),
    )
    at += raw.length
  }
}

// words 의 from 에서 시작하는 명령이 꼴에 맞으면 마지막 낱말의 다음 자리, 아니면 null 이다. word 는 자리의 낱말을 낸다
export function shapeEnd(shape: readonly string[], word: (i: number) => string | undefined, from = 0): number | null {
  const program = word(from)
  if (program === undefined || programName(program) !== programName(shape[0])) return null
  let at = from + 1
  for (const want of shape.slice(1)) {
    while (word(at) !== want) {
      const option = word(at)
      if (!option?.startsWith("-")) return null
      at++
      const value = word(at)
      if (!option.includes("=") && value !== undefined && value !== want && !value.startsWith("-")) at++
    }
    at++
  }
  return at
}

const OFF = /^(?:false|no|none|off|0|)$/i

// 실제로 쓰지 않는 호출인가. 꺼진 값(`--dry-run=false`, `--dry-run no`)과 `--` 뒤의 글은 옵션으로 보지 않는다.
// literal 은 자리의 낱말이 글자 그대로인가다. `--dry-run=$X` 처럼 켜졌는지 모르는 것도 보지 않는다.
// 같은 옵션이 두 번 나오면 뒤의 값이 앞을 덮을 수 있어 쓰는 호출로 본다
export function skipsRun(words: readonly string[], options: readonly string[], literal: (i: number) => boolean = () => true): boolean {
  const end = words.indexOf("--")
  const given = end < 0 ? words : words.slice(0, end)
  const names = given.map((word) => word.split("=", 1)[0]).filter((name) => options.includes(name))
  if (new Set(names).size < names.length) return false
  return given.some((word, i, all) => {
    const cut = word.indexOf("=")
    if (cut < 0) return options.includes(word) && !(i + 1 < all.length && OFF.test(all[i + 1]))
    return options.includes(word.slice(0, cut)) && literal(i) && !OFF.test(word.slice(cut + 1))
  })
}

const SECRET = /TOKEN|SECRET|PASSW|CREDENTIAL|(?:^|_)(?:PASS|PAT|AUTH|KEY|APIKEY)(?:_|$)/i
// 옵션의 `--key` 는 대상의 이름인 도구가 있어, 앞말이 있을 때만 비밀값으로 본다
const SECRET_OPTION = /TOKEN|SECRET|PASSW|CREDENTIAL|(?:^|_)(?:PASS|PAT|AUTH)(?:_|$)|(?:API|ACCESS|PRIVATE|SIGNING|ENCRYPTION)_?KEY/i
const HEADER = /\b(?:authorization|cookie)\s*:|^x-[\w-]*(?:token|key|auth)[\w-]*\s*:|\bbearer\s+\S/i
// JSON 에 든 비밀값(`{"token":"x"}`)
const JSON_FIELD = /["'][\w-]*(?:token|secret|password|passwd|api_?key)["']?\s*:/i

const HIDDEN = "***"
const isSecretName = (name: string) => SECRET.test(name.replaceAll("-", "_"))

// 주소에 든 사용자 정보. `@` 가 여럿이면 마지막 것 앞까지다. 긴 글에서 시간이 제곱으로 늘지 않게 앞뒤로 읽는 길이를 묶는다
const USER_INFO = /([A-Za-z][\w+.-]{0,30}):\/\/([^/?#\s]*)@/g
// 사용자 정보에 비밀번호만 두는 주소. 콜론이 없으면 계정 이름이다
const SHELL_SCHEME = /(?:^|\+)(?:ssh|sftp|scp)$/i
const WEB_SCHEME = /^(?:https?|wss?)$|\+https?$/i
// 비밀번호에 `/` 나 `?` 가 그대로 들어 어디까지인지 알 수 없는 주소. `host:80/a@b` 의 숫자는 포트다
const UNCLEAR_ADDRESS = /:\/\/[^/?#\s@]*:(?!\d*[/?#])[^/?#\s@]*[/?#]\S{0,2000}@/

// 서버와 경로는 남기고 사용자 정보의 비밀값만 가린다.
// 웹 주소는 계정 자리에 토큰을 두기도 해(`https://토큰@host`, `https://토큰:x@host`) 계정까지 가린다. `git` 은 계정 이름이다
const hideUserInfo = (text: string) =>
  text.replace(USER_INFO, (_all, scheme: string, info: string) => {
    const cut = info.indexOf(":")
    const user = cut < 0 ? info : info.slice(0, cut)
    const password = cut < 0 ? "" : info.slice(cut + 1)
    const named = user === "" || user === "git" || SHELL_SCHEME.test(scheme) || (password !== "" && !WEB_SCHEME.test(scheme))
    return `${scheme}://${named ? user : HIDDEN}${password === "" ? "" : `:${HIDDEN}`}@`
  })

const NEXT_FIELD = /\s*(?:$|-{0,2}[A-Za-z_][\w.-]*=)/y

// `이름=값` 의 이름이 비밀값이면 값을 가린다. 값은 앞의 구분자가 정하는 데까지다(`?token=x&a=1`, `host=h;password=x`).
// 어디까지인지 알 수 없으면 null 이다
function hideFields(text: string): string | null {
  const field = /(^|[?&#;,=\s"'{])-{0,2}([A-Za-z_][\w.-]*)=/g
  let out = ""
  let done = 0
  for (let found = field.exec(text); found; found = field.exec(text)) {
    const from = field.lastIndex
    if (!isSecretName(found[2])) {
      // `--env=API_KEY=x` 의 `=` 를 다음 이름의 구분자로 다시 읽는다
      field.lastIndex = from - 1
      continue
    }
    if (/["']/.test(text[from] ?? "")) return null
    const inUrl = /[?&#]/.test(found[1])
    const stop = inUrl ? /[&#\s]/g : found[1] === ";" ? /;/g : found[1] === "," ? /,/g : /\s/g
    stop.lastIndex = from
    const to = stop.exec(text)?.index ?? text.length
    // 구분자 뒤가 다음 `이름=` 이 아니면 값에 구분자가 든 것일 수 있다(`DB_PASS=a,b`)
    NEXT_FIELD.lastIndex = to + 1
    if (!inUrl && to < text.length && !NEXT_FIELD.test(text)) return null
    if (to > from) out += text.slice(done, from) + HIDDEN
    else out += text.slice(done, to)
    done = to
    field.lastIndex = to
  }
  return out + text.slice(done)
}

// 비밀값만 가린 글. 가릴 곳을 구분할 수 없으면 null 이다
function hideSecrets(text: string): string | null {
  if (HEADER.test(text) || JSON_FIELD.test(text) || UNCLEAR_ADDRESS.test(text)) return null
  return hideFields(hideUserInfo(text))
}

const optionIsSecret = (word: string) => SECRET_OPTION.test((/^--?([A-Za-z][\w-]*)/.exec(word)?.[1] ?? "").replaceAll("-", "_"))
// `password: x` 처럼 적은 설정 글. `auth:8080` 의 서버 이름과 구별하려고 공백이나 따옴표가 이어질 때만 본다
const LABEL = /(?:^|[\s,{"'])([A-Za-z_][\w-]*)["']?:(?=\s+\S|["'])/g

// 이름이 비밀값인 환경 변수인가. 견주지 않고 적지도 않는다
export const isSecretAssignment = (word: string): boolean => SECRET.test(word.slice(0, word.indexOf("=")))

// 비교하고 적을 환경 변수. 값에 든 비밀값은 가리고 나머지를 남겨, 서버가 다르면 다른 값으로 남는다.
// 가릴 곳을 구분할 수 없으면 null 이다. 서버가 달라도 같은 글이 되지 않게, 이런 값이 있는 명령은 승인과 묶지 않는다.
// 가린 글을 다시 넣어도 같은 글이 나온다(승인 파일의 글도 이 함수를 거친다)
export function plainAssignment(word: string): string | null {
  const cut = word.indexOf("=") + 1
  const value = word.slice(cut)
  const unclear = value.split(/\s+/).some((part, i, all) => i + 1 < all.length && optionIsSecret(part)) || [...value.matchAll(LABEL)].some(([, name]) => isSecretName(name))
  const plain = unclear ? null : hideSecrets(value)
  return plain === null ? null : word.slice(0, cut) + plain
}

// 낱말 가운데 비교할 환경 변수. 이름이 비밀값인 것은 빼고, 가릴 곳을 구분할 수 없는 것이 하나라도 있으면 null 이다
function plainEnv(words: readonly string[]): string[] | null {
  const env = words.filter((word) => ASSIGNMENT.test(word) && !isSecretAssignment(word)).map(plainAssignment)
  return env.every((word) => word !== null) ? env : null
}

// 비밀값이 든 인자(`--token` 옵션, `--env API_KEY=x`, 인증 헤더, 비밀번호나 토큰이 든 주소)인가. 승인 파일과 안내에 남기지 않는다
export const isSecretArgument = (word: string): boolean => optionIsSecret(word) || hideSecrets(word) !== word

// 앞에 붙은 환경 변수와 명령을 나눈다. env 는 plainEnv 와 같다
export function splitAssignments(words: readonly string[]): { env: string[] | null; words: string[] } {
  const found = words.findIndex((word) => !ASSIGNMENT.test(word))
  const at = found < 0 ? words.length : found
  return { env: plainEnv(words.slice(0, at)), words: words.slice(at) }
}

// 승인이 있어야 도는 명령 하나. words 는 실행 파일부터의 낱말이고, literal 은 그 가운데 앞에서부터 글자 그대로 넘어가는 낱말의 수다.
// env 는 명령에 붙은 환경 변수(비밀값 제외)이고, 값을 알 수 없거나 비밀값을 가려낼 수 없는 것이 있으면 null 이다
export type GatedCall = { shape: readonly string[]; env: readonly string[] | null; words: readonly string[]; literal: number }

const optionName = (word: string) => /^(?:--[A-Za-z0-9][\w-]*|-[A-Za-z])/.exec(word)?.[0] ?? null

// 값 없이 이름만 있는 옵션. 대상일 수 없다. 음수와 `-r1234` 는 값이다
export const isBareOption = (word: string) => word.startsWith("-") && !word.includes("=") && !/^-[A-Za-z]?\d/.test(word)

// 앞부분에서 꼴에 맞는 명령이 시작하는 자리. `timeout 60 chat send 1` 이나 `orch slot heavy -- chat send 1` 로 적은 카드도 안쪽 명령으로 견준다
function shapeAt(words: readonly string[], shape: readonly string[]): number {
  const items = words.map((text) => ({ text }))
  const dash = programName(words[0]) === "orch" && words[1] === "slot" ? words.indexOf("--") : -1
  const starts = dash < 0 ? layers(items).starts : layers(items, dash + 1).starts
  return starts.find((from) => shapeEnd(shape, (i) => words[i], from) !== null) ?? 0
}

export function covers(thenRun: readonly string[], call: GatedCall): boolean {
  const given = splitAssignments(thenRun)
  if (given.words.length === 0) return false
  const at = shapeAt(given.words, call.shape)
  const words = given.words.slice(at)
  // `env HOST=a chat send` 의 대입
  const inner = plainEnv(given.words.slice(0, at))
  if (call.env === null || given.env === null || inner === null) return false
  const env = [...given.env, ...inner]
  if (env.length !== call.env.length || !env.every((one) => call.env?.includes(one))) return false
  if (words.length > call.literal) return false
  if (programName(words[0]) !== programName(call.words[0]) || words.some((word, i) => i > 0 && word !== call.words[i])) return false
  if (words.length === call.words.length) return true
  const end = shapeEnd(call.shape, (i) => words[i])
  if (end === null || words.slice(end).every(isBareOption)) return false
  const named = new Set(words.map(optionName).filter((name) => name !== null))
  return !call.words.slice(words.length).some((word) => named.has(optionName(word) ?? ""))
}
