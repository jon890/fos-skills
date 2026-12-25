// PreToolUse(Bash) hook: worker 나 Run 의 메인 코디네이터 터미널에서 Claude 가 저장한 도구 출력을 셸 명령으로 읽으면 거부하고 Read 도구를 안내한다.
//
// Claude Code 는 긴 출력을 `<설정 폴더>/projects/<프로젝트>/<세션>/tool-results/<이름>.txt` 에 두고 그 경로를 알려 준다.
// 설정 폴더의 projects 가 심볼릭 링크인 컴퓨터에서 이 파일을 sed 나 grep 으로 읽으면 작업 폴더 밖의 민감한 파일이라며 권한 화면이 뜬다.
// 답할 사람이 없어 메인 코디네이터가 9시간 30분, 11시간 넘게 멈췄다(2026-12-24, 25). Read 도구로 읽으면 뜨지 않는다.
//
// 판정:
//     명령을 단순 명령으로 나눠(block-unqueued-heavy.ts 의 Lexer) 낱말과 `<` 의 대상을 본다. `$( )` 와 `sh -c '글'` 안도 본다.
//     낱말 전체나 `--옵션=` 뒤가 그 폴더나 그 아래의 경로면 막는다. 글 가운데 든 경로는 보지 않는다.
//     앞에서 대입한 변수(`D=...; sed -n 1p "$D/a.txt"`)와 환경 변수, `~`, 앞선 cd 를 풀어 본다.
//     옮겨 간 폴더를 모르면(`cd -`, popd, OLDPWD, 모르는 변수) 그 뒤의 상대 경로는 보지 않는다.
//     경로가 아닌 자리는 보지 않는다. grep, rg, sed, awk, jq 의 검색어나 스크립트, `--exclude` 처럼 무늬를 받는 옵션의 값이다.
//     `/` 없이 이름만 적은 `tool-results` 는 세션 폴더에서만 경로로 본다. 다른 곳에는 이 폴더가 없어 검색어나 무늬다.
//     세션 폴더에서도 옵션 바로 뒤나 `--옵션=` 뒤에 있으면 `tree -I tool-results` 처럼 옵션의 값일 수 있어 보지 않는다.
//     `find <projects> -path '*/tool-results/*'` 와 `rg -g` 처럼 projects 나 그 아래에서 이 폴더를 골라 읽는 것은 막는다.
//     find 에 `!`, `-not`, `-prune` 이 있거나 glob 이 `!` 로 시작하면 빼는 조건일 수 있어 무늬로는 막지 않는다.
//     설정 폴더는 CLAUDE_CONFIG_DIR 과 `~/.claude` 다. 심볼릭 링크를 푼 자리와도 비교한다. 저장소 안의 이름이 같은 폴더는 다른 자리라 막지 않는다.
//     인자를 글로만 쓰는 명령(echo, printf 등)과 git, gh, orca, orch 의 메시지 옵션 값은 보지 않는다. 주석과 heredoc 본문도 보지 않는다.
//     걸리는 경로가 있을 때만 이 터미널이 worker 나 메인인지 본다(lib/unattended.ts). 확인하지 못하면 통과시킨다.
//
// 허락 화면을 줄이는 편의 장치다. 읽는지 확실하지 않으면 통과시키고, 셸을 더 정교하게 흉내 내지 않는다.
//
// 읽지 않는데도 막는 것: 그 밖의 명령에 글로 넘긴 경로(`jq --arg`), 파일이 있는지만 보는 `[ -f <경로> ]`,
//     이름만 보거나 지우는 ls, stat, rm, 이 폴더로 옮기는 cd,
//     세션 폴더에서 묶어 쓴 옵션의 값 뒤에 적은 검색어(`rg -nM 200 tool-results`).
// 읽는데도 놓치는 것: 스크립트 글 안의 경로(`python3 -c`, eval, 셸에 넘기는 heredoc 본문), heredoc 본문의 `$( )`, `echo <경로> | xargs cat`,
//     명령 치환, 배열, `${D%/}` 같은 확장, read 로 만든 경로, 낱말 가운데 붙은 경로(`dd if=`, `grep -f<경로>`), 경로 여럿을 한 변수에 넣은 것, 설정 폴더에서 시작하는 `find -L`, 붙여 쓴 `-g<무늬>` 로 고른 것,
//     스크립트 없이 쓴 `jq < <경로>`(파일을 스크립트 자리로 본다), 세션 폴더에서 옵션 바로 뒤에 이름만 적은 폴더(`rg --files tool-results`, `cp -r tool-results <곳>`). 갈래마다 다르게 대입한 변수와 갈래 안의 cd 는 마지막 것만 본다.
//     `tool-results` 를 변수로 쪼갠 이름은 사전 확인이 뺀다.
//
// 입력은 stdin 의 hook JSON 이다. 거부할 때만 deny 결정을 stdout 으로 낸다. 읽지 못한 입력은 통과시킨다.
// 진입점 bash-gate.ts 가 이 파일을 node 로 띄운다. 판정 범위를 넓히면 lib/bash-rules.ts 의 사전 확인도 함께 넓힌다.

