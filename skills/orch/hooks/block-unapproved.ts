// PreToolUse(Bash) hook: 설정이 정한 명령(외부 게시, 운영 쓰기)을 사용자 승인 기록 없이 부르면 거부하고, 올릴 승인 카드 명령을 안내한다.
//
// 코디네이터가 카드를 올리지 않고 채팅 문장으로만 승인을 물은 일이 있었다(2026-12-28). 실행하는 순간에 승인 파일을 확인해 막는다.
// 승인의 규칙은 docs/features/board/board-approval/spec.md 가 갖는다. 어떤 명령인지는 설정이 정하고, 이 파일에는 도구 이름을 적지 않는다.
//
// 설정: approval 절의 commands 와 skip_options(lib/approval-config.ts). 머신 설정과 저장소 설정을 합친다.
//     commands 가 비었으면 아무것도 하지 않는다.
//     저장소 설정은 명령이 도는 폴더, 세션을 띄운 폴더, 명령 안에서 cd 로 옮긴 폴더의 것을 모두 본다.
//     파일을 읽지 못하거나 값이 틀리면 systemMessage 로 이유를 알리고 그 값 없이 판정한다. 다른 훅(block-unqueued-heavy.ts)과 같이 설정 문제로는 막지 않는다.
//
// 판정: 명령을 단순 명령으로 나눠(block-unqueued-heavy.ts 의 Lexer) 실제로 실행되는 낱말을 꼴과 견준다(core/approval-command.ts).
//     앞의 대입, 제어문, 실행 도구(sudo, timeout 등), 함수 본문, `sh -c`, `eval`, `trap` 의 글, `$( )` 안도 본다. 따옴표 안의 글, 주석, heredoc 본문은 보지 않는다.
//     skip_options 의 옵션(`--dry-run`, `--help`)이 있으면 통과한다.
//     맞는 승인이 있으면 그 승인에 쓴 시각을 적고 통과시킨다. 명령 하나에 승인 하나를 쓴다. 인정하는 승인과 기한은 core/approvals.ts 의 runGrant 다.
//     명령이 실패해도 승인은 돌아오지 않는다. 실패로 보여도 이미 올라갔을 수 있어, 같은 글이 두 번 올라가는 것보다 다시 묻는 쪽을 고른다(스펙 DECISION28).
//     반복문이나 함수 안의 명령은 승인이 있어도 거부한다. 승인 하나로 여러 번 돌 수 있다.
//     승인 파일을 읽거나 쓰지 못하면 거부한다. 판정 중의 예외와 시간 초과도 거부다(시간 초과는 진입점 bash-gate.ts 가 거부로 바꾼다).
//
// worker: worker 터미널은 승인을 쓰지 못한다(스펙 DECISION4, DECISION21). 지시서의 permissions 가 이미 허락한 GitHub 동작만 통과하고, 나머지는 코디네이터에게 묻게 한다.
//     worker 가 올린 카드도 승인이 아니다. 띄운 기록(lib/launch/launched.ts)이나 Orca 의 active worker 목록에 있는 터미널을 worker 로 본다. 확인하지 못하면 거부한다.
//
// 판정하지 못하는 것: 스크립트 파일이나 다른 프로그램 안의 호출, xargs, find -exec, 변수에 든 명령, 셸에 넘기는 heredoc 본문, 웹 화면, 설정에 적은 이름과 다른 이름의 사본.
//     앞부분 뒤에 이어지는 인자의 내용(본문 파일 등), 명령이 읽는 설정 파일과 폴더가 정하는 대상.
// 무심코 부르는 것을 막는 장치이고 보안 경계가 아니다.
//
// 사전 확인(lib/bash-rules.ts)이 gatedCalls 를 훅 프로세스에서 바로 부른다. 그래서 무거운 import 는 판정에 걸린 뒤에 한다.

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { covers, isSecretAssignment, literalAt, shapeEnd, skipsRun, type GatedCall } from "../scripts/core/approval-command.ts"
import type { ApprovalFile } from "../scripts/core/approvals.ts"
import { ASSIGNMENT } from "../scripts/core/shell-args.ts"
import type { Permission } from "../scripts/lib/spec/spec-frontmatter.ts"
import { commandAt, layers, Lexer, Scripts, type Word } from "./block-unqueued-heavy.ts"
import { approvalSettings, sessionDirs, type ApprovalSettings } from "./lib/approval-config.ts"
import { expandHome } from "./lib/repo-config.ts"
import { directRun, hookInvocation, mask, stripHeredocs } from "./shell-text.ts"

// worker 조회의 한도. 승인 파일 잠금을 기다리는 5초를 더해도 규칙의 제한 시간(bash-gate.ts 의 RULE_LIMIT_MS) 안에 끝나게 한다
const LOOKUP_MS = 4_000
const STATE_WAIT_MS = 1_000
// 한 명령에서 볼 cd 와 걸린 명령의 수. 되풀이한 긴 글에서 시간이 제곱으로 늘지 않게 한다
const MAX_FOLDERS = 20
const MAX_CALLS = 50

