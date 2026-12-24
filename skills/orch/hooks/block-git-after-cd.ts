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
//     - `cd X && { a; b; } && git push` 처럼 하나뿐인 cd 뒤에 연 묶음 안의 연결은 세지 않는다. cd 가 실패하면 묶음을 통째로 건너뛴다.
//       그 안의 `|| exit` 도 돌지 않으므로 cd 실패를 막은 것으로 보지 않는다.
//       `a || cd X && { b; c; }` 처럼 `||` 뒤의 cd 와 파이프에 물린 cd 는 옮기지 않고도 묶음이 돌 수 있어 안의 연결도 센다
//       `cd X && for ...; do ...; done && git push` 처럼 묶음 대신 쓴 for, while, until, select, if, case 도 안에 cd 가 없으면 같다
//     - `cd X && { cd Y || exit 1; }; git push` 의 `|| exit` 는 안쪽 cd 만 막는다. 묶음이 닫히면 바깥 cd 로 다시 판정한다
//       묶음 대신 if, for, case 같은 제어문을 써도 같다
//     - `if cd X; then ...; fi` 는 cd 가 실패해도 뒤 명령이 돈다. 뒤와 else 안의 git 쓰기는 따로 본다. else 에 exit 나 return 이 있으면 멈추는 것으로 보고 통과시킨다
//     - 반복문 안의 `cd X || continue`(break 도 같다)와 else 가 continue 로 끝나는 `if cd X` 는 그 반복문 안에서만 안전하다. 반복문이 끝나면 어느 폴더인지 모른다
//     - `a || cd X && git push` 는 a 가 성공하면 cd 를 건너뛰고 git 쓰기가 원래 폴더에서 돌아 거부한다. `cd X || cd Y` 는 어느 쪽이든 옮긴 것이라 통과한다
//     - 파이프에 물린 `|| exit` 는 subshell 만 끝내 cd 실패를 막지 못한다
//     - `echo git push` 는 실행하지 않아 통과한다. 뒤에 파이프가 있으면 `| sh` 로 실행될 수 있어 쓰기로 본다
//     - `|| { git push; exit 1; }` 처럼 멈추기 전에 git 쓰기가 있는 묶음은 `|| exit` 로 줄여 읽지 않는다
//     - 백틱은 `$(...)` 와 같게 읽는다
//     - 파이프나 `&` 에 물린 `{ }` 묶음은 subshell 에서 돌아 괄호처럼 따로 판정한다
//     - 괄호 subshell 과 `$(...)` 안의 cd 는 바깥 cwd 를 바꾸지 않는다. 그 안은 따로 판정하고 바깥에서는 지운다
//     - cd 없이 쓰는 git 쓰기는 Bash 도구의 cwd 에서 돈다. 이 hook 은 보지 않는다
//
// 입력은 stdin 의 hook JSON 이다. 거부할 때만 deny 결정을 stdout 으로 낸다. 읽지 못한 입력은 통과시킨다.
// 진입점 bash-gate.ts 가 이 파일을 node 로 띄운다. 판정 범위를 넓히면 lib/bash-rules.ts 의 사전 확인도 함께 넓힌다.

import { directRun, hookCommand, mask, pieces, stripHeredocs } from "./shell-text.ts"
import type { Piece } from "./shell-text.ts"

