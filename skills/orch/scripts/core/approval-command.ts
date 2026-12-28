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

import { ASSIGNMENT, programName } from "./shell-args.ts"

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
// literal 은 자리의 낱말이 글자 그대로인가다. `--dry-run=$X` 처럼 켜졌는지 모르는 것도 보지 않는다
export function skipsRun(words: readonly string[], options: readonly string[], literal: (i: number) => boolean = () => true): boolean {
  const end = words.indexOf("--")
  return (end < 0 ? words : words.slice(0, end)).some((word, i, all) => {
    const cut = word.indexOf("=")
    if (cut < 0) return options.includes(word) && !(i + 1 < all.length && OFF.test(all[i + 1]))
    return options.includes(word.slice(0, cut)) && literal(i) && !OFF.test(word.slice(cut + 1))
  })
}

const SECRET = /TOKEN|SECRET|PASSW|CREDENTIAL|(?:^|_)(?:PASS|PAT|AUTH|(?:API)?KEY)(?:_|$)/i
// 비밀번호가 든 주소(`scheme://user:password@host`)
const SECRET_URL = /:\/\/[^/\s@:]*:[^/\s@]+@/

export const isSecretAssignment = (word: string): boolean => SECRET.test(word.slice(0, word.indexOf("="))) || SECRET_URL.test(word)

// 비밀값이 든 인자(`--token abc` 의 옵션, 비밀번호가 든 주소)인가. 승인 파일과 안내에 남기지 않는다
export const isSecretArgument = (word: string): boolean => SECRET.test((/^--?([A-Za-z][\w-]*)/.exec(word)?.[1] ?? "").replaceAll("-", "_")) || SECRET_URL.test(word)

// 앞에 붙은 환경 변수와 명령을 나눈다. 비밀값인 변수는 뺀다
export function splitAssignments(words: readonly string[]): { env: string[]; words: string[] } {
  const found = words.findIndex((word) => !ASSIGNMENT.test(word))
  const at = found < 0 ? words.length : found
  return { env: words.slice(0, at).filter((word) => !isSecretAssignment(word)), words: words.slice(at) }
}

// 승인이 있어야 도는 명령 하나. words 는 실행 파일부터의 낱말이고, literal 은 그 가운데 앞에서부터 글자 그대로 넘어가는 낱말의 수다.
// env 는 명령에 붙은 환경 변수(비밀값 제외)이고, 값을 알 수 없는 것이 있으면 null 이다
export type GatedCall = { shape: readonly string[]; env: readonly string[] | null; words: readonly string[]; literal: number }

const optionName = (word: string) => /^(?:--[A-Za-z0-9][\w-]*|-[A-Za-z])/.exec(word)?.[0] ?? null

// 값 없이 이름만 있는 옵션. 대상일 수 없다
export const isBareOption = (word: string) => word.startsWith("-") && !word.includes("=") && !/^-\d/.test(word)

export function covers(thenRun: readonly string[], call: GatedCall): boolean {
  const { env, words } = splitAssignments(thenRun)
  if (call.env === null || env.length !== call.env.length || !env.every((one) => call.env?.includes(one))) return false
  if (words.length === 0 || words.length > call.literal) return false
  if (programName(words[0]) !== programName(call.words[0]) || words.some((word, i) => i > 0 && word !== call.words[i])) return false
  if (words.length === call.words.length) return true
  const end = shapeEnd(call.shape, (i) => words[i])
  if (end === null || words.slice(end).every(isBareOption)) return false
  const named = new Set(words.map(optionName).filter((name) => name !== null))
  return !call.words.slice(words.length).some((word) => named.has(optionName(word) ?? ""))
}
