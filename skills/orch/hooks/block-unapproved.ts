// PreToolUse(Bash) hook: 설정이 정한 명령(외부 게시, 운영 쓰기)을 사용자 승인 기록 없이 부르면 거부하고, 올릴 승인 카드 명령을 안내한다.
//
// 코디네이터가 카드를 올리지 않고 채팅 문장으로만 승인을 물은 일이 있었다(2026-12-28). 실행하는 순간에 승인 파일을 확인해 막는다.
// 승인의 규칙은 docs/features/board/board-approval/spec.md 가 갖는다. 어떤 명령인지는 설정이 정하고, 이 파일에는 도구 이름을 적지 않는다.
//
// 설정: approval 절의 commands 와 skip_options(lib/approval-config.ts). 머신 설정과 저장소 설정을 합친다.
//     commands 가 비었으면 아무것도 하지 않는다.
//     저장소 설정은 명령이 도는 폴더, 세션을 띄운 폴더, 명령 안에서 cd 로 옮긴 폴더의 것을 모두 본다.
//     저장소 설정 파일을 다시 읽어도 열리지 않으면 명령을 막는다. 값이 틀리면 systemMessage 로 이유를 알리고 그 값 없이 판정한다.
//
// 판정: 명령을 단순 명령으로 나눠(block-unqueued-heavy.ts 의 Lexer) 실제로 실행되는 낱말을 꼴과 견준다(core/approval-command.ts).
//     앞의 대입, 제어문, 실행 도구(sudo, timeout 등), 대기열(`orch slot heavy --`), 함수 본문, `sh -c`, `eval`, `trap` 의 글, `$( )` 안도 본다. 따옴표 안의 글, 주석, heredoc 본문은 보지 않는다.
//     skip_options 의 옵션(`--dry-run`, `--help`)이 있으면 통과한다.
//     맞는 승인이 있으면 그 승인에 쓴 시각을 적고 통과시킨다. 명령 하나에 승인 하나를 쓴다. 인정하는 승인과 기한은 core/approvals.ts 의 runGrant 다.
//     명령이 실패해도 승인은 돌아오지 않는다. 실패로 보여도 이미 올라갔을 수 있어, 같은 글이 두 번 올라가는 것보다 다시 묻는 쪽을 고른다(스펙 DECISION28).
//     반복문, 함수, trap 안의 명령은 승인이 있어도 거부한다. 승인 하나로 여러 번 돌 수 있다.
//     걸린 명령(MAX_CALLS)이나 cd 로 옮긴 폴더(MAX_FOLDERS)가 상한을 넘으면 다 보지 못하므로 거부하고, 나눠 부르게 한다.
//     승인 파일을 읽거나 쓰지 못하면 거부한다. 판정 중의 예외와 시간 초과도 거부다(시간 초과는 진입점 bash-gate.ts 가 거부로 바꾼다).
//
// worker: worker 터미널은 승인을 쓰지 못한다(스펙 DECISION4, DECISION21). 지시서의 permissions 가 이미 허락한 GitHub 동작만 통과하고, 나머지는 코디네이터에게 묻게 한다.
//     worker 가 올린 카드도 승인이 아니다. 띄운 기록(lib/launch/launched.ts)이나 Orca 의 active worker 목록에 있는 터미널을 worker 로 본다. 확인하지 못하면 거부한다.
//
// 판정하지 못하는 것: 스크립트 파일이나 다른 프로그램 안의 호출, xargs, find -exec, 변수에 든 명령, 셸에 넘기는 heredoc 본문, 웹 화면, 설정에 적은 이름과 다른 이름의 사본.
//     `env -S`, `sudo 이름=값 명령`, `node --옵션 <경로>/orch.ts slot heavy --`, 값을 띄어 쓴 sudo 옵션(`-u` 와 `-g` 제외), `sh -c` 안의 cd 로 옮긴 저장소의 설정. 앞서 내보낸 변수에 `export` 없이 다시 넣은 값.
//     `--text --help` 처럼 다른 옵션의 값으로 쓴 이름은 skip_options 의 옵션으로 읽는다. 띄어 쓴 `--dry-run "$X"` 의 변수는 값이 아니라 다음 인자로 본다.
//     앞부분 뒤에 이어지는 인자의 내용(본문 파일 등), 명령이 읽는 설정 파일과 폴더가 정하는 대상.
// 무심코 부르는 것을 막는 장치이고 보안 경계가 아니다.
//
// 사전 확인(lib/bash-rules.ts)이 gatedCalls 를 훅 프로세스에서 바로 부른다. 그래서 무거운 import 는 판정에 걸린 뒤에 한다.

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { covers, isBareOption, isSecretArgument, isSecretAssignment, literalAt, plainAssignment, shapeEnd, skipsRun, type GatedCall } from "../scripts/core/approval-command.ts"
import type { ApprovalFile } from "../scripts/core/approvals.ts"
import { ASSIGNMENT, programName } from "../scripts/core/shell-args.ts"
import type { Permission } from "../scripts/lib/spec/spec-frontmatter.ts"
import { commandAt, inSlot, layers, Lexer, Scripts, type Word } from "./block-unqueued-heavy.ts"
import { ConfigUnreadable } from "./lib/repo-config.ts"
import { approvalSettings, sessionDirs, type ApprovalSettings } from "./lib/approval-config.ts"
import { expandHome } from "./lib/repo-config.ts"
import { directRun, hookInvocation, mask, stripHeredocs } from "./shell-text.ts"

