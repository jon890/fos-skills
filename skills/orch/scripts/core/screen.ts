// worker 터미널 화면의 판정 한 벌이다. 화면 문자열의 마지막 줄들로 에이전트가 무엇을 기다리는지 정한다.
// 사용처: nudge-worker.ts(입력할지 정하기와 --state, --classify), orch-loop.ts(멈춘 worker 찾기, 백그라운드 작업을 기다리는 worker 빼기).
//
// 화면 상태:
//     working     작업 중이다. Claude 의 「✳ Thinking… (」 줄, Codex 의 「• Working (」 줄, 「esc to interrupt」
//     error       입력란이 비었고, 입력란 바로 위 마지막 메시지 묶음에 오류 줄이 있다. 모델 용량 초과나 API 오류로 멈춘 화면이다
//     interrupted 입력란이 비었고, 마지막 메시지 묶음에 사람이 Esc 로 끊은 표시(아래 「끊김 줄」)가 있다. 사람이 일부러 멈춘 작업이라 멈춤으로 세지 않는다
//     idle        입력란이 비어 있다. Claude 의 「❯」 만 있는 줄, Codex 의 「›」 줄이 비었거나 기본 안내 문구다
//     draft       입력란에 누가 쓰다 만 글이 있다. 덧붙여 보내면 그 글과 섞인다
//     permission  권한 확인 창에서 기다린다. 코디네이터가 대신 고르지 않는다
//     unknown     어느 것도 아니다
//     입력란과 지난 입력 줄(❯, ›, >)의 글은 `Wait…` 처럼 작업 줄과 꼴이 같아도 working 으로 읽지 않는다.
//     작업 줄은 화면 아래 BOTTOM 줄에서 찾는다. 거기에 없고 입력란이 비었으면 입력란 위로 마지막 메시지 묶음의 시작까지(최대 BLOCK_LIMIT 줄) 더 찾는다.
//         Claude 는 작업 줄과 입력란 사이에 할 일 목록을, 입력란 아래에 하위 에이전트 목록을 그려 작업 줄이 BOTTOM 줄 밖으로 밀린다.
//         더 찾을 때는 들여 쓰지 않은 작업 줄만 센다. 답변 본문의 이어지는 줄은 들여 쓴다.
//         입력란이 BOTTOM 줄 밖으로 밀린 화면은 더 찾지 않고 unknown 이다. 위쪽의 입력란 기호는 지난 입력과 구분되지 않는다.
//     끝난 작업 줄(「✻ Cooked for 2s」)보다 위에 있는 글은 앞 턴의 것이라 작업 줄로 세지 않는다.
//     「esc to interrupt」 는 줄 처음이나 구분 기호(·, •, 여는 괄호, 빈칸 둘) 뒤에 있을 때만 센다. 문장 속에 쓴 것은 답변 본문이다.
//     판정 순서는 permission, working, 입력란이다. 자동 재시도 중인 오류 화면은 「esc to interrupt」 가 있어 working 이다.
//     입력란이 비었으면 끊김 줄, 오류 줄 순서로 본다. 끊김 줄도 「■ 」 로 시작해 오류 줄의 꼴과 겹치기 때문이다.
//
// 마지막 메시지 묶음: 입력란 줄 위로 올라가며 테두리 줄과 상태 줄(✻, ※ 따위)을 건너뛰고, 묶음 시작 줄
//     (Claude 의 ⏺, ●, 지난 입력 ❯, >. Codex 의 •, ■, 지난 입력 ›)까지 모은 줄이다. 최대 BLOCK_LIMIT 줄이다.
//     오류 뒤에 사람이 「계속」 을 쳐서 답이 나왔으면 그 답이 마지막 묶음이라 error 가 아니라 idle 이다.
//     입력란 아래의 상태 줄(경과 시간, 컨텍스트 사용량, 단축키 안내)은 묶음에 들지 않는다. 그 줄은 틱마다 바뀐다.
//
// 오류 줄: 에이전트가 오류를 그리는 공통 형식만 둔다. 문구마다 다른 안내(요청 한도 같은 것)는 넣지 않는다.
//     Codex   「■ 」 로 시작하는 줄. Codex 0.164 의 history_cell 이 오류를 이 꼴로 그린다(「■ Selected model is at capacity…」)
//     Claude  「⎿」 뒤에 「API Error:」 나 「API Error (」 가 오는 줄. 「⏺」, 「●」 로 시작하거나 접두가 없는 줄은 답 본문이라
//             「API Error」 로 시작해도 오류 줄이 아니다
//     그 밖의 멈춤은 idle 로 남는다. 저장소의 worker-stalled 핸들러가 입력의 lines 로 직접 판정한다.
//
// 끊김 줄: Codex 의 「■ Conversation interrupted」 로 시작하는 줄. Codex 0.164 는 Esc 로 끊긴 턴을
//     「■ Conversation interrupted - use /feedback if something went wrong」 로 그린다
//     (codex-rs/tui/src/chatwidget/input_restore.rs 의 on_interrupted_turn, rust-v0.164.0).
//
// 백그라운드 작업(backgroundWork): 입력란이 비었어도 에이전트가 백그라운드 작업의 끝을 기다리는 화면이다. 끝나면 하네스가 턴을 깨우므로
//     멈춤이 아니다. 화면 상태(위 「화면 상태」)와 따로 낸다. nudge-worker 의 입력 판정과 출력은 그대로 두려는 것이다.
//     화면 아래 BOTTOM 줄에서 아래 표시가 그려지는 줄만 보고 표시를 찾고, 찾은 글(예: `2 shells`)을 낸다. 없으면 null 이다.
//     Claude  마지막 입력란 줄 아래의 바닥 모드 줄에서만 찾는다. 「· 」 로 나뉜 칸. `N shell(s)`, `N monitor(s)`, `N local agent(s)`, `N background task(s)`,
//             `N background dynamic workflow(s)`, `N MCP task(s)`. Claude Code 2.1.319 의 배경 작업 칸 그리기(같은 종류면
//             `1 shell, 2 monitors` 처럼 쉼표로 잇는다)와 실제 화면(`⏵⏵ auto mode on · 7 shells · ← 1 agent`)에서 확인했다.
//             `← 1 agent` 는 에이전트 보기 안내라 넣지 않는다
//     Codex   `N background terminal(s) running`. 「• Working (」 작업 줄에서만 찾는다. Codex 의 작업 줄(`• Working (… · 2 background terminals running · /ps to view`)에서 확인했다
//     예약된 깨우기(ScheduleWakeup)는 Claude 화면에 고정 문구를 그리지 않아(도구 그리기가 비어 있다) 판정에 넣지 않는다.
//
// 선택 창(choicePrompt): 사람이 번호나 y/n 으로 골라야 하는 창이 화면 맨 아래에 떠 있는지다. 이때 글을 보내면 글자가 선택으로 먹힐 수 있다.
//     화면 아래 BLOCK_LIMIT 줄(설명이 붙은 긴 선택지도 첫 번호까지 든다)에서 아래 둘 가운데 하나를 찾고, 찾은 줄을 낸다. 없으면 null 이다. 화면 상태(readScreen)는 바꾸지 않는다.
//     문구    권한 확인 문구(PERMISSION)나 Codex 의 한도 증액 요청(「Request a limit increase」 로 시작하는 줄)
//     번호    1 부터 차례로 이어지는 번호 줄이 둘 이상이고, 그 가운데 커서(❯, ›)가 앞에 있거나 (y), (n) 으로 끝나는 줄이 있다
//     찾은 줄 아래에 빈 입력란이나 새 메시지(⏺, ●, •, ■), 상태 줄(✻ 따위)이 있으면 이미 지나간 창이거나 답변 본문이라 세지 않는다.
//     입력란에 쓰다 만 번호 목록은 선택 창과 구분되지 않아 선택 창으로 본다. 보내면 그 글과 섞이므로 보내지 않는 쪽이 맞다.
//
// 다른 계정의 세션(otherAccountPrompt): 이어 띄운 세션이 지금 계정의 것이 아니라는 Claude Code 의 선택 창이 화면 맨 아래에 떠 있는지다.
//     화면 상태로는 커서가 앞에 붙은 선택지가 입력란의 글로 읽혀 draft 다. 화면 상태는 바꾸지 않고 따로 낸다. 기다려도 풀리지 않으므로 resume 이 멈추는 데 쓴다.
//     확인한 문구는 OTHER_ACCOUNT 하나다. 선택지 글과 창의 나머지 모양은 확인하지 못해 판정에 쓰지 않는다. 문구가 바뀌면 draft 로 남는다.
//     선택 창(choicePrompt)과 같이, 문구 아래에 빈 입력란이나 새 메시지, 상태 줄이 있으면 지나간 창이거나 답변 본문이라 세지 않는다. 좁은 화면에서 나뉜 줄은 이어서 본다.
//
// Grok 의 허락 창(grokPermission): 「A permission rule may apply to this action」 문구나 「No, reject」 선택지가 화면 맨 아래에 떠 있는지다.
//     선택지에 번호가 붙는지 확인하지 못해 번호로 찾는 선택 창과 따로 둔다. 선택 창에 넣으면 창 안의 글에 한도 문구가 있을 때
//     사용 한도 화면(lib/worker/sessions.ts 의 limitedScreen)으로 읽힌다. 지나간 창과 답변 본문은 선택 창과 같이 뺀다.
//
// 멈춤 해시(stallHash): 마지막 메시지 묶음과, 입력란 위 화면에 있는 오류 줄의 수로 만든다. Codex 의 오류 묶음은 「■ 」 한 줄뿐이라,
//     이어 가게 한 worker 가 같은 오류로 다시 끝나면 묶음이 앞과 같다. 그때 화면에 오류 줄이 하나 늘어 해시가 바뀐다.
//     앞 오류 줄이 화면 위로 밀려나 같은 수로 보이면 같은 멈춤으로 센다. 화면이 그만큼 바뀌는 동안 작업 중 화면을 보는 일이 많아 드물다.

