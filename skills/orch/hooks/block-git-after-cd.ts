// PreToolUse(Bash) hook: `cd X;` 나 줄바꿈 뒤에 오는 git 쓰기 명령을 거부하고 `&&` 나 `git -C` 를 요구한다.
//
// `cd` 가 실패해도 `;` 와 줄바꿈 뒤 명령은 돈다. 그러면 git 쓰기가 엉뚱한 체크아웃에서 돈다.
// 워크트리 만들기가 실패해 `cd` 가 실패했는데, 다음 줄의 `git merge` 가 메인 체크아웃에서 돈 일이 있었다(2026-10-21).
//
// 판정:
//     git 쓰기 명령은 `git [-c 키=값 ...] merge|commit|push|reset|rebase` 다(`merge-base` 같은 읽기 명령은 아니다). `--no-pager` 처럼 값이 없는 전역 옵션도 건너뛴다.
//     `git -C 경로 ...` 는 cd 와 무관해 통과한다.
//     명령을 `;`, 줄바꿈, `&&`, `||`, `|`, `&` 로 나눠 차례로 본다. `cd`(또는 `pushd`)를 만난 뒤 git 쓰기까지 사이의 연결이 모두 `&&` 나 `|` 면 통과한다.
//     사이에 `;`, 줄바꿈, `||`, `&` 가 하나라도 있으면 거부한다.
//     `|` 는 `&&` 보다 먼저 묶여 `cd X && a | b && git push` 의 cd 가 실패하면 파이프와 git 쓰기가 함께 건너뛰어진다.
//     다만 cd 자체가 파이프에 물리면(`cd X | a`, `a | cd X`) cd 는 subshell 에서 돌아 cwd 가 바뀌지 않으므로 거부한다.
//
// 오탐을 피하는 기준:
//     - 따옴표 안, heredoc 본문, 주석은 보지 않는다. 커밋 메시지에 든 `cd x;` 나 `git push` 문구는 명령이 아니다
//     - `2>&1`, `&>`, `>&2` 의 `&` 는 리다이렉션이라 연결자가 아니다
//     - `&&`, `||`, `|` 뒤 줄바꿈은 이어 쓰기라 같은 명령으로 본다
//     - `cd X || exit`, `cd X || return`, `cd X || { ...; exit 1; }` 는 실패하면 멈추므로 안전한 cd 로 본다
//     - cd 앞에 `set -e` 나 `set -o errexit` 가 있으면 cd 실패에서 멈추므로 그 뒤 cd 는 안전하다.
//       `&&`, `||` 로 이어 쓴 cd 는 실패해도 멈추지 않을 수 있고, `set +e` 뒤에서는 멈추지 않아 안전하지 않다
//     - `{ cd X && a; } && git push` 처럼 `}` 바로 앞의 `;` 와 줄바꿈은 묶음의 끝일 뿐이라 연결로 세지 않고, `}` 뒤의 연결자로 본다
//     - 파이프나 `&` 에 물린 `{ }` 묶음은 subshell 에서 돌아 괄호처럼 따로 판정한다
//     - 괄호 subshell 과 `$(...)` 안의 cd 는 바깥 cwd 를 바꾸지 않는다. 그 안은 따로 판정하고 바깥에서는 지운다
//     - cd 없이 쓰는 git 쓰기는 Bash 도구의 cwd 에서 돈다. 이 hook 은 보지 않는다
//
// 입력은 stdin 의 hook JSON 이다. 거부할 때만 deny 결정을 stdout 으로 낸다. 읽지 못한 입력은 통과시킨다.
// 진입점 bash-gate.ts 가 이 파일을 node 로 띄운다. 판정 범위를 넓히면 lib/bash-rules.ts 의 사전 확인도 함께 넓힌다.

import { directRun, hookCommand, mask, pieces, stripHeredocs } from "./shell-text.ts"

