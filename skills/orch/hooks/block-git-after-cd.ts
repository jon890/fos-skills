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
//     - `a || cd X && git push` 는 a 가 성공하면 cd 를 건너뛰고 git 쓰기가 원래 폴더에서 돌아 거부한다. `cd X || cd Y` 는 어느 쪽이든 옮긴 것이라 통과한다
//     - 파이프나 `&` 에 물린 `|| exit` 와 `if cd X; ... else exit 1; fi` 는 subshell 만 끝내 cd 실패를 막지 못한다
//     - `cd X || continue` 와 `echo git push` 는 봐주지 않는다. 앞의 것은 반복문 뒤나 파이프, `&` 에서 cd 실패를 막지 못하고, 뒤의 것은 `| sh` 나 `eval` 로 실행될 수 있다.
//       예외를 두면 위험한 명령이 함께 통과한다. 잘못 막힌 명령은 고쳐 쓰면 되지만 놓친 명령은 엉뚱한 폴더에 쓴다
//     - `|| { git push; exit 1; }` 처럼 멈추기 전에 git 쓰기가 있는 묶음은 `|| exit` 로 줄여 읽지 않는다
//     - 백틱은 `$(...)` 와 같게 읽는다
//     - 파이프나 `&` 에 물린 `{ }` 묶음은 subshell 에서 돌아 괄호처럼 따로 판정한다
//       다만 안에 cd 와 함께 exit, return, `set -e` 가 있으면 cd 실패에서 전체가 멈춘다고 여긴 것일 수 있어, 다음 cd 까지 뒤의 git 쓰기를 거부한다.
//       `{ cd X && a; } && b & git push` 처럼 `&&`, `||` 로 이은 전체가 `&` 에 물린 것도 같다. cd 가 든 반복문과 조건문은 exit 가 없어도 같다
//     - `time cd X` 는 `cd X` 와 같게 본다
//     - `if ! cd X; then ...; fi` 의 then 과 `case` 이름표 바로 뒤에 cd 가 있는 갈래는 그 안의 git 쓰기만 본다.
//       `fi` 와 `esac` 뒤는 보지 않는다. 갈래가 `continue` 나 `die` 같은 함수로 멈추는지 알 수 없어 안전한 명령을 막게 된다
//       then 은 cd 가 이미 실패한 상태에서 시작한다고 보고, 다시 cd 해 `&&` 로 이은 쓰기는 통과시킨다
//       then 안에 다른 `if`, `case`, `while`, `until` 이, `case` 갈래 안에 다른 `case` 가 있으면 짝을 가리지 않고 둔다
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
const ERREXIT = /^\s*set\s+(?:-[a-zA-Z]*e[a-zA-Z]*|-o\s+errexit)\b/
const ERREXIT_OFF = /^\s*set\s+(?:\+[a-zA-Z]*e[a-zA-Z]*|\+o\s+errexit)\b/
// 실패하지 않는 명령. 명령 치환이 든 대입은 실패할 수 있어 뺀다
const NEVER_FAILS = /^\s*(?:(?:set|export|echo|printf|true|:)(?:\s|$)|[A-Za-z_]\w*=[^\s`]*\s*$)[^<>]*$/
// `|| { echo 실패; exit 1; }` 는 `|| exit` 와 같다. 파이프나 `&` 에 물리면 subshell 만 끝낸다
const BRACE_GUARD = /\|\|\s*\{[^{}]*\b(?:exit|return)\b[^{}]*\}/g
// 묶음이나 제어문을 닫은 뒤가 파이프나 `&` 로 이어진다. `2>&1` 과 `&>` 의 `&` 는 리다이렉션이다
const FORKED = /^[^;&|\n]*(?:[<>]&[^;&|\n]*|&>[^;&|\n]*)*(?:\|(?!\|)|(?<![<>])&(?![&>]))/
const SUBSHELL = /\$?\(([^()]*)\)/
const PIPE = new Set(["|", "|&"])
// 묶음의 `{` 와 `}`. `${x}` 와 `{a,b}` 의 중괄호는 묶음이 아니다
const BRACE = /\$\{[^{}]*\}|(?<![^\s;&|(])\{(?=\s)|(?<=[\s;&])\}(?![^\s;&|<>])/g
// `if cd X; then ...; fi`. 안에 다른 if 나 elif 가 있으면 짝을 가리지 않고 두고, 1번은 cd 가 든 조건, 2번은 then 뒤, 3번은 else 뒤의 글이다
const IF_CD =
  /(?<![^\s;&|({])if\s+((?:cd|pushd)\s(?:[^;&|\n]|&&|\|(?!\|)&?){0,500})[;\n]\s*then\s((?:(?!\b(?:if|elif|else|fi)\b)[^])*)(?:\belse\s((?:(?!\b(?:if|elif|else|fi)\b)[^])*))?(?<=[;\n]\s*)fi(?![^\s;&|<>])/g
// `time cd X` 의 time
const TIMED_CD = /(?<![^\s;&|({)])time\s+(?:-p\s+)?(?=(?:cd|pushd)\s)/g
// 안의 cd 가 성공했는지 이 훅이 읽지 못할 수 있는 제어문
const BRANCHES = /(?<![^\s;&|({)])(?:if|case|while|until)\s/
// `if ! cd X; then ...` 의 조건과 then 갈래. cd 가 실패했을 때 도는 갈래다
const IF_NOT_CD =
  /(?<![^\s;&|({)])if\s+!\s+(?:cd|pushd)\s[^;&|\n]{0,500}[;\n]\s*then\s((?:(?!(?<![^\s;&|({)])(?:if|elif|else|fi|case|while|until)(?![^\s;&|<>]))[^])*)(?=(?:elif|else|fi)(?![^\s;&|<>]))/g
// case 의 이름표 뒤 갈래. 이름표의 여는 괄호까지 쓴 `(a)` 는 앞에서 `` 로 바뀐다
const CASE_ARM = /(?:(?<![^\s;&|({)])case\s[^;&|()\n]{0,500}\sin\s|;;&?|;&)\s*(?:[^;&()\n]{0,500}\)|``)[ \t]*((?:(?!;;|;&|(?<![^\s;&|({)])(?:case|esac)(?![^\s;&|<>]))[^)])*)(?=;;|;&|esac)/g
// 묶음처럼 통째로 건너뛰는 제어문의 처음과 끝
const CONTROL = /(?<![^\s;&|({])(?:(?:for|while|until|select|if|case)(?=\s)|(?:done|fi|esac)(?![^\s;&|<>]))/g
// 묶음의 `{` 앞에 올 수 있는 글
const OPENS = /^\s*(?:(?:\{|!|time|if|then|elif|else|while|until|do)\s+)*$/

const REASON =
  "orch: `cd X;` 나 줄바꿈 뒤에 git 쓰기 명령(merge, commit, push, reset, rebase)을 두지 않는다. " +
  "cd 가 실패해도 다음 명령이 돌아 다른 체크아웃에 쓴다. " +
  "`[ -d .git ] || cd X && git ...` 처럼 `||` 뒤의 cd 도 앞이 성공하면 건너뛰어 막는다. " +
  "파이프나 `&` 에 물린 묶음과 반복문 안의 cd 와 exit 는 밖에 미치지 않아 뒤의 git 쓰기를 막는다. " +
  "`cd X && git ...` 로 잇거나 `git -C X ...` 로 쓴다."
const THEN_REASON = " `if ! cd X` 의 then 은 cd 가 실패했을 때 돈다."

// 파일을 열지 못하면 `echo` 도 실패한다. /dev/null 은 늘 열린다
function neverFails(segment: string): boolean {
  return NEVER_FAILS.test(segment.replace(/\d*>>?\s*\/dev\/null(?=\s|$)/g, ""))
}

// forkedCds 가 읽는 낱말. 묶음과 제어문의 처음과 끝, 갈래와 몸통의 처음, case 이름표의 `)`, 연결자다. `2>&1` 과 `&>` 는 가린 글에 없다
const WORDS = /\$\{[^{}]*\}|&&|\|\||\|&|[;\n|&)]|(?<![^\s;&|({)])(?:\{(?=\s)|\}(?![^\s;&|<>])|(?:for|while|until|select|if|case|then|do|elif|else)(?=\s)|(?:done|fi|esac)(?![^\s;&|<>]))/g
const CLOSES: Record<string, string> = { "}": "{", done: "do", fi: "if", esac: "case" }
// 묶음을 닫는 낱말 앞에 올 수 있는 글. 앞의 묶음이나 따로 판정한 subshell 뒤에는 연결자가 없어도 된다
const CLOSED = /^\s*(?:(?:\}|done|fi|esac|``)\s*)*$/
const PREFIXED = /^\s*(?:(?:!|time)\s+)*$/
const CD_WORD = /(?<![^\s;&|({)])(?:cd|pushd)(?=\s|$)/
const STOPS = /(?<![^\s;&|({)])(?:(?:exit|return)\b|set\s+(?:-[a-zA-Z]*e|-o\s+errexit\b))/
// cd 를 했다고 읽지만 `||` 때문에 뒤의 git 쓰기를 늘 거부하게 되는 글
const LOST_CD = "; cd . || : "

// 닫은 자리 뒤의 글. 긴 명령에서 되풀이해 읽지 않게 자른다
const tail = (text: string, at: number) => text.slice(at, at + 1_000)

// 바깥 cd 가 실패해도 안의 cd 가 폴더를 정하는 git 쓰기의 표시. 그런 쓰기를 봐줄 때 withoutOwn 으로 지운다
const OWN = "git commit``"
const withoutOwn = (text: string) => text.replaceAll(OWN, "``")

// 따로 판정한 subshell 이 있던 자리에 남길 글. git 쓰기가 있었다는 것만 남긴다.
// `x=$(git push)` 도 쓰기로 보이게 앞을 띄운다. `x=$(cd X && git push)` 는 안쪽 cd 가 폴더를 정해 띄우지 않는다. 쓰기가 아니면 실패할 수 있는 치환으로 보이게 백틱을 남긴다
function standIn(inner: string): string {
  if (!GIT_WRITE.test(" " + inner)) return "``"
  const own = CD_WORD.test(inner) && (BRANCHES.test(inner) || !unsafeGroups(inner.replace(TIMED_CD, ""), true))
  return (CD.test(inner) ? "git commit" : " git commit") + (own ? "``" : "")
}

// unsafeFlat 이 놓치는 꼴만 다시 본다. `time cd X`, `if ! cd X` 의 then, case 이름표 바로 뒤의 cd 다. 막을 때는 거절 문구에 더할 글을, 아니면 null 을 낸다
function hiddenReason(input: string): string | null {
  // `|| continue` 와 `|| break` 뒤의 쓰기는 cd 가 성공했을 때만 돈다. 앞 글은 잘라 본다. 긴 명령에서 낱말마다 처음까지 되짚으면 훅의 제한 시간을 넘긴다
  const known = withoutOwn(input).replace(/(?<![^\s;&|({)])(?:continue|break)(?![^\s;&|<>])/g, (word, at: number, all: string) =>
    /\|\|\s*(?:\{[^{}]*)?$/.test(all.slice(Math.max(0, at - 500), at)) ? "exit" : word,
  )
  const text = known.replace(TIMED_CD, "")
  if (text !== known && unsafeFlat(text)) return ""
  const sets = errexitSets(text)
  // 갈래만 떼어 봐도 앞에서 켠 `set -e` 는 남는다
  const inherited = (at: number) => (ERREXIT.test(sets.findLast((set) => set.start < at)?.segment ?? "") ? "set -e; " : "")
  for (const { 1: then, index } of text.matchAll(IF_NOT_CD)) if (GIT_WRITE.test(then) && unsafeGroups(inherited(index) + then, true)) return THEN_REASON
  for (const { 1: arm, index } of text.matchAll(CASE_ARM)) if (CD.test(arm) && unsafeFlat(inherited(index) + arm)) return ""
  return null
}

// 글의 자리. raw 는 받은 글, out 은 바꿔 쓴 조각의 번호다
type Mark = { raw: number; out: number }
// 열린 묶음 하나. list 는 `;`, `&`, 줄바꿈 뒤에서, element 는 모든 연결자 뒤에서 시작한 명령이다. looped 는 그 안의 제어문에 cd 가 있었는가다
type Frame = { kind: string; start: number; list: Mark; element: Mark; piped: boolean; looped: { list: boolean; element: boolean } }

// 파이프나 `&` 에 통째로 물린 명령 가운데 안의 cd 와 exit 가 밖의 git 쓰기까지 막는다고 헷갈릴 것을 LOST_CD 로 바꾼다.
// 바꾼 것이 없으면 null 이다. 그 명령 안에 다시 물린 것이 있으면 바꾸기 전에 안을 판정하고, 거부할 것이면 unsafe 가 참이다
function forkedCds(input: string): { text: string; unsafe: boolean } | null {
  const out: string[] = []
  let done = 0
  let replaced = false
  let unsafe = false
  const copy = (to: number): Mark => {
    out.push(input.slice(done, to))
    done = to
    return { raw: to, out: out.length }
  }
  const frames: Frame[] = []
  const open = (kind: string, start: number, at: Mark) => frames.push({ kind, start, list: at, element: at, piped: false, looped: { list: false, element: false } })
  open("", 0, copy(0))
  // from 부터 지금까지가 subshell 에서 돈다
  const settle = (from: Mark, looped: boolean) => {
    const raw = input.slice(from.raw, done)
    if (!CD_WORD.test(raw) || !(looped || STOPS.test(raw))) return
    const body = out.slice(from.out).join("")
    if (body.includes(LOST_CD)) unsafe ||= unsafeGroups(body)
    out.length = from.out
    out.push(LOST_CD)
    replaced = true
  }
  const next = (frame: Frame, at: Mark, list: boolean) => {
    frame.element = at
    frame.looped.element = false
    if (!list) return
    frame.list = at
    frame.looped.list = false
  }
  for (const { 0: word, index } of input.matchAll(WORDS)) {
    if (word[0] === "$") continue
    const frame = frames[frames.length - 1]
    const end = index + word.length
    const before = input.slice(frame.element.raw, index)
    if (/^[;\n|&]/.test(word)) {
      copy(index)
      const pipe = PIPE.has(word)
      if (pipe || frame.piped) settle(frame.element, frame.looped.element)
      if (word === "&") settle(frame.list, frame.looped.list)
      frame.piped = pipe
      next(frame, copy(end), !pipe && word !== "&&" && word !== "||")
    } else if (word === ")") {
      if (frame.kind === "case") next(frame, copy(end), true)
    } else if (word in CLOSES) {
      if (frame.kind !== CLOSES[word] || frames.length === 1 || !CLOSED.test(before)) continue
      frames.pop()
      const outer = frames[frames.length - 1]
      if (word !== "}" && CD_WORD.test(input.slice(frame.start, index))) outer.looped = { list: true, element: true }
    } else if (/^(?:then|do|elif|else)$/.test(word)) {
      if (frame.kind === (word === "do" ? "do" : "if") && PREFIXED.test(before)) next(frame, copy(end), true)
    } else if (PREFIXED.test(before) || (word === "{" && /``\s*$|^\s*function\s+\S+\s*$/.test(before))) {
      open(word === "{" || word === "if" || word === "case" ? word : "do", index, copy(end))
    }
  }
  copy(input.length)
  const last = frames[frames.length - 1]
  if (last.piped) settle(last.element, last.looped.element)
  return replaced ? { text: out.join(""), unsafe } : null
}

// 괄호가 없는 가린 글 한 덩어리를 판정한다. 파이프나 `&` 에 물려 밖에 미치지 않는 cd 는 옮기지 못한 것으로 바꾼 글도 본다
function unsafeFlat(input: string): boolean {
  if (unsafePlain(input)) return true
  const forked = forkedCds(input)
  return forked !== null && (forked.unsafe || unsafePlain(forked.text))
}

// 파이프나 `&` 에 물린 `{ }` 묶음은 안쪽부터 따로 판정하고 지운다.
function unsafePlain(input: string): boolean {
  if (unsafeGroups(input)) return true
  // 갈래 안은 위에서 봤다. cd 가 실패해 갈래를 건너뛴 채 뒤 명령이 도는지만 더 본다. if 는 이때 0 으로 끝나 `fi && git push` 도 돈다
  let branch = false
  // forked 가 참이면 파이프나 `&` 에 물린 if 도 줄인다. 그 안의 exit 는 subshell 만 끝낸다. 줄이면 갈래 안의 git 쓰기가 사라지므로 줄이지 않은 글도 따로 본다
  const skipped = (forked: boolean) =>
    input.replace(IF_CD, (all, cd: string, then: string, other = "", at: number) => {
      // 파이프에 물린 cd 는 폴더를 옮기지 않아 then 갈래와 else 의 exit 도 믿을 수 없다
      const piped = cd.includes("|")
      if (forked) branch ||= unsafeGroups(`${cd}; ${other}`) || (piped && unsafeGroups(`${cd} && { ${then} }`))
      const subshell = piped || FORKED.test(tail(input, at + all.length)) || /(?:^|[^|])\|&?\s*$/.test(input.slice(Math.max(0, at - 200), at))
      const stops = /\b(?:exit|return)\b/.test(other)
      return (!piped && !stops) || (forked && subshell) ? `${cd} && :; :` : all
    })
  const texts = new Set([skipped(false), skipped(true)])
  texts.delete(input)
  return branch || [...texts].some((text) => unsafeGroups(text))
}

// `set -e` 나 `set +e` 가 든 조각
function errexitSets(text: string): { start: number; segment: string }[] {
  return pieces(text)
    .map(({ start, end }) => ({ start, segment: text.slice(start, end) }))
    .filter(({ segment }) => ERREXIT.test(segment) || ERREXIT_OFF.test(segment))
}

// failed 가 참이면 cd 가 이미 실패한 채 시작한 글로 본다
function unsafeGroups(input: string, failed = false): boolean {
  const text = input.replace(BRACE_GUARD, (group, at: number) => (GIT_WRITE.test(group) || FORKED.test(tail(input, at + group.length)) ? group : "|| exit"))
  const sets = errexitSets(text)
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
      const errexit = sets.findLast((set) => set.start < group.start)
      if (unsafeChain(group.text, errexit !== undefined && ERREXIT.test(errexit.segment))) return true
      outer.text += standIn(group.text)
    } else outer.text += `{${group.text}}`
  }
  // 닫히지 않은 `{` 는 `echo {` 같은 글자다. 짝이 어긋났을 수 있어 묶음으로 봐주지 않는다
  const rest = groups.map((group) => group.text).join("{") + text.slice(from)
  return unsafeChain(failed ? withoutOwn(rest) : rest, false, groups.length === 1, failed)
}

// nest 는 모든 묶음과 제어문의 깊이를, step 은 통째로 건너뛴다고 봐줄 수 있는 것만의 깊이를 바꾼다
type Step = { at: number; step: number; nest: number }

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
      if (OPENS.test(before)) controls.push({ at, step: 1, nest: 1 })
      continue
    }
    const start = before.trim() === "" ? controls.pop() : undefined
    // 안의 cd 는 `if cd` 나 case 의 갈래처럼 이 훅이 cd 로 읽지 않는 자리에 있을 수 있다. 그런 제어문은 묶음으로 봐주지 않는다
    if (!start) continue
    if (/\b(?:cd|pushd)\s/.test(text.slice(start.at, at))) start.step = 0
    steps.push(start, { at, step: -start.step, nest: -1 })
  }
  return steps.sort((a, b) => a.at - b.at)
}

// 조각마다 subshell 에서 도는가. 바로 뒤가 파이프이거나, 이어진 `&&`, `||` 묶음이 `&` 로 끝난 때다
function forkedParts(parts: Piece[]): boolean[] {
  const forked: boolean[] = []
  let background = false
  for (let index = parts.length - 1; index >= 0; index--) {
    const next = parts[index + 1]?.join ?? null
    if (next === "&") background = true
    else if (next === null || next === ";" || next === "\n") background = false
    forked[index] = background || (next !== null && PIPE.has(next))
  }
  return forked
}

// 연결자로 이은 명령을 차례로 본다. errexit 은 이 글 앞에서 `set -e` 가 켜졌는가, paired 는 중괄호의 짝이 모두 맞는가, failed 는 앞의 cd 가 이미 실패했는가다
function unsafeChain(text: string, errexit: boolean, paired = true, failed = false): boolean {
  let afterCd = failed
  let unsafe = failed
  // 빈 조각 앞에 있던 `;` 나 줄바꿈. 다음 조각이 `}` 인지 보고 센다
  let ended = false
  // cd 바로 뒤 조각이면 참이다. 그 조각이 `|` 로 이어지면 cd 가 파이프에 물린 것이다
  let justCd = false
  const parts = pieces(text)
  const forked = forkedParts(parts)
  const braces = braceSteps(text, parts)
  let next = 0
  // 지금 자리와 마지막 cd 가 든 묶음의 깊이. 묶음이 닫히면 cd 는 바깥 묶음의 것이 된다
  let depth = 0
  let cdDepth = 0
  // 봐주지 않는 제어문까지 센 깊이
  let nest = 0
  let cdNest = 0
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
      const { step, nest: change } = braces[next]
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
    if (afterCd && join === "||" && GUARD.test(segment) && !unsafe && !inner && !forked[index]) {
      // `cd X || exit` 뒤에는 cd 가 성공했거나 이미 멈췄다
      afterCd = false
      outer ??= enclosing
      continue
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
    if (afterCd && unsafe && GIT_WRITE.test(segment)) return true
  }
  return false
}

function judge(text: string): string | null {
  const more = unsafeFlat(text) ? "" : hiddenReason(text)
  return more === null ? null : REASON + more
}

// 막을 명령이면 거절 문구, 아니면 null 이다
function denyReason(command: string): string | null {
  const source = stripHeredocs(command)
  // 큰따옴표 안의 명령 치환은 가려져 있다. `D="$(mktemp -d)"` 가 실패할 수 있는 대입으로 보이게 백틱을 남긴다
  // 백틱은 괄호로 바꿔 명령 치환으로 읽는다. 길이가 그대로라 원문과 자리가 맞는다
  const masked = mask(source).replace(/(?<!\\)`([^`]*)`/g, "($1)")
  let text = masked.replace(/"_+"/g, (quoted, at: number) => (/\$\(|`/.test(source.slice(at, at + quoted.length)) ? '"`' + quoted.slice(2) : quoted))
  // 안쪽 괄호부터 따로 판정한다. 바깥에서는 그 안의 cd 를 지우고 git 쓰기가 있었다는 것만 남긴다
  for (let m = SUBSHELL.exec(text); m; m = SUBSHELL.exec(text)) {
    const reason = judge(m[1])
    if (reason !== null) return reason
    text = text.slice(0, m.index) + standIn(m[1]) + text.slice(m.index + m[0].length)
  }
  return judge(text)
}

// 훅 입력을 읽어 막을 때만 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export function main(readInput?: () => string): number {
  const command = hookCommand(readInput?.())
  const reason = command === null ? null : denyReason(command)
  if (reason !== null) {
    const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason }
    process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n")
  }
  return 0
}

if (directRun(import.meta)) main()