// worker 조회의 한도. 승인 파일 잠금을 기다리는 5초를 더해도 규칙의 제한 시간(bash-gate.ts 의 RULE_LIMIT_MS) 안에 끝나게 한다
const LOOKUP_MS = 4_000
const STATE_WAIT_MS = 1_000
// 한 명령에서 볼 cd 와 걸린 명령의 수. 되풀이한 긴 글에서 시간이 제곱으로 늘지 않게 한다
const MAX_FOLDERS = 20
const MAX_CALLS = 50

// repeated 는 반복문, 함수, trap 안이라 여러 번 돌 수 있는가다
type Found = GatedCall & { repeated: boolean }

// 앞선 cd 가 글자 그대로 적은 폴더들. 차례로 옮겨 간 것으로 읽는다. cut 은 상한을 넘어 다 보지 못했는가다
function movedFolders(lexer: Lexer | null, cwd: string): { folders: Set<string>; cut: boolean } {
  const folders = new Set<string>()
  let now = cwd
  for (const { words } of lexer?.commands ?? []) {
    const { at } = commandAt(words)
    if (words[at]?.text !== "cd" && words[at]?.text !== "pushd") continue
    const target = words.slice(at + 1).find(({ text }) => !text.startsWith("-"))
    if (!target || !lexer || (!target.text.startsWith("~") && !literalAt(lexer.src, target.start))) continue
    now = resolve(now, expandHome(target.text))
    if (folders.size >= MAX_FOLDERS && !folders.has(now)) return { folders, cut: true }
    folders.add(now)
  }
  return { folders, cut: false }
}