const GIT_WRITE = /(?:^|[\s(])git\s+(?:(?:-c\s+\S+|--no-pager|--paginate|-[pP]|--no-optional-locks)\s+)*(?:merge|commit|push|reset|rebase)(?![\w-])/
const CD = /^\s*(?:(?:do|then|else|\{|command|builtin|[A-Za-z_]\w*=[^\s()]*)\s+)*(?:cd|pushd)(?:\s|$)/
const GUARD = /^\s*(?:exit|return)\b/
const ERREXIT = /^\s*set\s+(?:-[a-zA-Z]*e[a-zA-Z]*|-o\s+errexit)\b/
const ERREXIT_OFF = /^\s*set\s+(?:\+[a-zA-Z]*e[a-zA-Z]*|\+o\s+errexit)\b/
// 실패하지 않는 명령. 명령 치환이 든 대입은 실패할 수 있어 뺀다
const NEVER_FAILS = /^\s*(?:(?:set|export|echo|printf|true|:)(?:\s|$)|[A-Za-z_]\w*=[^\s`]*\s*$)[^<>]*$/
// `|| { echo 실패; exit 1; }` 는 `|| exit` 와 같다
const BRACE_GUARD = /\|\|\s*\{[^{}]*\b(?:exit|return)\b[^{}]*\}/g
const SUBSHELL = /\$?\(([^()]*)\)/
const PIPE = new Set(["|", "|&"])
// 묶음의 `{` 와 `}`. `${x}` 와 `{a,b}` 의 중괄호는 묶음이 아니다
const BRACE = /\$\{[^{}]*\}|(?<![^\s;&|(])\{(?=\s)|(?<=[\s;&])\}(?![^\s;&|<>])/g

const REASON =
  "orch: `cd X;` 나 줄바꿈 뒤에 git 쓰기 명령(merge, commit, push, reset, rebase)을 두지 않는다. " +
  "cd 가 실패해도 다음 명령이 돌아 다른 체크아웃에 쓴다. " +
  "`cd X && git ...` 로 잇거나 `git -C X ...` 로 쓴다."

// 파일을 열지 못하면 `echo` 도 실패한다. /dev/null 은 늘 열린다
function neverFails(segment: string): boolean {
  return NEVER_FAILS.test(segment.replace(/\d*>>?\s*\/dev\/null(?=\s|$)/g, ""))
}

// 따로 판정한 subshell 이 있던 자리에 남길 글. git 쓰기가 있었다는 것만 남긴다.
// `x=$(git push)` 도 쓰기로 보이게 앞을 띄운다. `x=$(cd X && git push)` 는 안쪽 cd 가 폴더를 정해 띄우지 않는다. 쓰기가 아니면 실패할 수 있는 치환으로 보이게 백틱을 남긴다
function standIn(inner: string): string {
  if (!GIT_WRITE.test(" " + inner)) return "``"
  return CD.test(inner) ? "git commit" : " git commit"
}

// 괄호가 없는 가린 글 한 덩어리를 판정한다. 파이프나 `&` 에 물린 `{ }` 묶음은 안쪽부터 따로 판정하고 지운다.
function unsafeFlat(input: string): boolean {
  const text = input.replace(BRACE_GUARD, "|| exit")
  const errexitSets = pieces(text)
    .map(({ start, end }) => ({ start, segment: text.slice(start, end) }))
    .filter(({ segment }) => ERREXIT.test(segment) || ERREXIT_OFF.test(segment))
  // 열린 묶음마다 그 안의 글. 맨 앞은 묶음 밖이다
  const groups = [{ start: 0, text: "" }]
  let from = 0
  for (const { 0: found, index } of text.matchAll(BRACE)) {
    if (found[0] === "$") continue
    groups[groups.length - 1].text += text.slice(from, index)
    from = index + 1
    if (found === "{") {
      groups.push({ start: index, text: "" })
      continue
    }
    const group = groups.length > 1 ? groups.pop() : undefined
    const outer = groups[groups.length - 1]
    if (!group) outer.text += "}"
    else if (/(?:^|[^|])\|&?\s*$/.test(outer.text.slice(-200)) || /^[^;&|\n]*(?:\|(?!\|)|&(?!&))/.test(text.slice(from, from + 1_000))) {
      const errexit = errexitSets.findLast((set) => set.start < group.start)
      if (unsafeChain(group.text, errexit !== undefined && ERREXIT.test(errexit.segment))) return true
      outer.text += standIn(group.text)
    } else outer.text += `{${group.text}}`
  }
  return unsafeChain(groups.map((group) => group.text).join("{") + text.slice(from), false)
}

// 연결자로 이은 명령을 차례로 본다. errexit 은 이 글 앞에서 `set -e` 가 켜졌는가다
function unsafeChain(text: string, errexit: boolean): boolean {
  let afterCd = false
  let unsafe = false
  // 빈 조각 앞에 있던 `;` 나 줄바꿈. 다음 조각이 `}` 인지 보고 센다
  let ended = false
  // cd 바로 뒤 조각이면 참이다. 그 조각이 `|` 로 이어지면 cd 가 파이프에 물린 것이다
  let justCd = false
  const parts = pieces(text)
  for (const [index, { join, start, end }] of parts.entries()) {
    const segment = text.slice(start, end)
    const ends = join === ";" || join === "\n"
    if (ends && segment.trim() === "") {
      ended = true
      justCd = false
      continue
    }
    const broken = (ended || ends) && !/^\s*\}/.test(segment)
    ended = false
    const cdPiped = justCd
    justCd = false
    if (afterCd && join === "||" && GUARD.test(segment) && !unsafe) {
      // `cd X || exit` 뒤에는 cd 가 성공했거나 이미 멈췄다
      afterCd = false
      continue
    }
    const chained = ends || join === "&&" || (join !== null && PIPE.has(join) && !cdPiped)
    if (afterCd && join !== null && (broken || !chained)) unsafe = true
    if (ERREXIT.test(segment)) errexit = true
    else if (ERREXIT_OFF.test(segment)) errexit = false
    if (CD.test(segment)) {
      // errexit 은 `&&`, `||` 묶음의 마지막 명령이 실패할 때만 멈춘다. `cd X && a` 의 cd 와 `a && cd X` 의 a 가 실패하면 다음 줄이 돈다
      const next = parts[index + 1]?.join
      // 앞이 모두 `echo` 나 대입처럼 실패하지 않는 명령이면 cd 만 본다
      let first = index
      while (parts[first].join === "&&" && neverFails(text.slice(parts[first - 1].start, parts[first - 1].end))) first--
      const skippable = parts[first].join === "&&"
      afterCd = !errexit || skippable || next === "&&" || next === "||"
      // `a | cd X` 의 cd 는 subshell 에서 돌아 cwd 를 바꾸지 않는다
      unsafe = join !== null && PIPE.has(join)
      justCd = true
      continue
    }
    if (afterCd && unsafe && GIT_WRITE.test(segment)) return true
  }
  return false
}

function unsafeGitAfterCd(command: string): boolean {
  const source = stripHeredocs(command)
  // 큰따옴표 안의 명령 치환은 가려져 있다. `D="$(mktemp -d)"` 가 실패할 수 있는 대입으로 보이게 백틱을 남긴다
  let text = mask(source).replace(/"_+"/g, (quoted, at: number) => (/\$\(|`/.test(source.slice(at, at + quoted.length)) ? '"`' + quoted.slice(2) : quoted))
  // 안쪽 괄호부터 따로 판정한다. 바깥에서는 그 안의 cd 를 지우고 git 쓰기가 있었다는 것만 남긴다
  for (let m = SUBSHELL.exec(text); m; m = SUBSHELL.exec(text)) {
    if (unsafeFlat(m[1])) return true
    text = text.slice(0, m.index) + standIn(m[1]) + text.slice(m.index + m[0].length)
  }
  return unsafeFlat(text)
}

// 훅 입력을 읽어 막을 때만 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export function main(readInput?: () => string): number {
  const command = hookCommand(readInput?.())
  if (command !== null && unsafeGitAfterCd(command)) {
    const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: REASON }
    process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n")
  }
  return 0
}

if (directRun(import.meta)) main()