// repeated 는 반복문이나 함수 안이라 여러 번 돌 수 있는가다
type Found = GatedCall & { repeated: boolean }

// 앞선 cd 가 글자 그대로 적은 폴더들. 차례로 옮겨 간 것으로 읽는다
function movedFolders(lexer: Lexer | null, cwd: string): string[] {
  const folders: string[] = []
  let now = cwd
  for (const { words } of lexer?.commands ?? []) {
    if (folders.length >= MAX_FOLDERS) break
    const { at } = commandAt(words)
    if (words[at]?.text !== "cd" && words[at]?.text !== "pushd") continue
    const target = words.slice(at + 1).find(({ text }) => !text.startsWith("-"))
    if (!target || !lexer || (!target.text.startsWith("~") && !literalAt(lexer.src, target.start))) continue
    now = resolve(now, expandHome(target.text))
    folders.push(now)
  }
  return folders
}

const FUNCTION = /(?<![=$])\([ \t]*\)|(?:^|[\s;&|{(])function[ \t]/

// 명령에 붙은 환경 변수. 이름이 비밀값인 것은 빼고, 값을 알 수 없는 것이 있으면 null 이다
function assignmentsOf(words: Word[], src: string): string[] | null {
  const found = new Map<string, string>()
  for (const { text, start } of words) {
    if (!ASSIGNMENT.test(text) || isSecretAssignment(text)) continue
    if (!literalAt(src, start)) return null
    found.set(text.slice(0, text.indexOf("=")), text)
  }
  return [...found.values()]
}

// 글 하나에서 실행되는 명령 가운데 꼴에 맞는 것. 같은 글을 `sh -c` 로 두 번 돌리면 두 번 낸다
function callsIn(lexer: Lexer | null, settings: ApprovalSettings, scripts: Scripts, known: Map<Lexer, Found[]>): Found[] {
  if (!lexer) return []
  const before = known.get(lexer)
  if (before) return before
  const found: Found[] = []
  known.set(lexer, found)
  const exported: Word[] = []
  let loops = 0
  for (const { words } of lexer.commands) {
    if (found.length >= MAX_CALLS) break
    let { at } = commandAt(words)
    // `function 이름 { 명령` 은 본문의 첫 명령까지 한 묶음이다
    while (words[at]?.text === "function") at = commandAt(words, at + 2).at
    for (let i = 0; i < at; i++) if (words[i].text === "while" || words[i].text === "until") loops++
    const first = words[at]?.text
    if (first === "for" || first === "select") loops++
    else if (first === "done") loops--
    else if (first === "export") exported.push(...words.slice(at + 1).filter(({ text }) => ASSIGNMENT.test(text)))
    const { starts, script } = layers(words, at)
    const text = first === "trap" || first === "eval" ? (words.slice(at + 1).find((word) => !word.text.startsWith("-")) ?? null) : script
    if (text) found.push(...callsIn(scripts.read(text), settings, scripts, known).map((call) => ({ ...call, repeated: call.repeated || loops > 0 })))
    const start = starts.find((from) => settings.shapes.some((shape) => shapeEnd(shape, (i) => words[i]?.text, from) !== null))
    if (start === undefined) continue
    const shape = settings.shapes.filter((one) => shapeEnd(one, (i) => words[i]?.text, start) !== null).reduce((a, b) => (b.length > a.length ? b : a))
    const run = words.slice(start)
    const texts = run.map((word) => word.text)
    if (skipsRun(texts, settings.skip)) continue
    const unknown = run.findIndex((word) => !literalAt(lexer.src, word.start))
    found.push({ shape, words: texts, literal: unknown < 0 ? texts.length : unknown, env: assignmentsOf([...exported, ...words.slice(0, start)], lexer.src), repeated: loops > 0 })
  }
  if (found.length > 0 && FUNCTION.test(mask(stripHeredocs(lexer.src)))) for (const call of found) call.repeated = true
  return found
}

// 승인이 있어야 도는 명령과 설정의 문제
export function gatedCalls(command: string, cwd: string): { calls: Found[]; problems: string[] } {
  const folders = /cd|pushd/.test(command) ? movedFolders(Lexer.read(command), cwd) : []
  const settings = approvalSettings([...sessionDirs(cwd), ...folders])
  const calls = settings.shapes.length > 0 ? callsIn(Lexer.read(command), settings, new Scripts(), new Map()) : []
  return { calls, problems: settings.problems }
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

// 지시서의 permissions 가 허락하는 명령. 뜻은 lib/spec/spec.ts 의 permissionsOf 문구와 같다
const PERMITTED: Record<Permission, string[]> = {
  push: ["git push"],
  "pr-create": ["gh pr create", "gh pr new", "gh pr edit"],
  "pr-ready": ["gh pr ready"],
  "ci-rerun": ["gh run rerun", "orch ci log"],
  "review-comment": ["gh pr review"],
  "pr-comment": ["gh pr comment"],
}
// review-comment 는 COMMENT 리뷰만 허락한다. 붙여 쓴 짧은 옵션은 값을 받는 b, F, R 앞까지 본다
const VERDICT = /^(?:--(?:approve|request-changes)(?:=|$)|-[^-bFR]*[ar])/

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

// 카드에 묶을 앞부분. 명령 전체가 글자 그대로면 전체다. 변수나 아주 긴 글이 있으면 그 앞까지이고, 대상이 남지 않으면 null 이다
function boundWords(call: GatedCall): string[] | null {
  if (call.env === null) return null
  const long = call.words.findIndex((word) => word.length > LONG_WORD)
  let end = Math.min(call.literal, long < 0 ? call.words.length : long)
  if (end < call.words.length) while (end > 0 && call.words[end - 1].startsWith("-")) end--
  const words = [...call.env, ...call.words.slice(0, end)]
  return covers(words, call) ? words : null
}

type Quote = (word: string) => string

// 그대로 부를 수 있는 카드 명령. 미리보기는 실행할 명령을 적은 글이다
function addCommand(call: GatedCall, words: string[], commandText: (words: readonly string[]) => string, quote: Quote): string {
  const text = commandText(words)
  const shape = call.shape.join(" ")
  const rest = words.length === (call.env?.length ?? 0) + call.words.length ? "" : " (뒤의 인자는 길거나 변수라 줄였다)"
  const target = commandText(words.slice((call.env?.length ?? 0) + (shapeEnd(call.shape, (i) => call.words[i]) ?? 0))) || shape
  const slug = shape.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "")
  const id = `run-${slug}-${createHash("sha256")
    .update(JSON.stringify([call.env, call.words]))
    .digest("hex")
    .slice(0, 8)}`
  const preview = ["# 실행할 명령", "", "~~~~text", text + rest, "~~~~"].map(quote).join(" ")
  return [
    `p="$(mktemp -d)/run.md" && printf '%s\\n' ${preview} > "$p" && orch board approval add ${id} --kind real --preview "$p"`,
    `--title ${quote(`${shape} 실행`)} --target=${quote(target)} --change ${quote(`${shape} 를 한 번 실행한다`)}`,
    `--rollback ${quote("되돌리는 법을 적지 않았다. 필요하면 고쳐 달라고 답한다")} --then-run ${quote(text)}`,
  ].join(" ")
}

// 이 명령에 묶인 가장 새 카드의 상태에 맞는 안내. again 이면 카드를 새로 올려야 한다
function cardNote(file: ApprovalFile | null, call: GatedCall, grantOf: (entry: ApprovalFile["entries"][number]) => string): { text: string; again: boolean } {
  const card = file?.entries.findLast((entry) => entry.thenRun && covers(entry.thenRun, call) && grantOf(entry) !== "refused")
  if (!card) return { text: "이 명령에 묶인 승인이 없다.", again: true }
  switch (grantOf(card)) {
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
  if (repeated) return `${HEAD(repeated)} 반복문이나 함수 안에서는 승인 하나로 여러 번 돌 수 있어 승인이 있어도 막는다. 실행할 명령을 하나씩 풀어 바로 부른다.`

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
  if (!words)
    return `${HEAD(call)}${several} ${note.text} 대상이 변수나 명령 치환이라 승인과 묶을 수 없다. 환경 변수와 대상을 글자 그대로 적고, 본문 같은 긴 글은 그 뒤에 두어 다시 부르면 올릴 카드 명령을 안내한다.`
  return (
    `${HEAD(call)}${several} ${note.text} 아래 명령으로 카드를 올리고 채팅에도 한 줄 알린 뒤 답을 기다린다. ` +
    "외부에 보이는 글이면 content-preview 로 만든 HTML 을 --preview 로 주고 --kind post 로 바꾼다(--target, --change, --rollback 은 뺀다). " +
    "승인되면 `orch board approval check <id> --version <신호의 버전>` 이 통과한 뒤, 채팅이나 선택 질문에서 승인받았으면 `orch board approval cancel <id> --reason chat` 뒤에 같은 명령을 다시 부른다. " +
    `승인은 --then-run 에 적은 앞부분과 낱말이 같은 명령에 한 번만 쓴다.\n\n${addCommand(call, words, commandText, shQuote)}`
  )
}

const write = (value: unknown) => new Promise<void>((done) => process.stdout.write(JSON.stringify(value) + "\n", () => done()))

// 훅 입력을 읽어 막을 때 거절 JSON 을, 읽지 못한 설정이 있으면 systemMessage 를 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export async function main(readInput: () => string = () => readFileSync(0, "utf8")): Promise<number> {
  const invocation = hookInvocation(readInput())
  if (!invocation) return 0
  const { calls, problems } = gatedCalls(invocation.command, invocation.cwd)
  let reason: string | null = null
  try {
    if (calls.length > 0) reason = await decide(calls, invocation.cwd)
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