import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { limitStateWait } from "../scripts/lib/state-layout.ts"
import { executed, layers, Lexer } from "./block-unqueued-heavy.ts"
import { isUnattended } from "./lib/unattended.ts"
import { directRun, hookInvocation } from "./shell-text.ts"

const FOLDER = "tool-results"
const SESSION_FOLDER = /^\/[^/]+\/[^/]+\/tool-results$/
const ASSIGNMENT = /^([A-Za-z_]\w*)(\+?)=([^]*)$/
const VARIABLE = /\$(?:\{([A-Za-z_]\w*)(?::?-([^{}]*))?\}|([A-Za-z_]\w*))/g
// `<<`, `<<<`, `<( )`, `<&`, `<>` 가 아닌 `<`. Lexer 는 리다이렉션의 대상을 버리므로 공백으로 바꿔 인자로 읽게 한다
const INPUT = /(?<!<)<(?![<(&>])/g

const DECLARES = new Set(["export", "declare", "typeset", "local", "readonly"])
const TEXT_ONLY = new Set(["echo", "print", "printf", "basename", "dirname", ":", "true"])
const MESSENGERS = /^(?:git|gh|orca|orch)$/
// 값이 경로가 아니라 글이나 무늬인 옵션
const TEXT_OPTION = /^--(?:exclude|exclude-dir|include|ignore|ignore-dir|glob|iglob|regexp|expression)$/
const FIND_PICK = /^-i?(?:path|name|wholename|regex|lname)$/
const FIND_NEGATION = /^(?:!|-not|-prune)$/
const RG_GLOB = /^(?:-g|--i?glob)$/
// 이름이 같은 grep 옵션은 값을 받지 않아 도구마다 따로 둔다
const VALUED: Record<string, RegExp> = {
  rg: /^(?:-[gtTErMjd]|--(?:type|type-not|encoding|replace|max-columns|max-depth|max-filesize|threads|sort|sortr|color|engine))$/,
  awk: /^-[Fv]$/,
  gawk: /^-[Fv]$/,
}
// 첫 위치 인자가 검색어나 스크립트인 명령과, 그것을 옵션으로 이미 준 것
const SEARCHERS = /^(?:[ef]?grep|zgrep|rg|sed|gsed|awk|gawk|jq)$/
const SCRIPT_GIVEN = /^-[a-zA-Z]*[ef]|^--(?:regexp|expression|file|files)(?:=|$)/
const JQ_SCRIPT_GIVEN = /^-[a-zA-Z]*f|^--from-file(?:=|$)/
const COUNT_OPTION = /^(?:-[a-zA-Z]*[ABCm]|--(?:(?:after-|before-)?context|max-count))$/
const MESSAGE_FLAG = /^(?:-[a-z]*m|-[bt]|--(?:message|body|title|subject|text|spec))$/

const reasonOf = (path: string) =>
  `orch: Claude 가 저장한 도구 출력 \`${path}\` 을 셸 명령으로 읽으면 Claude Code 가 작업 폴더 밖의 민감한 파일로 보고 권한 화면을 띄울 수 있다. ` +
  "worker 와 메인 코디네이터는 누가 답할 때까지 멈추고, 하위 에이전트가 써도 같다. " +
  "Read 도구로 읽고, 길면 offset 과 limit 으로 나눠 읽는다. " +
  "셸로 다시 가공해야 하면 원래 명령의 출력을 처음부터 세션 임시 폴더의 파일로 저장해 그 파일을 쓴다."

type Vars = Map<string, string>
type Words = (typeof Lexer.prototype.commands)[number]["words"]

function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

// 설정 폴더마다의 projects. 심볼릭 링크를 푼 자리도 넣는다
function projectFolders(): string[] {
  const folders = [process.env.CLAUDE_CONFIG_DIR, join(homedir(), ".claude")].filter((dir) => dir !== undefined && dir !== "").map((dir) => resolve(String(dir), "projects"))
  return [...new Set(folders.flatMap((folder) => [folder, realPath(folder)]))]
}

function expand(text: string, vars: Vars): string {
  return text.replace(VARIABLE, (all, braced?: string, fallback?: string, plain?: string) => {
    const name = braced ?? plain ?? ""
    // 앞선 cd 가 바꾸는 값이라 훅의 환경 변수로 풀지 않는다
    if (name === "OLDPWD" || name === "PWD") return vars.get(name) ?? all
    return (vars.get(name) ?? process.env[name]) || (fallback === undefined ? (vars.get(name) ?? all) : expand(fallback, vars))
  })
}

// 상대 경로인데 기준 폴더를 모르거나 모르는 값으로 시작하면 null 이다
function pathOf(text: string, dir: string | null): string | null {
  if (text === "~" || text.startsWith("~/")) return join(homedir(), text.slice(1))
  if (text.startsWith("/")) return resolve(text)
  return dir === null || /^[$`]/.test(text) ? null : resolve(dir, text)
}

// 이름만 적은 폴더(named)는 `<프로젝트>/<세션>` 바로 아래일 때만 저장된 출력이다
function isSaved(path: string, folders: string[], named: boolean): boolean {
  const at = `${path}/`.indexOf(`/${FOLDER}/`)
  if (at < 0) return false
  const folder = path.slice(0, at + 1 + FOLDER.length)
  const inside = [folder, realPath(folder)].some((one) =>
    folders.some((projects) => one.startsWith(`${projects}/`) && !/\s/.test(one.slice(projects.length)) && (!named || SESSION_FOLDER.test(one.slice(projects.length)))),
  )
  // 폴더 이름과 파일 이름에는 공백이 없다. 공백이 있으면 경로로 시작하는 글이다
  return inside && !/\s/.test(path.slice(at))
}

type Reading = {
  // 경로가 아닌 낱말의 자리
  texts: Set<number>
  // 이 폴더를 고르는 무늬와, 그것을 찾는 폴더. 폴더를 적지 않았으면 지금 폴더다
  picked: string | undefined
  places: string[]
}

function readingOf(values: string[], program: string): Reading {
  const start = SEARCHERS.test(program) || program === "xargs" || program === "find" ? values.findIndex((value) => SEARCHERS.test(basename(value))) : -1
  const tool = start < 0 ? "" : basename(values[start])
  const texts = new Set<number>()
  for (const [i, value] of values.entries()) {
    const before = values[i - 1] ?? ""
    if (TEXT_OPTION.test(before) || (MESSENGERS.test(program) && MESSAGE_FLAG.test(before)) || (program === "find" && FIND_PICK.test(before))) texts.add(i)
    else if (i > start && VALUED[tool]?.test(before)) texts.add(i)
    else if (tool === "rg" && /^-g./.test(value)) texts.add(i)
    else if (tool !== "" && tool !== "jq" && i > start && /^-[a-zA-Z]*e$/.test(before)) texts.add(i)
    const flag = /^(--?[\w-]*)=/.exec(value)?.[1] ?? ""
    if (TEXT_OPTION.test(flag) || (MESSENGERS.test(program) && MESSAGE_FLAG.test(flag))) texts.add(i)
  }
  const isWord = (value: string, i: number) => i > start && (!value.startsWith("-") || values[i - 1] === "--") && !texts.has(i) && !(COUNT_OPTION.test(values[i - 1]) && /^\d+$/.test(value))
  if (tool !== "" && !values.some((value, i) => i > start && (tool === "jq" ? JQ_SCRIPT_GIVEN : SCRIPT_GIVEN).test(value))) texts.add(values.findIndex(isWord))
  let picked: string | undefined
  let places: string[] = []
  if (program === "find") {
    if (!values.some((value) => FIND_NEGATION.test(value))) picked = values.find((value, i) => FIND_PICK.test(values[i - 1] ?? "") && value.includes(FOLDER))
    const from = values.findIndex((value) => basename(value) === "find") + 1
    const starts = values.slice(from).filter((value) => !/^-[HLP]$/.test(value))
    const end = starts.findIndex((value) => /^[-(!]/.test(value))
    places = end < 0 ? starts : starts.slice(0, end)
  } else if (tool === "rg") {
    const globs = values.map((value, i) => (RG_GLOB.test(values[i - 1] ?? "") ? value : (/^--i?glob=([^]*)$/.exec(value)?.[1] ?? "")))
    picked = globs.find((glob) => glob.includes(FOLDER) && !glob.startsWith("!"))
    places = values.filter(isWord)
  }
  return { texts, picked, places: places.length > 0 ? places : ["."] }
}

// cd 와 pushd, popd 뒤의 폴더. 정확히 따라갈 수 없으면 null 이다
function movedTo(program: string, words: Words, values: string[], dir: string | null): string | null {
  const at = values.findIndex((value, i) => i > 0 && !/^-[LPe@]+$/.test(value) && value !== "--")
  if (at < 0) return program === "cd" ? homedir() : null
  if (program === "popd" || /^[-+]/.test(values[at]) || values[at] === "" || /[$`*?[{]/.test(values[at]) || words[at].text.includes("OLDPWD")) return null
  return pathOf(values[at], dir)
}

// 명령이 읽는 저장된 출력의 경로. 없으면 null 이다
function savedOutput(command: string, cwd: string | null, folders: string[], vars: Vars): string | null {
  const source = command.replace(INPUT, " ")
  const lexer = Lexer.read(source)
  if (!lexer) return null
  const dirs = new Map<number, string | null>()
  const dirOf = (scope: number): string | null => {
    const known = dirs.get(scope)
    if (known !== undefined) return known
    const parent = lexer.parents.get(scope)
    return parent === null || parent === undefined ? cwd : dirOf(parent)
  }
  // 작은따옴표로 연 낱말의 `$` 는 글자다
  const valueOf = (word: Words[number]) => (source[word.start] === "'" ? word.text : expand(word.text, vars))
  const assign = (words: Words) => {
    for (const word of words) {
      const [, name, more, value] = ASSIGNMENT.exec(valueOf(word)) ?? []
      if (name) vars.set(name, (more ? (vars.get(name) ?? "") : "") + value)
    }
  }
  for (const { words: all, scope, detached } of lexer.commands) {
    const { words } = executed(all)
    assign(all.slice(0, all.length - words.length))
    if (words.length === 0) continue
    if (DECLARES.has(words[0].text)) {
      assign(words.slice(1))
      continue
    }
    const { layers: inner, script } = layers(words)
    const nested = script === null ? null : savedOutput(script, dirOf(scope), folders, new Map(vars))
    if (nested) return nested
    const program = basename(inner.at(-1)?.[0].text ?? "")
    if (TEXT_ONLY.has(program)) continue
    const values = words.map(valueOf)
    const dir = dirOf(scope)
    const { texts, picked, places } = readingOf(values, program)
    const operands = values.includes("--") ? values.indexOf("--") : values.length
    for (const [i, value] of values.entries()) {
      const attached = /^-[\w-]*=([^]*)$/.exec(value)?.[1]
      const named = (attached ?? value) === FOLDER
      // `-` 하나, `--` 와 그 뒤의 낱말, `-` 로 시작하는 검색어는 값을 받는 옵션이 아니다
      const optionValue = attached !== undefined || (i - 1 < operands && !texts.has(i - 1) && /^-./.test(values[i - 1] ?? ""))
      const path = texts.has(i) || (named && optionValue) ? null : pathOf(attached ?? value, dir)
      if (path !== null && isSaved(path, folders, named)) return path
    }
    if (picked !== undefined) {
      const from = places.map((place) => pathOf(place, dir)).find((path) => path !== null && folders.some((projects) => `${path}/`.startsWith(`${projects}/`)))
      if (from) return resolve(from, picked)
    }
    // 새로 받은 값은 알 수 없다. 앞에서 대입한 값으로 읽지 않게 지운다
    if (words[0].text === "for" || words[0].text === "select") vars.set(values[1] ?? "", "")
    else if (words[0].text === "read" || words[0].text === "unset") for (const name of values.slice(1)) vars.set(name, "")
    if (/^(?:cd|pushd|popd)$/.test(program) && !detached) dirs.set(scope, movedTo(program, words, values, dir))
  }
  return null
}

// 훅 입력을 읽어 막을 때만 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export async function main(readInput?: () => string): Promise<number> {
  const call = hookInvocation(readInput?.())
  const found = call === null ? null : savedOutput(call.command, call.cwd, projectFolders(), new Map())
  if (call === null || found === null || !(await isUnattended(call.cwd))) return 0
  const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reasonOf(found) }
  await new Promise<void>((resolve) => process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n", () => resolve()))
  return 0
}

if (directRun(import.meta)) {
  limitStateWait()
  await main()
  // 시간을 넘긴 orca 조회가 훅을 붙잡지 않게 바로 끝낸다
  process.exit(0)
}