import { createHash } from "node:crypto"
import { objectOr } from "./json.ts"

export type ScreenState = "working" | "error" | "interrupted" | "idle" | "draft" | "permission" | "unknown"
// errors 는 입력란 위 화면의 오류 줄 수다. 입력란이 없으면 0 이다
export type Screen = { state: ScreenState; block: string[]; errors: number }

// 상태 줄과 입력란은 화면 아래에 있다. 위쪽 대화 기록의 「›」 와 「❯」 는 입력란으로 보지 않는다
const BOTTOM = 12
// 마지막 메시지 묶음으로 모으고 그 안에서 작업 줄을 찾을 최대 줄 수. 줄바꿈된 긴 오류(JSON 본문)도 첫 줄까지 닿게 BOTTOM 보다 넉넉하다
const BLOCK_LIMIT = 40

const PERMISSION = /Do you want to (proceed|make this edit|create)|Would you like to (run|make|apply)|Allow command\?/u
const LIMIT_REQUEST = /^\s*Request a limit increase\b/u
const GROK_PERMISSION = /\bA permission rule may apply to this action\b|^\s*(?:[❯›>]\s*)?(?:\d+\.\s+)?No, reject\b/u
const OTHER_ACCOUNT = /\bThis session belongs to another account\b/u
const OPTION = /^\s*([❯›]\s*)?(\d+)\.\s+\S/u
const YES_NO = /\((?:y|n)\)\s*$/u
// 들여 쓰지 않은 작업 줄
const WORKING_LINE = /^• Working \(|^[·✢✳✶✻✽*]\s+(?!\S+ for \d+[dhms]\b)\S[^…]*…\s*(?:\(|$)|^●\s+\S[^…]*…\s*\(\d+[hms]\b|^[^\s⏺●•❯›>]\s+[A-Z][a-z]+…/u
// 화면 끝에서만 보는 표시. 들여 쓴 Codex 작업 줄과, 작업 줄이나 바닥 줄의 「esc to interrupt」 다
const WORKING_HINT = /^\s*• Working \(|^(?!\s*[❯›>](?:\s|$))(?:\s*|.*(?:[·•(]\s*|\s{2}))esc to interrupt/u
// 끝난 작업 줄. 확인한 화면의 끝난 줄은 모두 ✻ 로 시작한다. 도는 줄도 `✻ Waiting for 30s to pass… (` 처럼 겹칠 수 있어 줄임표로 끝나거나 괄호가 이어지면 뺀다.
// 도는 줄을 끝난 줄로 읽으면 일하는 worker 가 idle 이 되므로, 애매한 줄은 끝난 줄로 보지 않는다
const FINISHED = /^✻\s+\S+ for \d+[dhms]\b(?![^…]*…\s*(?:\(|$))/u
const CLAUDE_INPUT = /^\s*❯(?:\s(.*))?$/u
const CODEX_INPUT = /^\s*›(?:\s(.*))?$/u
// Codex 는 빈 입력란에 안내 문구를 흐리게 보여 준다. 화면 문자열로는 입력한 글과 구분되지 않아 알려진 문구만 빈 것으로 본다
const CODEX_PLACEHOLDERS = new Set([
  "Ask Codex to do anything",
  "Explain this codebase",
  "Summarize recent commits",
  "Implement {feature}",
  "Find and fix a bug in @filename",
  "Write tests for @filename",
  "Improve documentation in @filename",
  "Run /review on my current changes",
  "Use /skills to list available skills",
])
const ERROR = /^\s*■\s|^\s*⎿\s*API Error(?::|\s*\()/u
const INTERRUPTED = /^\s*■\s+Conversation interrupted\b/u
const BLOCK_START = /^\s*(?:[⏺●•■]|[❯›>](?:\s|$))/u
const DECORATION = /^[\s─━═│┃╭╮╰╯┌┐└┘├┤▔▁-]*$/u
const STATUS = /^\s*[✻✳✶✢✽※]/u
// 머리 주석의 「백그라운드 작업」. Claude 칸은 줄 처음이나 「· 」 뒤에서 시작하고 「 ·」 나 줄 끝에서 끝난다
const CLAUDE_BACKGROUND_ITEM = String.raw`\d+ (?:shells?|monitors?|local agents?|background (?:tasks?|dynamic workflows?)|MCP tasks?)`
const CLAUDE_BACKGROUND = new RegExp(String.raw`(?:^|·)\s*(${CLAUDE_BACKGROUND_ITEM}(?:, ${CLAUDE_BACKGROUND_ITEM})*)\s*(?=·|$)`, "u")
const CODEX_WORKING_LINE = /^\s*• Working \(/u
const CODEX_BACKGROUND = /\b(\d+ background terminals? running)\b/u
// Python 의 str.splitlines 와 같은 줄 경계다. 화면 문자열에 \r 이나 \u2028 이 섞여도 같은 줄로 나눈다
export const LINE_BREAK = /\r\n|[\n\r\u000b\u000c\u001c-\u001e\u0085\u2028\u2029]/u

// `orca terminal read --screen` 의 result 에서 화면 줄. tail 이 목록이 아니면 문자열로 보고 나눈다
export function screenLines(result: Record<string, unknown>): string[] {
  const tail = ((result.terminal as { tail?: unknown }) || {}).tail || []
  return Array.isArray(tail) ? tail.map(String) : String(tail).split(LINE_BREAK)
}

// `terminal read --screen` 의 답이 실제로 그린 화면인가. Orca 는 화면을 그리지 못해도 성공으로 답하며 source 에 screen-unavailable 이나 stream(출력 기록)을 적는다.
// 줄이 비었거나 terminal 이 없는 답도 화면이 아니다. 아니면 상태를 판정하지 않는다. 일하지 않는 화면으로 읽으면 살아 있는 에이전트를 끝난 것으로 본다
const NOT_SCREEN = new Set<unknown>(["screen-unavailable", "stream"])

export function screenRendered(result: Record<string, unknown>): boolean {
  return !NOT_SCREEN.has(result.source) && !NOT_SCREEN.has(objectOr(result.terminal).source) && screenLines(result).some((line) => line.trim() !== "")
}

// 빈 줄을 뺀 화면의 끝 줄들. 줄 끝 공백을 지운다. 핸들러 입력의 lines 가 이 값이다
export function screenTail(lines: string[], limit = BLOCK_LIMIT): string[] {
  return lines
    .filter((line) => line.trim())
    .map((line) => line.trimEnd())
    .slice(-limit)
}

function isError(line: string): boolean {
  return ERROR.test(line) && !INTERRUPTED.test(line)
}

function lastBlock(lines: string[], input: number): string[] {
  const block: string[] = []
  for (let i = input - 1; i >= 0 && input - i <= BLOCK_LIMIT; i--) {
    const line = lines[i]
    if (DECORATION.test(line) || STATUS.test(line)) continue
    block.push(line)
    if (BLOCK_START.test(line)) break
  }
  return block.reverse()
}

// 화면 끝 줄에 작업 줄이나 작업 중 표시가 있는지. 끝난 작업 줄보다 위는 보지 않는다
function workingNear(tail: string[]): boolean {
  return tail.slice(tail.findLastIndex((line) => FINISHED.test(line)) + 1).some((line) => WORKING_LINE.test(line) || WORKING_HINT.test(line))
}

// 빈 입력란 위의 마지막 메시지 묶음에 작업 줄이 있는지. 작업 줄도 「•」, 「●」 로 시작할 수 있어 묶음 시작보다 먼저 본다
function workingAbove(lines: string[], input: number): boolean {
  for (let i = input - 1; i >= 0 && input - i <= BLOCK_LIMIT; i--) {
    if (WORKING_LINE.test(lines[i])) return true
    if (FINISHED.test(lines[i]) || BLOCK_START.test(lines[i])) return false
  }
  return false
}

// 머리 주석의 「화면 상태」 와 「마지막 메시지 묶음」. block 과 errors 는 입력란이 있을 때만 채운다
export function readScreen(raw: string[]): Screen {
  const lines = screenTail(raw, Number.POSITIVE_INFINITY)
  const tail = lines.slice(-BOTTOM)
  if (tail.some((line) => PERMISSION.test(line))) return { state: "permission", block: [], errors: 0 }
  if (workingNear(tail)) return { state: "working", block: [], errors: 0 }
  for (let i = lines.length - 1; i >= lines.length - tail.length; i--) {
    const line = lines[i]
    const claude = CLAUDE_INPUT.exec(line)
    const codex = claude ? null : CODEX_INPUT.exec(line)
    if (!claude && !codex) continue
    const block = lastBlock(lines, i)
    const errors = lines.slice(0, i).filter(isError).length
    // 선택 창의 「❯ 1. Yes」 는 위에서 권한 확인으로 판정했다. 남은 「❯ 글」 은 입력란의 글이다
    const text = ((claude ?? codex)?.[1] ?? "").trim()
    const empty = claude ? !text : !text || CODEX_PLACEHOLDERS.has(text)
    if (!empty) return { state: "draft", block, errors }
    if (workingAbove(lines, i)) return { state: "working", block: [], errors: 0 }
    if (block.some((row) => INTERRUPTED.test(row))) return { state: "interrupted", block, errors }
    return { state: block.some(isError) ? "error" : "idle", block, errors }
  }
  return { state: "unknown", block: [], errors: 0 }
}

// 머리 주석의 「백그라운드 작업」. 찾은 표시 글, 없으면 null.
// 답변 본문에 같은 낱말이 있어도 세지 않게 표시가 그려지는 줄만 본다. Claude 는 마지막 입력란 줄 아래, Codex 는 「• Working (」 작업 줄이다
export function backgroundWork(raw: string[]): string | null {
  const lines = screenTail(raw, BOTTOM)
  let input = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (CLAUDE_INPUT.test(lines[i])) {
      input = i
      break
    }
  }
  if (input >= 0) {
    for (const line of lines.slice(input + 1).reverse()) {
      const found = CLAUDE_BACKGROUND.exec(line)
      if (found) return found[1]
    }
  }
  for (const line of lines.reverse()) {
    if (!CODEX_WORKING_LINE.test(line)) continue
    const found = CODEX_BACKGROUND.exec(line)
    if (found) return found[1]
  }
  return null
}

// 창이 닫힌 뒤에 그려지는 줄: 새 메시지, 상태 줄, 빈 입력란
function afterPrompt(line: string): boolean {
  if (/^\s*[⏺●•■]/u.test(line) || STATUS.test(line)) return true
  const input = CLAUDE_INPUT.exec(line) ?? CODEX_INPUT.exec(line)
  const text = input && (input[1] ?? "").trim()
  return text === "" || (text !== null && CODEX_PLACEHOLDERS.has(text))
}

// 화면 맨 아래에 열려 있는 창의 줄. 지나간 창과 답변 본문은 뺀다
function openPrompt(raw: string[]): string[] {
  const tail = screenTail(raw)
  return tail.slice(tail.findLastIndex(afterPrompt) + 1)
}

// 머리 주석의 「다른 계정의 세션」
export function otherAccountPrompt(raw: string[]): boolean {
  return OTHER_ACCOUNT.test(openPrompt(raw).join(" ").replace(/\s+/gu, " "))
}

// 머리 주석의 「Grok 의 허락 창」
export function grokPermission(raw: string[]): boolean {
  return openPrompt(raw).some((line) => GROK_PERMISSION.test(line))
}

// 머리 주석의 「선택 창」. 찾은 줄, 없으면 null
export function choicePrompt(raw: string[]): string | null {
  const lines = openPrompt(raw)
  const phrase = lines.find((line) => PERMISSION.test(line) || LIMIT_REQUEST.test(line))
  if (phrase) return phrase.trim()
  let options: string[] = []
  for (const line of lines) {
    const number = Number(OPTION.exec(line)?.[2] ?? 0)
    if (number === 1) options = [line]
    else if (number > 0 && number === options.length + 1) options.push(line)
  }
  if (options.length < 2) return null
  return options.find((line) => OPTION.exec(line)?.[1])?.trim() ?? options.find((line) => YES_NO.test(line))?.trim() ?? null
}

export function classify(lines: string[]): ScreenState {
  return readScreen(lines).state
}

// 머리 주석의 「멈춤 해시」. 입력란 아래의 상태 줄이 바뀌어도 같다. 같은 멈춤이 이어지는지 보는 데 쓴다(loop/steps/stalls.ts 의 「멈춤 확인」)
export function stallHash(screen: Screen): string {
  return createHash("sha256")
    .update(`${screen.errors}\n${screen.block.join("\n")}`)
    .digest("hex")
    .slice(0, 16)
}
