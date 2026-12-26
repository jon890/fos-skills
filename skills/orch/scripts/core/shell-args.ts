// 셸을 부른 인자에서 `-c` 의 글을 찾고, 명령에서 nohup, timeout 같은 실행 도구를 벗긴다.
// 대기열(slot/heavy-slot.ts)과 Bash 훅(hooks/block-unqueued-heavy.ts)이 같은 글과 같은 안쪽 명령을 보게 한다.
// 셸 글을 조각과 낱말로 나누는 splitShell, shellWords 는 대기열만 쓴다. 훅은 block-unqueued-heavy.ts 의 Lexer 로 읽는다.

import { basename } from "node:path"

const SHELLS = new Set(["sh", "bash", "zsh", "dash"])

// args 가 셸 호출이 아니면 null 이다. at 은 옵션을 뺀 첫 인자의 자리이고, inline 이면 그 인자가 실행할 글, 아니면 스크립트 파일이다
export function shellCall(args: readonly string[]): { inline: boolean; at: number } | null {
  if (!SHELLS.has((args[0] ?? "").replace(/^.*\//, ""))) return null
  let at = 1
  let inline = false
  while (at < args.length && /^[-+]/.test(args[at])) {
    const option = args[at]
    if (/^-[a-zA-Z]*c/.test(option)) inline = true
    // `-o pipefail`, `-euo pipefail`, `-O extglob` 의 값은 옵션도 글도 아니다
    at += /^[-+][a-zA-Z]*[oO][a-zA-Z]*$/.test(option) || option === "--rcfile" || option === "--init-file" ? 2 : 1
  }
  return { inline, at }
}

// 다른 명령을 띄우는 도구. 옵션과 시간 값 뒤가 안쪽 명령이다
const RUNNERS = new Set(["nohup", "nice", "ionice", "timeout", "gtimeout", "caffeinate", "time", "sudo", "env", "setsid", "stdbuf"])
// 다음 낱말을 값으로 받는 옵션. `timeout -vk 5`, `time -vo a.txt` 처럼 묶어 쓴 것도 본다
const RUNNER_VALUE_FLAGS: Record<string, RegExp> = {
  env: /^(?:-[uC]|--unset|--chdir)$/,
  nice: /^(?:-n|--adjustment)$/,
  timeout: /^(?:-[fpv]*[sk]|--signal|--kill-after)$/,
  gtimeout: /^(?:-[fpv]*[sk]|--signal|--kill-after)$/,
  sudo: /^(?:-[ug]|--user|--group)$/,
  time: /^(?:-[ahlpqv]*[fo]|--format|--output)$/,
  stdbuf: /^(?:-[ioe]|--input|--output|--error)$/,
  ionice: /^(?:-t?[cn]|--class|--classdata)$/,
}
const DURATION = /^\d+(?:\.\d+)?[smhd]?$/
export const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/

// 파일 경로의 최대 길이(hooks/shell-text.ts 의 MAX_PATH 와 같은 값). 이보다 긴 낱말은 실행 파일의 이름이 아니다
const MAX_PATH = 4_096

// 실행 파일의 이름. 경로가 될 수 없는 긴 글은 그대로 둔다
export const programName = (text: string) => (text.length > MAX_PATH ? text : basename(text))

// 실행 도구를 한 겹씩 벗긴 명령마다 첫 낱말의 자리. 첫 칸이 적힌 그대로다. script 는 `sh -c` 의 글이다.
// 겹마다 낱말 목록을 만들지 않는다. `nohup nohup ...` 에서 메모리와 시간이 제곱으로 는다
export function layers<Word extends { text: string }>(words: readonly Word[], from = 0): { starts: number[]; script: Word | null } {
  const starts: number[] = []
  let at = from
  while (at < words.length) {
    starts.push(at)
    const program = programName(words[at].text)
    // 셸의 옵션과 그 값까지만 본다. 옵션이 아닌 낱말이 이어지면 그 뒤는 셸 호출을 읽는 데 쓰지 않는다
    let end = at + 1
    while (program.endsWith("sh") && end < words.length && (/^[-+]/.test(words[end].text) || /^[-+]/.test(words[end - 1].text))) end++
    const shell = words[at].text.length > MAX_PATH || !program.endsWith("sh") ? null : shellCall(words.slice(at, end + 1).map((word) => word.text))
    if (shell?.inline) return { starts, script: words[at + shell.at] ?? null }
    if (shell) at += shell.at
    else if (RUNNERS.has(program)) {
      // `timeout "$T" 명령` 의 `$T` 는 시간 값이다. 시간 값이 이미 있으면 변수에 든 명령이라 건너뛰지 않는다
      let timed = !/^g?timeout$/.test(program)
      for (at++; at < words.length; at++) {
        const { text } = words[at]
        if (RUNNER_VALUE_FLAGS[program]?.test(text)) at++
        else if (DURATION.test(text) || (!timed && text.startsWith("$"))) timed = true
        else if (!text.startsWith("-") && !(program === "env" && ASSIGNMENT.test(text))) break
      }
    } else break
  }
  return { starts, script: null }
}

// 아직 닫히지 않은 따옴표, 치환, 괄호. cut 은 그 안에서 지금 조각이 시작한 자리다. literal 이면 작은따옴표가 글자다.
// group 은 덩이가 아닌 괄호, outside 는 어느 덩이에도 들지 않은 자리다
type Open = { close: string; start: number; cut: number; literal: boolean; group: boolean; outside: boolean }

// 짝이 없는 따옴표나 괄호를 글자로 보고 다시 읽는 횟수. 그런 글자가 많을 때 시간이 제곱으로 늘지 않게 한다
const MAX_UNCLOSED = 20

// 셸 글을 앞에서부터 읽어, separator 로 나눈 조각과 바깥 덩이의 자리(시작 → 끝)를 낸다.
// 덩이는 셸이 한 낱말로 읽는 것이다. 백슬래시 뒤의 글자, 따옴표, `$( )`, 백틱, `<( )`, `${ }` 이고, 주석도 덩이로 본다. 덩이 안의 구분 글자에서는 나누지 않는다.
// 명령 치환과 괄호 안도 따로 나눠 조각으로 함께 낸다. heredoc 본문과 `case` 패턴의 `)` 는 가리지 않는다
function readShell(text: string, separator: RegExp): { pieces: string[]; units: Map<number, number> } {
  const pieces: string[] = []
  const units = new Map<number, number>()
  const open: Open[] = [{ close: "", start: 0, cut: 0, literal: false, group: true, outside: true }]
  let unclosed = 0
  let at = 0
  // start 부터 to 앞까지가 덩이다. 다른 덩이 안에 있으면 적지 않는다
  const unit = (start: number, to: number) => {
    if (open[open.length - 1].outside) units.set(start, to)
    at = to
  }
  const enter = (length: number, close: string, literal = false, group = false) => {
    open.push({ close, start: at, cut: at + length, literal, group, outside: group && open[open.length - 1].outside })
    at += length
  }
  for (;;) {
    if (at >= text.length) {
      if (open.length === 1) break
      // 가장 바깥의 닫히지 않은 글자를 글자로 보고 그 다음부터 다시 읽는다
      at = ++unclosed > MAX_UNCLOSED ? text.length : open[1].start + 1
      open.length = 1
      continue
    }
    const top = open[open.length - 1]
    const char = text[at]
    const two = text.slice(at, at + 2)
    const command = top.close !== '"' && top.close !== "}"
    if (char === "\\") unit(at, Math.min(at + 2, text.length))
    else if (char === top.close) {
      if (command) pieces.push(text.slice(top.cut, at))
      open.pop()
      if (top.group) at++
      else unit(top.start, at + 1)
    } else if (two === "$(" || (command && (two === "<(" || two === ">("))) enter(2, ")")
    else if (two === "${") enter(2, "}", top.literal)
    else if (char === "`") enter(1, "`")
    else if (char === '"') enter(1, '"', true)
    else if (char === "'" && !top.literal) {
      // `$'it\'s'` 안의 `\'` 는 닫는 따옴표가 아니다
      const quoted = text[at - 1] === "$" ? /'(?:\\[^]|[^'\\])*'/y : /'[^']*'/y
      quoted.lastIndex = at
      if (quoted.test(text)) unit(at, quoted.lastIndex)
      else at++
    } else if (!command) at++
    else if (char === "(") enter(1, ")", false, true)
    else if (char === "#" && (at === 0 || /[\s;&|()]/.test(text[at - 1]))) {
      const end = text.indexOf("\n", at)
      unit(at, end < 0 ? text.length : end)
    } else {
      separator.lastIndex = at
      const found = separator.exec(text)?.[0].length
      if (found) {
        pieces.push(text.slice(top.cut, at))
        top.cut = at + found
      }
      at += found ?? 1
    }
  }
  pieces.push(text.slice(open[0].cut))
  return { pieces: pieces.filter((piece) => piece.trim()), units }
}

// 셸 글의 명령 조각. 명령 치환과 괄호 안의 조각도 낸다
export const splitShell = (text: string, separator: RegExp) => readShell(text, new RegExp(separator.source, "y")).pieces

const REDIRECT = /^\d*(?:&>>?|<<<|<<-?|<>|[<>]&|>>|>\||[<>](?!\())/

// 명령 조각의 낱말과 그 자리. 괄호와 줄 이음은 구분 글자로 보고, 리다이렉션과 그 대상은 뺀다. 짝을 잃은 따옴표는 버린다.
// 백틱으로 시작하는 낱말은 `$` 로 시작하는 것으로 낸다. layers 가 `timeout $(cat t)` 처럼 시간 값으로 읽는다
export function shellWords(text: string): { text: string; start: number }[] {
  const { units } = readShell(text, /(?!)/y)
  const words: { text: string; start: number }[] = []
  let start = -1
  let target = false
  const end = (at: number) => {
    const raw = text.slice(start, at)
    const redirect = REDIRECT.exec(raw)?.[0]
    if (start >= 0 && !target && redirect === undefined) words.push({ start, text: unquote(raw).replace(/^`/, "$") })
    // `2> err` 처럼 띄어 썼으면 다음 낱말이 대상이다
    if (start >= 0) target = !target && redirect === raw
    start = -1
  }
  for (let at = 0; at < text.length;) {
    const next = units.get(at)
    if (next === undefined ? /[\s()]/.test(text[at]) : text.startsWith("\\\n", at)) end(at)
    else if (start < 0) start = at
    at = next ?? at + 1
  }
  end(text.length)
  return words
}

const unquote = (word: string) => word.replace(/\\([^])|"((?:\\[^]|[^"\\])*)"|'([^']*)'|["']/g, (_, escaped = "", double = "", single = "") => escaped + double.replace(/\\(["\\$`])/g, "$1") + single)