const FUNCTION = /(?<![=$])\([ \t]*\)|(?:^|[\s;&|{(])function[ \t]/

// 명령에 붙은 환경 변수. 이름이 비밀값인 것은 빼고, 값을 알 수 없거나 비밀값을 가려낼 수 없는 것이 있으면 null 이다
function assignmentsOf(words: Word[], src: string): string[] | null {
  const found = new Map<string, string>()
  for (const { text, start } of words) {
    if (!ASSIGNMENT.test(text) || isSecretAssignment(text)) continue
    const plain = literalAt(src, start) ? plainAssignment(text) : null
    if (plain === null) return null
    found.set(text.slice(0, text.indexOf("=")), plain)
  }
  return [...found.values()]
}

// 바깥에서 붙은 환경 변수에 안쪽 것을 덮는다
function mergeEnv(outer: readonly string[] | null, inner: readonly string[] | null): string[] | null {
  if (outer === null || inner === null) return null
  return [...new Map([...outer, ...inner].map((word) => [word.slice(0, word.indexOf("=")), word])).values()]
}

const PREFIXES = new Set(["coproc", "builtin", "noglob", "nocorrect"])

// 셸 낱말을 뺀 첫 낱말의 자리. `function 이름 { 명령` 과 `repeat 3 명령` 은 명령까지 한 묶음이다
function programAt(words: Word[]): number {
  let { at } = commandAt(words)
  for (;;) {
    const text = words[at]?.text ?? ""
    if (text === "function" || text === "repeat") at = commandAt(words, at + 2).at
    else if (PREFIXES.has(text)) at = commandAt(words, at + 1).at
    else return at
  }
}

// 실행 도구를 벗긴 자리들. 대기열로 감싼 `orch slot heavy -- 명령` 의 안쪽도 본다
function layersOf(words: Word[], at: number): { starts: number[]; script: Word | null } {
  const outer = layers(words, at)
  // inSlot 은 `node <경로>/orch.ts slot heavy` 도 받으려고 앞 낱말 하나를 넘긴다. 그 낱말이 실행기일 때만 대기열이다
  const slot = outer.starts.find((from) => inSlot(words, from) && (words[from + 1].text === "slot" || /^(?:node|bun|tsx|deno)$/.test(programName(words[from].text))))
  const dash = slot === undefined ? -1 : words.findIndex((word, i) => i > slot && word.text === "--")
  if (dash < 0) return outer
  const inner = layers(words, dash + 1)
  return { starts: [...outer.starts, ...inner.starts], script: inner.script }
}

// eval 은 인자를 모두 공백으로 이어 돌린다
function joined(words: Word[]): Word | null {
  if (words.length < 2) return words[0] ?? null
  const spans: Word["spans"][number][] = []
  let text = ""
  for (const word of words) {
    if (text !== "") text += " "
    for (const span of word.spans) spans.push({ ...span, from: span.from + text.length, to: span.to + text.length })
    text += word.text
  }
  return { start: words[0].start, text, shown: "", spans }
}

// 원문의 자리가 반복문 안인가. 조건에 든 명령 치환은 lexer.commands 에 while 보다 먼저 나오므로 차례가 아니라 자리로 본다.
// `case` 의 갈래 이름 `done` 은 반복문의 끝과 구별하기 어렵다(`done|failed)`, `"done")`). case 가 있으면 마지막 done 만 끝으로 보고 넓게 막는다
function loopsOf(lexer: Lexer): (start: number) => boolean {
  const marks: { start: number; opens: boolean }[] = []
  let cases = false
  for (const { words } of lexer.commands) {
    const at = programAt(words)
    for (const [i, { text, start }] of words.slice(0, at).entries()) {
      if (text !== "while" && text !== "until" && text !== "repeat") continue
      marks.push({ start, opens: true })
      // `repeat 3 명령` 은 done 없이 그 명령에서 끝난다
      const body = text === "repeat" ? words[i + 2]?.text : undefined
      const last = words[words.length - 1]
      if (body !== undefined && body !== "do" && body !== "{") marks.push({ start: last.start + last.text.length, opens: false })
    }
    const first = words[at]
    if (first?.text === "case") cases = true
    else if (first?.text === "for" || first?.text === "select") marks.push({ start: first.start, opens: true })
    else if (first?.text === "done") marks.push({ start: first.start, opens: false })
  }
  marks.sort((a, b) => a.start - b.start)
  const end = cases ? marks.findLastIndex(({ opens }) => !opens) : -1
  const ranges: { from: number; to: number }[] = []
  let depth = 0
  for (const [i, { start, opens }] of marks.entries()) {
    if (opens) {
      if (depth++ === 0) ranges.push({ from: start, to: Infinity })
    } else if (cases ? i === end && depth > 0 : depth > 0 && --depth === 0) {
      ranges[ranges.length - 1].to = start
      depth = 0
    }
  }
  return (start) => ranges.some(({ from, to }) => from <= start && start <= to)
}

const DECLARES = new Set(["declare", "typeset", "local", "readonly"])

// 뒤의 명령에 넘어가게 내보낸 환경 변수
const exportsOf = (words: Word[], at: number): Word[] =>
  words[at]?.text === "export" || (DECLARES.has(words[at]?.text ?? "") && words.some(({ text }) => /^-\w*x/.test(text))) ? words.slice(at + 1).filter(({ text }) => ASSIGNMENT.test(text)) : []

// 다시 명령으로 읽을 글(`sh -c`, eval, trap)과 그 글을 이룬 낱말
function scriptOf(words: Word[], at: number, script: Word | null): { text: Word; parts: Word[] } | null {
  const first = words[at]?.text
  if (first !== "eval" && first !== "trap") return script && { text: script, parts: [script] }
  const rest = words.slice(at + 1)
  while (rest[0]?.text.startsWith("-")) rest.shift()
  const parts = first === "trap" ? rest.slice(0, 1) : rest
  const text = joined(parts)
  return text && { text, parts }
}

// scan.cut 은 상한을 넘어 다 보지 못했는가다
type Scan = { settings: ApprovalSettings; scripts: Scripts; known: Map<Lexer, Found[]>; cut: boolean }

// 글 하나에서 실행되는 명령 가운데 꼴에 맞는 것. 같은 글을 `sh -c` 로 두 번 돌리면 두 번 낸다
function callsIn(lexer: Lexer | null, scan: Scan): Found[] {
  if (!lexer) return []
  const { settings } = scan
  const before = scan.known.get(lexer)
  if (before) return before
  const found: Found[] = []
  scan.known.set(lexer, found)
  const { src } = lexer
  const exported: Word[] = []
  let inLoop: ((start: number) => boolean) | null = null
  const repeats = (start: number) => (inLoop ??= loopsOf(lexer))(start)
  for (const { words } of lexer.commands) {
    if (found.length >= MAX_CALLS) {
      scan.cut = true
      break
    }
    const at = programAt(words)
    exported.push(...exportsOf(words, at))
    const { starts, script } = layersOf(words, at)
    const again = scriptOf(words, at, script)
    const inside = again ? callsIn(scan.scripts.read(again.text), scan) : []
    if (again && inside.length > 0) {
      const outer = assignmentsOf([...exported, ...words.slice(0, words.indexOf(again.parts[0]))], src)
      // 바깥 셸이 글 안의 변수를 먼저 펼치면 안쪽 낱말의 값을 알 수 없다
      const sure = again.parts.every((word) => literalAt(src, word.start))
      // trap 은 신호가 올 때마다 돈다
      const repeated = words[at]?.text === "trap" || repeats(again.text.start)
      found.push(...inside.map((call) => ({ ...call, env: mergeEnv(outer, call.env), literal: sure ? call.literal : 0, repeated: call.repeated || repeated })))
    }
    const start = starts.find((from) => settings.shapes.some((shape) => shapeEnd(shape, (i) => words[i]?.text, from) !== null))
    if (start === undefined) continue
    const shape = settings.shapes.filter((one) => shapeEnd(one, (i) => words[i]?.text, start) !== null).reduce((a, b) => (b.length > a.length ? b : a))
    const run = words.slice(start)
    const texts = run.map((word) => word.text)
    if (skipsRun(texts, settings.skip, (i) => literalAt(src, run[i].start))) continue
    const unknown = run.findIndex((word) => !literalAt(src, word.start))
    found.push({ shape, words: texts, literal: unknown < 0 ? texts.length : unknown, env: assignmentsOf([...exported, ...words.slice(0, start)], src), repeated: repeats(run[0].start) })
  }
  if (found.length > 0 && FUNCTION.test(mask(stripHeredocs(src)))) for (const call of found) call.repeated = true
  return found
}

// 이 명령에 걸리는 설정. 명령이 도는 폴더, 세션을 띄운 폴더, 명령 안에서 cd 로 옮긴 폴더의 것을 합친다.
// 규칙이 실패했을 때 막을지 정하는 곳(lib/bash-rules.ts 의 approvalOn)도 이 범위를 쓴다. cut 은 폴더가 상한을 넘었는가다
export function settingsFor(command: string, cwd: string): { settings: ApprovalSettings; cut: boolean } {
  const { folders, cut } = /cd|pushd/.test(command) ? movedFolders(Lexer.read(command), cwd) : { folders: [], cut: false }
  return { settings: approvalSettings([...sessionDirs(cwd), ...folders]), cut }
}

// 승인이 있어야 도는 명령과 설정의 문제. cut 이면 명령이나 폴더가 상한을 넘어 다 보지 못했다
export function gatedCalls(command: string, cwd: string): { calls: Found[]; problems: string[]; cut: boolean } {
  const { settings, cut } = settingsFor(command, cwd)
  const scan: Scan = { settings, scripts: new Scripts(), known: new Map(), cut }
  const calls = settings.shapes.length > 0 ? callsIn(Lexer.read(command), scan) : []
  return { calls, problems: settings.problems, cut: scan.cut }
}

// ---- worker ----------------------------------------------------------------------------------------------------

// handles 가운데 worker 터미널과 그 dispatch. 확인하지 못하면 이유 글이다. 띄운 기록에는 끝난 worker 도 남아 있다.
// 응답 끝의 알림(approval-ask-notice.ts)도 부른다
export async function workersAmong(handles: string[], dirs: string[]): Promise<Map<string, string | null> | string> {
  const { allLaunches } = await import("../scripts/lib/launch/launched.ts")
  const { activeWorkers } = await import("../scripts/lib/worker/worker-terminal.ts")
  const found = new Map<string, string | null>()
  if (handles.length === 0) return found
  for (const dir of dirs) for (const { terminal, dispatch } of allLaunches(dir)) if (terminal && handles.includes(terminal) && !found.has(terminal)) found.set(terminal, dispatch)
  const active = await activeWorkers(
    handles.filter((handle) => !found.has(handle)),
    { deadline: Date.now() + LOOKUP_MS },
  )
  if (!active.ok) return active.error
  for (const [handle, { dispatchId }] of active.found) found.set(handle, dispatchId)
  return found
}

// 지시서의 permissions 가 허락하는 명령. 동작은 lib/spec/spec.ts 의 permissionsOf 문구와 같고, 이 작업의 브랜치나 PR 인지는 보지 않는다
const PERMITTED: Record<Permission, string[]> = {
  push: ["git push"],
  "pr-create": ["gh pr create", "gh pr new", "gh pr edit"],
  "pr-ready": ["gh pr ready"],
  "ci-rerun": ["gh run rerun", "orch ci log"],
  "review-comment": ["gh pr review"],
  "pr-comment": ["gh pr comment"],
}
// review-comment 는 COMMENT 리뷰만 허락한다. 붙여 쓴 짧은 옵션은 값을 받는 b, F, R 앞까지 본다
const VERDICT = /^(?:--(?:approve|request-changes)(?:=|$)|-[ch]*[ar])/

// 이 worker 의 지시서가 허락한 동작. 프론트매터가 없는 옛 지시서의 `허락:` 줄은 자연어라 명령과 이을 수 없어 빈 목록이다
async function permissionsOf(dispatch: string | null, dirs: string[]): Promise<readonly Permission[]> {
  const { readLaunch } = await import("../scripts/lib/launch/launched.ts")
  const { readSpecFrontmatter } = await import("../scripts/lib/spec/spec-frontmatter.ts")
  for (const dir of dispatch ? dirs : []) {
    const spec = readLaunch(dir, dispatch ?? "")?.spec
    if (!spec) continue
    try {
      const read = readSpecFrontmatter(readFileSync(spec, "utf8"))
      return read.format === "frontmatter" ? read.meta.permissions : []
    } catch {
      return []
    }
  }
  return []
}

const permitted = (call: GatedCall, permissions: readonly Permission[]): boolean =>
  permissions.some(
    (permission) =>
      PERMITTED[permission].some((shape) => shapeEnd(shape.split(" "), (i) => call.words[i]) !== null) && !(permission === "review-comment" && call.words.some((word) => VERDICT.test(word))),
  )

// ---- 안내 ------------------------------------------------------------------------------------------------------

const LONG_WORD = 1_500

// 카드에 묶을 앞부분. 명령 전체가 글자 그대로면 전체다. 변수, 비밀값, 아주 긴 글이 있으면 그 앞까지이고, 대상이 남지 않으면 null 이다
function boundWords(call: GatedCall): string[] | null {
  if (call.env === null) return null
  const cut = call.words.findIndex((word) => word.length > LONG_WORD || isSecretArgument(word))
  let end = Math.min(call.literal, cut < 0 ? call.words.length : cut)
  if (end < call.words.length) while (end > 0 && isBareOption(call.words[end - 1])) end--
  const words = [...call.env, ...call.words.slice(0, end)]
  return covers(words, call) ? words : null
}

const SHOWN_WORDS = 20
const SHOWN_LENGTH = 80

// 카드에 묶이지 않은 뒤의 인자. 대상을 바꾸는 옵션이 숨지 않게 사용자에게 보인다. 비밀값은 이름만 남긴다
function leftOver(words: readonly string[]): string {
  const shown: string[] = []
  for (let i = 0; i < words.length && shown.length < SHOWN_WORDS; i++) {
    const word = words[i].replace(/\s+/g, " ")
    if (isSecretArgument(word)) {
      shown.push(`${/^--?[\w-]+/.exec(word)?.[0] ?? ""}(비밀값)`)
      // 띄어 쓴 값도 숨긴다. 다음 낱말이 옵션이면 값이 없는 옵션이다
      if (isBareOption(word) && !words[i + 1]?.startsWith("-")) i++
    } else shown.push(word.length > SHOWN_LENGTH ? `${word.slice(0, SHOWN_LENGTH / 2)}…(${words[i].length}자)` : word)
  }
  return shown.join(" ") + (words.length > SHOWN_WORDS ? " …" : "")
}

type Quote = (word: string) => string

// 그대로 부를 수 있는 카드 명령. 미리보기는 실행할 명령을 적은 글이다. nth 는 한 호출에서 같은 명령이 나온 차례다. 차례마다 id 가 달라야 승인을 그 수만큼 모은다
function addCommand(call: GatedCall, words: string[], nth: number, commandText: (words: readonly string[]) => string, quote: Quote): string {
  const text = commandText(words)
  const shape = call.shape.join(" ")
  const rest = leftOver(call.words.slice(words.length - (call.env?.length ?? 0)))
  const target = commandText(words.slice((call.env?.length ?? 0) + (shapeEnd(call.shape, (i) => call.words[i]) ?? 0))) || shape
  const slug = shape.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "")
  const id = `run-${slug}-${createHash("sha256")
    .update(JSON.stringify([call.env, call.words, nth]))
    .digest("hex")
    .slice(0, 8)}`
  const preview = ["# 실행할 명령", "", "~~~~text", text, "~~~~", ...(rest ? ["", "승인에 묶지 않고 뒤에 이어지는 인자:", "", "~~~~text", rest, "~~~~"] : [])].map(quote).join(" ")
  return [
    `p="$(mktemp -d)/run.md" && printf '%s\\n' ${preview} > "$p" && orch board approval add ${id} --kind real --preview "$p"`,
    `--title ${quote(`${shape} 실행`)} --target=${quote(target)} --change ${quote(`${shape} 를 한 번 실행한다`)}`,
    `--rollback ${quote("되돌리는 법을 적지 않았다. 필요하면 고쳐 달라고 답한다")} --then-run ${quote(text)}`,
    // 종류를 바꿔 --change 를 빼도 남게 승인 뒤 할 일에 적는다
    ...(rest ? [`--then ${quote(`묶이지 않은 뒤의 인자: ${rest}`)}`] : []),
  ].join(" ")
}

// 이 명령에 묶인 가장 새 카드의 상태에 맞는 안내. again 이면 카드를 새로 올려야 한다
function cardNote(file: ApprovalFile | null, call: GatedCall, grantOf: (entry: ApprovalFile["entries"][number]) => string): { text: string; again: boolean } {
  const card = file?.entries.findLast((entry) => entry.thenRun && covers(entry.thenRun, call) && grantOf(entry) !== "refused")
  if (!card) return { text: "이 명령에 묶인 승인이 없다.", again: true }
  switch (grantOf(card)) {
    case "ready":
      return { text: `카드 ${card.id} 의 승인은 쓸 수 있지만 이 호출에는 승인이 더 있어야 한다.`, again: true }
    case "waiting":
      return {
        text: `카드 ${card.id} 가 사용자의 답을 기다린다. 채팅이나 선택 질문에서 승인받았으면 \`orch board approval cancel ${card.id} --reason chat\` 으로 닫고 같은 명령을 다시 부른다.`,
        again: false,
      }
    case "unchecked":
      return {
        text: `카드 ${card.id} 는 승인됐지만 확인을 거치지 않았다. \`orch board approval check ${card.id} --version ${card.version}\` 이 APPROVAL-OK 를 내면 같은 명령을 다시 부른다.`,
        again: false,
      }
    case "ran":
      return { text: `카드 ${card.id} 의 승인은 ${card.ranAt} 에 이미 썼다. 앞 실행이 실패로 보여도 반영됐을 수 있으니 결과를 먼저 확인하고, 다시 해야 하면 새로 승인받는다.`, again: true }
    case "expired":
      return { text: `카드 ${card.id} 의 승인은 하루가 지나 쓸 수 없다. 새로 승인받는다.`, again: true }
    default:
      return { text: `카드 ${card.id} 의 승인은 worker 터미널이 올린 것이라 쓸 수 없다.`, again: true }
  }
}

const HEAD = (call: GatedCall) => `orch: \`${call.shape.join(" ")}\` 명령은 사용자 승인 기록이 있어야 실행한다(설정 approval.commands).`

const TOO_MANY = `orch: 한 호출에서 확인할 수 있는 수(승인이 있어야 도는 명령 ${MAX_CALLS}개, cd 로 옮기는 폴더 ${MAX_FOLDERS}개)를 넘어 승인이 필요한지 다 확인하지 못해 막았다. 명령을 나눠 부른다.`

// ---- 판정 ------------------------------------------------------------------------------------------------------

async function decide(found: Found[], cwd: string): Promise<string | null> {
  const { pickGrants, applyRan, runGrant } = await import("../scripts/core/approvals.ts")
  const { commandText, readApprovals, updateApprovals } = await import("../scripts/lib/board/approvals.ts")
  const { shQuote } = await import("../scripts/lib/py.ts")
  const dirs = [...new Set(sessionDirs(cwd))]
  const files = dirs.map((dir): { dir: string; file: ApprovalFile | null; error: string } => {
    try {
      return { dir, file: readApprovals(dir), error: "" }
    } catch (error) {
      return { dir, file: null, error: error instanceof Error ? error.message : String(error) }
    }
  })
  const now = new Date()
  const caller = process.env.ORCA_TERMINAL_HANDLE || null
  const raisers = files.flatMap(
    ({ file }) => file?.entries.filter((entry) => entry.thenRun && entry.terminal && found.some((call) => covers(entry.thenRun ?? [], call))).map((entry) => entry.terminal ?? "") ?? [],
  )
  const workers = await workersAmong([...new Set([...(caller ? [caller] : []), ...raisers])], dirs)
  if (typeof workers === "string") return `${HEAD(found[0])} worker 터미널인지 확인하지 못해 승인을 쓰지 않았다(${workers}). 잠시 뒤 같은 명령을 다시 부른다.`

  if (caller && workers.has(caller)) {
    const permissions = await permissionsOf(workers.get(caller) ?? null, dirs)
    const left = found.find((call) => !permitted(call, permissions))
    return left
      ? `${HEAD(left)} worker 는 승인을 올리거나 쓰지 못하고, 이 지시서의 permissions 에도 이 동작이 없다. 실행할 명령과 대상, 올릴 글을 \`orch worker ask\` 로 코디네이터에게 보내 맡긴다.`
      : null
  }

  const repeated = found.find((call) => call.repeated)
  if (repeated) return `${HEAD(repeated)} 반복문, 함수, trap 안에서는 승인 하나로 여러 번 돌 수 있어 승인이 있어도 막는다. 실행할 명령을 하나씩 풀어 바로 부른다.`

  const usable = (entry: ApprovalFile["entries"][number]) => !entry.terminal || !workers.has(entry.terminal)
  for (const { dir, file } of files) {
    if (!file || !("entries" in pickGrants(file, found, now, usable))) continue
    // 다른 세션이 먼저 썼을 수 있어 잠금 안에서 다시 고른다
    const used = updateApprovals(dir, (latest, at) => {
      const picked = pickGrants(latest, found, at, usable)
      return "entries" in picked ? { file: applyRan(latest, picked.entries, at), result: true } : { file: latest, result: false }
    })
    if (used) return null
  }

  const broken = files.filter(({ error }) => error !== "")
  if (broken.length > 0)
    return `${HEAD(found[0])} 승인 파일을 읽지 못해 막았다: ${broken.map(({ error }) => error).join(", ")}. 카드를 새로 올리면(\`orch board approval add\`) 깨진 파일을 옮기고 다시 시작한다.`

  const file = files[0].file
  const picked = file ? pickGrants(file, found, now, usable) : { missing: found[0] }
  const call = "missing" in picked ? picked.missing : found[0]
  const several = found.length > 1 ? " 한 호출에 이런 명령이 여럿이면 승인도 명령마다 하나씩 있어야 한다." : ""
  const note = cardNote(file, call, (entry) => (file ? (usable(entry) || runGrant(file, entry, now) !== "ready" ? runGrant(file, entry, now) : "worker") : "refused"))
  if (!note.again) return `${HEAD(call)}${several} ${note.text}`
  const words = boundWords(call)
  const same = JSON.stringify([call.env, call.words])
  const nth = found.slice(0, found.indexOf(call as Found)).filter((one) => JSON.stringify([one.env, one.words]) === same).length
  if (!words)
    return `${HEAD(call)}${several} ${note.text} 대상이 변수나 명령 치환이거나, 비밀값 뒤에 있거나, 앞에 적은 옵션이 뒤에 또 있어 승인과 묶을 수 없다. 환경 변수와 대상을 글자 그대로 앞에 적고, 비밀값과 본문 같은 긴 글은 그 뒤에 두어 다시 부르면 올릴 카드 명령을 안내한다.`
  return (
    `${HEAD(call)}${several} ${note.text} 아래 명령으로 카드를 올리고 채팅에도 한 줄 알린 뒤 답을 기다린다. ` +
    "외부에 보이는 글이면 content-preview 로 만든 HTML 을 --preview 로 주고 --kind post 로 바꾼다(--target, --change, --rollback 은 뺀다). " +
    "승인되면 `orch board approval check <id> --version <신호의 버전>` 이 통과한 뒤, 채팅이나 선택 질문에서 승인받았으면 `orch board approval cancel <id> --reason chat` 뒤에 같은 명령을 다시 부른다. " +
    `승인은 --then-run 에 적은 앞부분과 낱말이 같은 명령에 한 번만 쓴다.\n\n${addCommand(call, words, nth, commandText, shQuote)}`
  )
}

const write = (value: unknown) => new Promise<void>((done) => process.stdout.write(JSON.stringify(value) + "\n", () => done()))

// 훅 입력을 읽어 막을 때 거절 JSON 을, 읽지 못한 설정이 있으면 systemMessage 를 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export async function main(readInput: () => string = () => readFileSync(0, "utf8")): Promise<number> {
  const invocation = hookInvocation(readInput())
  if (!invocation) return 0
  let checked: ReturnType<typeof gatedCalls>
  try {
    checked = gatedCalls(invocation.command, invocation.cwd)
  } catch (error) {
    if (!(error instanceof ConfigUnreadable)) throw error
    await write({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: error.message } })
    return 0
  }
  const { calls, problems, cut } = checked
  let reason: string | null = null
  try {
    if (cut) reason = TOO_MANY
    else if (calls.length > 0) reason = await decide(calls, invocation.cwd)
  } catch (error) {
    reason = `${HEAD(calls[0])} 승인을 확인하다 오류가 나 막았다: ${error instanceof Error ? error.message : String(error)}`
  }
  if (reason !== null) await write({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } })
  else if (problems.length > 0)
    await write({ systemMessage: `orch: 승인이 있어야 도는 명령의 설정(approval)을 읽지 못한 곳이 있어 그 설정 없이 통과시켰다. 켜져 있던 것인지 확인하고 고친다: ${problems.join("; ")}` })
  return 0
}

// 사전 확인이 이 파일을 require 로 읽으므로 최상위 await 를 쓰지 않는다
if (directRun(import.meta)) {
  void import("../scripts/lib/state-layout.ts")
    .then(({ limitStateWait }) => limitStateWait(STATE_WAIT_MS))
    .then(() => main())
    // 시간을 넘긴 orca 조회가 훅을 붙잡지 않게 바로 끝낸다
    .then((code) => process.exit(code))
}