const GIT_WRITE = /(?:^|[\s(])git\s+(?:(?:-c\s+\S+|--no-pager|--paginate|-[pP]|--no-optional-locks)\s+)*(?:merge|commit|push|reset|rebase)(?![\w-])/
const CD = /^\s*(?:(?:do|then|else|\{|command|builtin|[A-Za-z_]\w*=[^\s()]*)\s+)*(?:cd|pushd)(?:\s|$)/
const GUARD = /^\s*(?:exit|return)\b/
// 반복문 안에서만 cd 실패를 막는다
const LOOP_GUARD = /^\s*(?:continue|break)\b/
// 글자만 내는 명령. 백틱(명령 치환이 있던 자리)이 들면 안에서 git 쓰기가 돌 수 있어 뺀다
const PRINTS = /^\s*(?:(?:do|then|else|\{|command|builtin|[A-Za-z_]\w*=[^\s()]*)\s+)*(?:echo|printf)\s[^`]*$/
const ERREXIT = /^\s*set\s+(?:-[a-zA-Z]*e[a-zA-Z]*|-o\s+errexit)\b/
const ERREXIT_OFF = /^\s*set\s+(?:\+[a-zA-Z]*e[a-zA-Z]*|\+o\s+errexit)\b/
// 실패하지 않는 명령. 명령 치환이 든 대입은 실패할 수 있어 뺀다
const NEVER_FAILS = /^\s*(?:(?:set|export|echo|printf|true|:)(?:\s|$)|[A-Za-z_]\w*=[^\s`]*\s*$)[^<>]*$/
// `|| { echo 실패; exit 1; }` 는 `|| exit` 와, `|| { echo 실패; continue; }` 는 `|| continue` 와 같다. 파이프에 물리면 subshell 만 끝낸다
const BRACE_GUARD = /\|\|\s*\{(?:[^{}]*\b(?:exit|return)\b[^{}]*|(?:[^{}]*[;\n])?[ \t]*(?:continue|break)(?:[ \t]+\d+)?\s*[;\n]\s*)\}(?!\s*\|(?!\|))/g
// continue 나 break 로 끝나는 else 갈래
const LOOP_END = /(?:^|[;\n])[ \t]*(?:continue|break)(?:[ \t]+\d+)?\s*[;\n]\s*$/
const SUBSHELL = /\$?\(([^()]*)\)/
const PIPE = new Set(["|", "|&"])
// 묶음의 `{` 와 `}`. `${x}` 와 `{a,b}` 의 중괄호는 묶음이 아니다
const BRACE = /\$\{[^{}]*\}|(?<![^\s;&|(])\{(?=\s)|(?<=[\s;&])\}(?![^\s;&|<>])/g
// `if cd X; then ...; fi`. 안에 다른 if 나 elif 가 있으면 짝을 가리지 않고 두고, 1번은 cd 가 든 조건, 2번은 then 뒤, 3번은 else 뒤의 글이다
const IF_CD =
  /(?<![^\s;&|({])if\s+((?:cd|pushd)\s(?:[^;&|\n]|&&|\|(?!\|)&?){0,500})[;\n]\s*then\s((?:(?!\b(?:if|elif|else|fi)\b)[^])*)(?:\belse\s((?:(?!\b(?:if|elif|else|fi)\b)[^])*))?(?<=[;\n]\s*)fi(?![^\s;&|<>])/g
// 묶음처럼 통째로 건너뛰는 제어문의 처음과 끝
const LOOP = /^(?:for|while|until|select)$/
const CONTROL = /(?<![^\s;&|({])(?:(?:for|while|until|select|if|case)(?=\s)|(?:done|fi|esac)(?![^\s;&|<>]))/g
// 묶음의 `{` 앞에 올 수 있는 글
const OPENS = /^\s*(?:(?:\{|!|time|if|then|elif|else|while|until|do)\s+)*$/

const REASON =
  "orch: `cd X;` 나 줄바꿈 뒤에 git 쓰기 명령(merge, commit, push, reset, rebase)을 두지 않는다. " +
  "cd 가 실패해도 다음 명령이 돌아 다른 체크아웃에 쓴다. " +
  "`cd X && git ...` 로 잇거나 `git -C X ...` 로 쓴다."

// 파일을 열지 못하면 `echo` 도 실패한다. /dev/null 은 늘 열린다
function neverFails(segment: string): boolean {
  return NEVER_FAILS.test(segment.replace(/\d*>>?\s*\/dev\/null(?=\s|$)/g, ""))
}

// 따로 판정한 subshell 이 있던 자리에 남길 글. git 쓰기가 있었다는 것만 남긴다.
// `x=$(git push)` 도 쓰기로 보이게 앞을 띄운다. `x=$(cd X && git push)` 는 안쪽 cd 가 폴더를 정해 띄우지 않는다. 실패할 수 있는 치환이고 `echo $(git push)` 도 쓰기로 보이게 백틱을 남긴다
function standIn(inner: string): string {
  if (!GIT_WRITE.test(" " + inner)) return "``"
  return CD.test(inner) ? "git commit ``" : " git commit ``"
}

// 조각마다 git 쓰기를 실행하는지 본다. `echo git push` 는 뒤에 파이프가 없을 때만 글자다
function writesGit(text: string, parts: Piece[]): (index: number) => boolean {
  const lastPipe = parts.findLastIndex(({ join }) => join !== null && PIPE.has(join))
  return (index) => {
    const segment = text.slice(parts[index].start, parts[index].end)
    return GIT_WRITE.test(segment) && (index < lastPipe || !PRINTS.test(segment))
  }
}

function guardOf(group: string): string {
  const parts = pieces(group)
  const writes = writesGit(group, parts)
  if (parts.some((_, index) => writes(index))) return group
  return /\b(?:exit|return)\b/.test(group) ? "|| exit" : "|| continue"
}

// 괄호가 없는 가린 글 한 덩어리를 판정한다. 파이프나 `&` 에 물린 `{ }` 묶음은 안쪽부터 따로 판정하고 지운다.
function unsafeFlat(input: string): boolean {
  if (unsafeGroups(input)) return true
  // 갈래 안은 위에서 봤다. cd 가 실패해 갈래를 건너뛴 채 뒤 명령이 도는지만 더 본다. if 는 이때 0 으로 끝나 `fi && git push` 도 돈다
  let branch = false
  const after = input.replace(IF_CD, (all, cd: string, then: string, other = "") => {
    // 파이프에 물린 cd 는 폴더를 옮기지 않아 then 갈래와 else 의 exit 도 믿을 수 없다
    const piped = cd.includes("|")
    branch ||= unsafeGroups(`${cd}; ${other}`) || (piped && unsafeGroups(`${cd} && { ${then} }`))
    if (!piped && /\b(?:exit|return)\b/.test(other)) return all
    return LOOP_END.test(other) ? `${cd} || continue; :` : `${cd} && :; :`
  })
  return branch || (after !== input && unsafeGroups(after))
}

function unsafeGroups(input: string): boolean {
  const text = input.replace(BRACE_GUARD, guardOf)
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
  // 닫히지 않은 `{` 는 `echo {` 같은 글자다. 짝이 어긋났을 수 있어 묶음으로 봐주지 않는다
  return unsafeChain(groups.map((group) => group.text).join("{") + text.slice(from), false, groups.length === 1)
}

// nest 는 모든 묶음과 제어문의 깊이를, step 은 통째로 건너뛴다고 봐줄 수 있는 것만의 깊이를 바꾼다
type Step = { at: number; step: number; nest: number; loop?: true }

// 묶음과 제어문을 여닫는 자리. 명령 자리에 있고 짝이 닫힌 `{` 만 센다. `echo { ;` 의 글자를 세면 뒤의 연결을 놓친다
function braceSteps(text: string, parts: Piece[]): Step[] {
  const steps: Step[] = []
  // 아직 닫히지 않은 `{`. 짝을 찾으면 깊이를 올린다
  const open: Step[] = []
  let part = 0
  for (const { 0: found, index: at } of text.matchAll(BRACE)) {
    if (found[0] === "$") continue
    while (part + 1 < parts.length && parts[part + 1].start <= at) part++
    if (found === "{" && !OPENS.test(text.slice(parts[part].start, at))) continue
    const change = found === "}" ? -1 : 0
    const brace: Step = { at, step: change, nest: change }
    if (found === "{") open.push(brace)
    else {
      const start = open.pop()
      if (start) start.step = start.nest = 1
    }
    steps.push(brace)
  }
  const controls: Step[] = []
  part = 0
  for (const { 0: found, index: at } of text.matchAll(CONTROL)) {
    while (part + 1 < parts.length && parts[part + 1].start <= at) part++
    const before = text.slice(parts[part].start, at)
    if (!/^(?:done|fi|esac)$/.test(found)) {
      if (OPENS.test(before)) controls.push({ at, step: 1, nest: 1, ...(LOOP.test(found) ? { loop: true } : {}) })
      continue
    }
    const start = before.trim() === "" ? controls.pop() : undefined
    // 안의 cd 는 `if cd` 나 case 의 갈래처럼 이 훅이 cd 로 읽지 않는 자리에 있을 수 있다. 그런 제어문은 묶음으로 봐주지 않는다
    if (!start) continue
    if (/\b(?:cd|pushd)\s/.test(text.slice(start.at, at))) start.step = 0
    steps.push(start, { at, step: -start.step, nest: -1, ...(start.loop ? { loop: true } : {}) })
  }
  return steps.sort((a, b) => a.at - b.at)
}

// 연결자로 이은 명령을 차례로 본다. errexit 은 이 글 앞에서 `set -e` 가 켜졌는가, paired 는 중괄호의 짝이 모두 맞는가다
function unsafeChain(text: string, errexit: boolean, paired = true): boolean {
  let afterCd = false
  let unsafe = false
  // 빈 조각 앞에 있던 `;` 나 줄바꿈. 다음 조각이 `}` 인지 보고 센다
  let ended = false
  // cd 바로 뒤 조각이면 참이다. 그 조각이 `|` 로 이어지면 cd 가 파이프에 물린 것이다
  let justCd = false
  const parts = pieces(text)
  const writes = writesGit(text, parts)
  const braces = braceSteps(text, parts)
  let next = 0
  // 지금 자리와 마지막 cd 가 든 묶음의 깊이. 묶음이 닫히면 cd 는 바깥 묶음의 것이 된다
  let depth = 0
  let cdDepth = 0
  // 봐주지 않는 제어문까지 센 깊이
  let nest = 0
  let cdNest = 0
  // 열린 반복문마다 그 바깥의 깊이
  const loops: number[] = []
  let cds = 0
  // cd 까지 오는 길에 cd 를 건너뛰고도 이어질 수 있는 연결자가 있었는가
  let passable = false
  // 실패하면 지금 묶음을 통째로 건너뛰는 바깥 cd 의 깊이. 안쪽의 `cd Y || exit` 는 이 cd 의 실패를 막지 못한다
  // enclosing 은 그런 묶음 안에 있다는 것이고, 안에서 cd 를 다시 판정하면 outer 에 옮겨 묶음이 닫힐 때 바깥 cd 로 돌아온다
  let enclosing: number | null = null
  let outer: number | null = null
  const enclose = () => {
    if (enclosing === null && afterCd && (!unsafe || skipped) && nest > cdNest) enclosing = cdNest
  }
  // `a || cd X` 처럼 앞이 성공하면 건너뛰는 자리의 깊이. 그 자리가 끝날 때까지 cd 가 있는지 본다
  let optional: number | null = null
  // 마지막 cd 가 그런 자리에 있었는가. `a || cd X && { ... }` 의 묶음은 cd 가 실패하면 통째로 건너뛰어진다
  let skipped = false
  // 이 깊이로 돌아오면 cd 를 건너뛰었을 수 있어 원래 폴더인지 모른다
  let lost: number | null = null
  const passBraces = (to: number) => {
    for (; next < braces.length && braces[next].at < to; next++) {
      const { step, nest: change, loop } = braces[next]
      if (loop && change > 0) loops.push(nest)
      else if (loop) loops.pop()
      depth += step
      nest += change
      cdDepth = Math.min(cdDepth, depth)
      cdNest = Math.min(cdNest, nest)
    }
  }
  for (const [index, { join, start, end }] of parts.entries()) {
    const segment = text.slice(start, end)
    passBraces(start)
    if (outer !== null && !afterCd && nest <= outer) {
      afterCd = true
      cdDepth = depth
      cdNest = nest
      outer = null
    }
    if (enclosing !== null && nest <= enclosing) enclosing = null
    enclose()
    if (lost !== null && nest <= lost) {
      afterCd = true
      unsafe = true
      cdDepth = depth
      cdNest = nest
      lost = null
    }
    if (optional !== null && nest <= optional) optional = null
    // `cd X || cd Y` 의 cd Y 를 건너뛰었으면 X 로 옮긴 것이다
    if (optional === null && join === "||" && !(afterCd && !unsafe)) optional = nest
    // cd 뒤에 연 묶음 안인가. 앞에 다른 cd 가 있었으면 이 cd 를 건너뛰고 묶음이 돌 수 있어 안의 연결도 센다
    const inner = depth > cdDepth
    const gated = paired && inner && cds === 1 && !passable
    if (cds === 0 && (join === "||" || (join !== null && PIPE.has(join)))) passable = true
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
    const following = parts[index + 1]?.join ?? null
    if (afterCd && join === "||" && !unsafe && !inner && !(following !== null && PIPE.has(following))) {
      const loop = loops.at(-1)
      const skips = LOOP_GUARD.test(segment) && loop !== undefined && cdNest > loop
      if (skips || GUARD.test(segment)) {
        // `cd X || exit` 뒤에는 cd 가 성공했거나 이미 멈췄다. `cd X || continue` 는 그 반복문 안에서만 그렇다
        afterCd = false
        outer ??= enclosing
        if (skips) lost = loop
        continue
      }
    }
    const chained = ends || join === "&&" || (join !== null && PIPE.has(join) && !cdPiped)
    if (afterCd && join !== null && !gated && (broken || !chained)) unsafe = true
    if (ERREXIT.test(segment)) errexit = true
    else if (ERREXIT_OFF.test(segment)) errexit = false
    if (CD.test(segment)) {
      cds += 1
      passBraces(end)
      if (outer !== null && nest <= outer) outer = null
      enclose()
      outer ??= enclosing
      skipped = optional !== null
      if (optional !== null) lost = optional
      cdDepth = depth
      cdNest = nest
      // errexit 은 `&&`, `||` 묶음의 마지막 명령이 실패할 때만 멈춘다. `cd X && a` 의 cd 와 `a && cd X` 의 a 가 실패하면 다음 줄이 돈다
      // 앞이 모두 `echo` 나 대입처럼 실패하지 않는 명령이면 cd 만 본다
      let first = index
      while (parts[first].join === "&&" && neverFails(text.slice(parts[first - 1].start, parts[first - 1].end))) first--
      const skippable = parts[first].join === "&&"
      afterCd = !errexit || skippable || following === "&&" || following === "||"
      // `a | cd X` 의 cd 는 subshell 에서 돌아 cwd 를 바꾸지 않는다
      unsafe = join !== null && PIPE.has(join)
      justCd = true
      continue
    }
    if (afterCd && unsafe && writes(index)) return true
  }
  return false
}

function unsafeGitAfterCd(command: string): boolean {
  const source = stripHeredocs(command)
  // 큰따옴표 안의 명령 치환은 가려져 있다. `D="$(mktemp -d)"` 가 실패할 수 있는 대입으로 보이게 백틱을 남긴다
  // 백틱은 괄호로 바꿔 명령 치환으로 읽는다. 길이가 그대로라 원문과 자리가 맞는다
  const masked = mask(source).replace(/(?<!\\)`([^`]*)`/g, "($1)")
  let text = masked.replace(/"_+"/g, (quoted, at: number) => (/\$\(|`/.test(source.slice(at, at + quoted.length)) ? '"`' + quoted.slice(2) : quoted))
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
