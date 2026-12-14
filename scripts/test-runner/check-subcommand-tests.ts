#!/usr/bin/env node
// orch 하위 명령마다 진입점을 함수로 불러 그 하위 명령을 찾아 부르는 테스트가 몇 개인지 센다(test-speed 스펙 REQ6, DECISION20).
// 테스트는 프로세스를 띄우지 않는다(DECISION20, 2026-12-14). 옮기는 동안에는 명령 전체를 자식 프로세스로 띄우는 옛 확인도 함께 센다.
// 테스트를 옮기거나 가볍게 하는 PR 이 하위 명령의 마지막 확인을 지우지 않았는지 보는 데 쓴다.
//
// 사용: node scripts/test-runner/check-subcommand-tests.ts [--repo DIR] [--json]
// 저장소 기본값은 이 파일의 상위 폴더다. 테스트 파일은 실행기와 같은 기준(어디에 있든 `*.spec.ts`)으로 고른다.
// 명령 표는 skills/orch/scripts/lib/commands.ts 의 COMMANDS 다(은퇴한 행은 뺀다).
//
// 함수 확인을 세는 법(정적 분석이라 근사치다):
//   - 테스트가 진입점 모듈(`skills/orch/bin/orch.ts`)을 import(정적 import, `await import()` 를 const 에 받는 꼴)하고
//     그 모듈에서 받은 함수(이름 import, 기본 import, `* as m` 의 `m.f`)를 부른 자리를 찾는다
//   - 그 호출의 괄호 안 리터럴을 인자로 보고 `<묶음> <동작>` 이나 옛 이름으로 명령 표에서 푼다.
//     도우미 안에서 부르면 아래 옛 확인과 같은 규칙으로 도우미를 부르는 곳의 인자를 따라간다
//   - 같은 파일 안의 호출만 센다. 다른 파일의 도우미가 부르는 진입점은 세지 않는다
//
// 옛 확인(자식 프로세스)을 세는 법:
//   - 파일에 자식 프로세스 호출(node:child_process 와 lib/proc.ts 의 도우미)이 없으면 세지 않는다
//   - 스크립트 경로: 문자열(또는 쉼표로 이어진 문자열 묶음을 `/` 로 이은 것)이 `scripts/<묶음>/<이름>.ts` 로 끝나는 것.
//     스크립트는 명령 표의 스크립트와 스스로 실행되는 진입 파일(ENTRY_FILE)이다.
//     스크립트 옆에 둔 테스트(skills/orch/scripts/ 아래 *.spec.ts)는 `./`, `../` 로 시작하는 경로를 자기 폴더에서 먼저 푼다
//     import 문과 import() 의 경로는 자식 프로세스가 아니라 세지 않는다
//   - 경로(또는 경로를 담은 `const X = …` 의 X)가 쓰인 자리에서 같은 괄호 안 뒤 리터럴을 그 호출의 인자로 본다.
//     join, fileURLToPath 같은 경로 호출 안이면 빠져나와 바깥 괄호를 본다. 그 자리가 도우미(function, const 화살표,
//     객체 안 `이름: (…) =>`) 안이고 `...args` 나 인자 이름을 넘기면, 그 도우미를 부르는 곳의 인자를 그 자리에 넣는다.
//     부르는 곳이 변수나 배열을 만드는 함수(`const a = ['del']`, `const f = (x) => ['del', x]`)를 넘기면 그 배열의 리터럴을 쓴다
//   - 스크립트의 행: 앞 인자(prepend)가 없으면 그것만으로 센다. 앞 인자가 `--` 로 시작하면 인자에 있을 때, 아니면
//     인자 가운데 처음 나온 옵션 아닌 낱말과 같을 때 센다. 앞 인자 없는 행이 여럿이면 위치 인자 옵션이 인자에 있어야 한다
//   - 진입점(`bin/orch.ts`, `bin/orch`)의 인자는 `<묶음> <동작>` 이나 옛 이름으로 명령 표에서 푼다
//   - 공백이 든 문자열(셸 명령)은 낱말로 나눠 경로 낱말 뒤 낱말들을 인자로 본다
//
// 출력: 함수 확인도 옛 확인도 없는 하위 명령마다 `ZERO orch <묶음> <동작>`, 옛 확인만 있어 옮길 하위 명령마다
//       `PROCESS-ONLY orch <묶음> <동작>`, 명령 표에 없는 orch 스크립트를 띄우면 `UNMAPPED <스크립트> <- <테스트 경로>` 를 내고,
//       마지막 줄은 `결과: ` 로 시작하는 요약이다.
//       --json 이면 { commands: [{ command, calls, processes }], zero, processOnly, unmapped: [{ script, tests }] } 하나를 낸다.
//       calls 는 함수 확인, processes 는 옛 확인을 하는 테스트 경로다.
// 종료 코드: 0 확인이 0 개인 하위 명령이 없다, 1 있다, 2 사용법 오류나 테스트 목록, 하위 명령 목록을 읽지 못했거나 비었다.
//           PROCESS-ONLY 는 종료 코드를 바꾸지 않는다

import { globSync, readFileSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'
import { isMainModule } from '../lib/is-main.ts'
import { discover } from '../run-tests.ts'

// retired 가 있는 행은 세지 않지만, 그 스크립트를 명령 표에 없는 것으로 보이지도 않는다
export type Row = {
  group: string
  verb: string | null
  script: string
  prepend: string[]
  legacy: { name: string; flags: string[] } | null
  positional?: { flag: string } | null
  retired?: unknown
}
export type TestFile = { path: string; source: string }
// counts 는 옛 확인(자식 프로세스), calls 는 함수 확인을 하는 테스트 경로다
export type Coverage = { counts: Map<string, string[]>; calls: Map<string, string[]>; unmapped: Map<string, string[]> }

// node:child_process 의 호출과 orch 의 프로세스 도우미(lib/proc.ts)
const SPAWN = /\b(?:spawn|spawnSync|execFile|execFileSync|fork|exec|execSync|run|runProcess|runAsync|runGroup|runInherit|scriptCommand)\s*\(/
// 리터럴 바로 앞이 이 꼴이면 import 경로다
const IMPORT_PATH = /(?:\bfrom\s*|\bimport\s*\(\s*|(?:^|\n)\s*import\s+)$/
// 스스로 실행되는 파일. shebang, isMainModule, import.meta.main, 맨 앞에서 부르는 main()
const ENTRY_FILE = /^#!|\bisMainModule\(|import\.meta\.main\b|^(?:process\.exitCode\s*=\s*)?(?:await\s+)?main\(/m
const ORCH_ENTRY = /(?:^|\/)bin\/orch(?:\.ts)?$/
// 함수로 import 할 수 있는 진입점 모듈. 플러그인 루트의 실행기 bin/orch 는 CommonJS 실행 파일이라 뺀다
const ENTRY_MODULE = /(?:^|\/)bin\/orch\.ts$/

export function formOf(row: Row): string {
  return row.verb ? `orch ${row.group} ${row.verb}` : `orch ${row.group}`
}

type Literal = { value: string; start: number; end: number }

// 주석을 건너뛰며 문자열 리터럴을 차례로 낸다. `${}` 가 든 템플릿은 값이 정해지지 않아 내지 않고,
// 그 식 안의 리터럴은 코드로 읽는다. 정규식 리터럴은 가리지 않는다(테스트 파일에서 따옴표가 든 정규식은 드물다)
export function scanLiterals(source: string): Literal[] {
  const out: Literal[] = []
  // 템플릿 식 안의 중괄호 깊이. 0 이 되면 템플릿 본문으로 돌아간다
  const templates: number[] = []
  let i = 0
  const template = (from: number): number => {
    // from 은 템플릿 본문의 첫 글자. 끝 백틱 다음이나 `${` 다음 위치를 낸다
    let j = from
    while (j < source.length) {
      const c = source[j]
      if (c === '\\') j += 2
      else if (c === '`') return j + 1
      else if (c === '$' && source[j + 1] === '{') {
        templates.push(0)
        return j + 2
      } else j++
    }
    return j
  }
  while (i < source.length) {
    const c = source[i]
    if (c === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i)
      i = nl < 0 ? source.length : nl
    } else if (c === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2)
      i = close < 0 ? source.length : close + 2
    } else if (c === "'" || c === '"') {
      let j = i + 1
      while (j < source.length && source[j] !== c && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1
      out.push({ value: source.slice(i + 1, j), start: i, end: j + 1 })
      i = j + 1
    } else if (c === '`') {
      const before = templates.length
      const next = template(i + 1)
      if (templates.length === before) out.push({ value: source.slice(i + 1, next - 1), start: i, end: next })
      i = next
    } else if (templates.length > 0 && c === '{') {
      templates[templates.length - 1]++
      i++
    } else if (templates.length > 0 && c === '}') {
      if (templates[templates.length - 1] === 0) {
        templates.pop()
        i = template(i + 1)
      } else {
        templates[templates.length - 1]--
        i++
      }
    } else i++
  }
  return out
}

// 낱말 하나나 묶음의 이은 꼴이 orch 스크립트를 가리키면 그 스크립트(scripts 폴더 기준 상대 경로)를 낸다.
// base 는 스크립트 옆에 둔 테스트의 폴더(scripts 폴더 기준)다. 주면 `./`, `../` 로 시작하는 경로를 그 폴더에서 먼저 푼다
function scriptOf(text: string, scripts: Set<string>, base: string | null = null): string | null {
  if (base !== null && /^\.\.?\//.test(text)) {
    const near = posix.normalize(posix.join(base, text))
    if (scripts.has(near)) return near
  }
  const clean = text.replace(/^(?:\.\.?\/)+/, '')
  if (scripts.has(clean)) return clean
  const at = clean.lastIndexOf('scripts/')
  if (at >= 0) {
    const rest = clean.slice(at + 'scripts/'.length)
    if (scripts.has(rest)) return rest
  }
  return null
}

// 한 묶음 안의 orch 명령 호출을 행으로 푼다. 낱말 i 부터 묶음, 동작, 옛 이름을 본다
function commandAt(words: string[], i: number, rows: Row[]): Row | null {
  const head = words[i]
  if (head === undefined) return null
  const group = rows.filter((r) => r.group === head)
  if (group.length > 0) {
    const verbs = group.filter((r) => r.verb !== null).sort((a, b) => (b.verb as string).split(' ').length - (a.verb as string).split(' ').length)
    for (const r of verbs) if ((r.verb as string).split(' ').every((w, k) => words[i + 1 + k] === w)) return r
    return group.find((r) => r.verb === null) ?? null
  }
  const bare = head.replace(/\.(?:ts|py)$/, '')
  const legacy = rows.filter((r) => r.legacy?.name === bare)
  if (legacy.length === 0) return null
  const rest = words.slice(i + 1)
  const hits = legacy.filter((r) => (r.legacy as { flags: string[] }).flags.every((f) => (f.startsWith('--') ? rest.includes(f) : rest[0] === f)))
  return hits.sort((a, b) => (b.legacy as { flags: string[] }).flags.length - (a.legacy as { flags: string[] }).flags.length)[0] ?? null
}

// 경로를 만드는 호출. 그 안의 경로는 호출을 빠져나와 바깥 인자로 본다
const PATH_CALL = /\b(?:join|resolve|fileURLToPath|pathToFileURL|URL)\s*\($/
// 도우미 정의. function 이름(...) { } 과 const 이름 = (...) => …
// 객체 안의 `이름: (...) => …` 도 도우미로 본다
const HELPER_DEF = /\bfunction\s+(\w+)\s*\(|(?:\b(?:const|let)\s+(\w+)\s*=|\b(\w+)\s*:)\s*(?:async\s+)?(?:function\b|\([^()]*\)\s*(?::[^=\n]+)?=>|\w+\s*=>)/g
const MAX_DEPTH = 3

type Target = { kind: 'script'; script: string } | { kind: 'entry' }

// 소스 한 파일의 리터럴 위치와 괄호 짝을 들고 다니며 인자를 따라간다
class Source {
  readonly lits: Literal[]
  readonly helpers: { name: string; start: number; end: number; head: string }[] = []
  readonly text: string
  constructor(text: string) {
    this.text = text
    this.lits = scanLiterals(text).filter((lit) => !IMPORT_PATH.test(text.slice(Math.max(0, lit.start - 40), lit.start)))
    for (const m of text.matchAll(HELPER_DEF)) {
      const name = (m[1] ?? m[2] ?? m[3]) as string
      const at = (m.index as number) + m[0].length
      // 본문: 처음 나오는 `{` 의 짝까지. 화살표 식 본문이면 그 줄 끝까지
      // function 은 반환 타입에 `{` 가 들 수 있어 줄 끝의 `{` 를 본문으로 본다
      const rest = text.slice(at)
      const lineBrace = /\{[ \t]*(?:\/\/[^\n]*)?\n/.exec(rest)
      const brace = m[1] !== undefined ? (lineBrace ? at + lineBrace.index : text.indexOf('{', at)) : /^\s*\{/.test(rest) ? text.indexOf('{', at) : -1
      const end = brace >= 0 ? this.close(brace + 1) : (text.indexOf('\n', at) < 0 ? text.length : text.indexOf('\n', at))
      this.helpers.push({ name, start: m.index as number, end, head: text.slice(m.index as number, brace >= 0 ? brace : at) })
    }
  }

  private inLiteral(i: number): Literal | undefined {
    return this.lits.find((lit) => lit.start <= i && i < lit.end)
  }

  // i 부터 앞으로 읽어 지금 괄호를 닫는 글자의 위치(없으면 끝)
  close(i: number): number {
    let depth = 0
    for (let j = i; j < this.text.length; j++) {
      const lit = this.inLiteral(j)
      if (lit) {
        j = lit.end - 1
        continue
      }
      const c = this.text[j]
      if (c === '(' || c === '[' || c === '{') depth++
      else if (c === ')' || c === ']' || c === '}') {
        if (depth === 0) return j
        depth--
      }
    }
    return this.text.length
  }

  // i 를 감싼 여는 괄호의 위치(없으면 -1)
  open(i: number): number {
    let depth = 0
    for (let j = i - 1; j >= 0; j--) {
      const lit = this.lits.find((l) => l.start <= j && j < l.end)
      if (lit) {
        j = lit.start
        continue
      }
      const c = this.text[j]
      if (c === ')' || c === ']' || c === '}') depth++
      else if (c === '(' || c === '[' || c === '{') {
        if (depth === 0) return j
        depth--
      }
    }
    return -1
  }

  // 위치 i 의 값 뒤에 같은 인자 목록으로 이어지는 리터럴들. 경로를 만드는 호출 안이면 빠져나와 본다
  tail(i: number): { values: string[]; spread: boolean; spreadAt: number; names: string[]; open: number } {
    let at = i
    for (let k = 0; k < MAX_DEPTH; k++) {
      const o = this.open(at)
      if (o < 0 || !PATH_CALL.test(this.text.slice(Math.max(0, o - 20), o + 1))) break
      at = this.close(o + 1) + 1
    }
    const end = this.close(at)
    const inside = this.lits.filter((lit) => lit.start >= at && lit.end <= end)
    const values = inside.map((lit) => lit.value)
    // `...args` 나 인자 이름만 넘기면 도우미를 부르는 곳의 인자가 그 자리에 이어진다
    const dots = this.text.indexOf('...', at)
    const spreadAt = dots >= 0 && dots < end ? inside.filter((lit) => lit.start < dots).length : values.length
    // 인자를 변수나 배열을 만드는 함수로 넘긴 자리. 리터럴이 있으면 함수 호출(`proposal('x')`)만 본다
    const segment = this.text.slice(at, end)
    const names = [...segment.matchAll(values.length === 0 ? /\b[A-Za-z_]\w*\b/g : /\b([A-Za-z_]\w*)\s*\(/g)].map((m) => m[1] ?? m[0])
    return { values, spread: values.length === 0 || spreadAt < values.length || dots >= 0 && dots < end, spreadAt, names, open: this.open(at) }
  }

  // 위치 i 를 품은 가장 안쪽 도우미
  helperAt(i: number) {
    return this.helpers.filter((h) => h.start < i && i < h.end).sort((a, b) => b.start - a.start)[0]
  }

  // 위치 i 에 놓인 대상이 받는 인자 목록들. 도우미 안에서 `...args` 로 넘기면 그 도우미를 부르는 곳의 인자를 그 자리에 넣는다
  argLists(i: number, depth = 0): string[][] {
    const { values, spread, spreadAt, names } = this.tail(i)
    // 인자를 변수로 넘기면(`cli(receiverArgs)`) 그 변수에 담은 배열 리터럴을 인자로 본다
    const helper = this.helperAt(i)
    // 도우미의 매개변수는 부르는 곳에서 정해지므로 변수 정의를 찾지 않는다
    const own = (name: string) => helper !== undefined && new RegExp(`\\b${name}\\b`).test(helper.head)
    const bound = names.filter((name) => !own(name)).flatMap((name) => this.bound(name))
    if (bound.length > 0) return bound
    if (!spread || !helper || depth >= MAX_DEPTH) return [values]
    const before = values.slice(0, spreadAt)
    const after = values.slice(spreadAt)
    const lists: string[][] = []
    for (const call of this.text.matchAll(new RegExp(`\\b${helper.name}\\s*\\(`, 'g'))) {
      const at = (call.index as number) + call[0].length
      if (helper.start <= (call.index as number) && (call.index as number) < helper.end) continue
      for (const rest of this.argLists(at, depth + 1)) lists.push([...before, ...rest, ...after])
    }
    return lists.length > 0 ? lists : [values]
  }

  // `const 이름 = [ … ]` 이나 `const 이름 = (…) => [ … ]` 의 배열 리터럴 값
  bound(name: string): string[][] {
    // 같은 이름이 다른 범위에 여럿 있으면 모두 본다
    const out: string[][] = []
    for (const def of this.text.matchAll(new RegExp(`\\b(?:const|let)\\s+${name}\\s*=\\s*(?:\\([^()]*\\)\\s*=>\\s*)?\\[`, 'g'))) {
      const at = (def.index as number) + def[0].length
      const end = this.close(at)
      const values = this.lits.filter((lit) => lit.start >= at && lit.end <= end).map((lit) => lit.value)
      if (values.length > 0) out.push(values)
    }
    return out
  }

  // 대상이 쓰인 자리. 경로 리터럴이 `const X = …` 줄에 있으면 X 가 쓰인 자리이고, 아니면 리터럴 끝이다
  usages(lit: { start: number; end: number }): number[] {
    const lineStart = this.text.lastIndexOf('\n', lit.start) + 1
    // 오른쪽이 경로 리터럴이나 경로를 만드는 호출로 시작할 때만 경로를 담은 변수다. `const r = cli('x.ts')` 의 r 은 호출 결과다
    const bound = /\b(?:const|let|var)\s+(\w+)\s*=(?:\s|(?:new\s+)?(?:fileURLToPath|join|resolve|pathToFileURL|URL)\s*\(|[\w.]+\s*,)*$/.exec(this.text.slice(lineStart, lit.start))
    if (!bound) return [lit.end]
    const name = bound[1]
    const out: number[] = []
    for (const m of this.text.matchAll(new RegExp(`\\b${name}\\b`, 'g'))) {
      const at = m.index as number
      if (at >= lineStart && at < lit.end) continue
      const before = this.text.slice(Math.max(0, at - 1), at)
      if (before === '.' || this.inLiteral(at)) continue
      out.push(at + name.length)
    }
    return out
  }
}

// 대상 하나가 받은 인자 목록으로 행을 고른다
function matchRows(target: Target, args: string[], rows: Row[]): Row[] {
  if (target.kind === 'entry') {
    const row = commandAt(args, 0, rows)
    return row ? [row] : []
  }
  const same = rows.filter((r) => r.script === target.script)
  const word = args.find((v) => !v.startsWith('-'))
  const bare = same.filter((r) => r.prepend.length === 0)
  return same.filter((r) => {
    if (r.prepend.length > 0) {
      const head = r.prepend[0]
      return head.startsWith('-') ? args.includes(head) : word === head
    }
    // 앞 인자 없는 행이 여럿이면(같은 스크립트를 위치 인자 옵션으로만 나눈다) 그 옵션이 있어야 한다
    if (bare.length > 1 && r.positional) return args.includes(r.positional.flag)
    return true
  })
}

// 테스트 파일 하나가 자식 프로세스로 확인하는 행과 명령 표에 없는 스크립트를 낸다
// base 는 테스트가 orch scripts 폴더 안(스크립트 옆)에 있을 때 그 폴더다(scriptsBase)
export function scanTest(source: string, rows: Row[], scripts: Set<string>, base: string | null = null): { rows: Set<Row>; unmapped: Set<string> } {
  const found = new Set<Row>()
  const unmapped = new Set<string>()
  if (!SPAWN.test(source)) return { rows: found, unmapped }
  const src = new Source(source)
  const tabled = new Set(rows.map((r) => r.script))
  const active = rows.filter((r) => !r.retired)
  const hit = (target: Target, lists: string[][]) => {
    if (target.kind === 'script' && !tabled.has(target.script)) {
      unmapped.add(target.script)
      return
    }
    for (const args of lists) for (const r of matchRows(target, args, active)) found.add(r)
  }
  // 경로 리터럴 하나, 또는 join 처럼 쉼표로 이은 리터럴 묶음
  const lits = src.lits
  for (let a = 0; a < lits.length; a++) {
    const words = lits[a].value.split(/\s+/).filter(Boolean)
    if (words.length > 1) {
      // 셸 명령 문자열: 경로 낱말 뒤 낱말들이 인자다
      for (let k = 0; k < words.length; k++) {
        const w = words[k].replace(/^["']|["']$/g, '')
        const s = scriptOf(w, scripts, base)
        if (ORCH_ENTRY.test(w)) hit({ kind: 'entry' }, [words.slice(k + 1)])
        else if (s) hit({ kind: 'script', script: s }, [words.slice(k + 1)])
      }
      continue
    }
    let joined = lits[a].value
    let b = a
    let target: Target | null = null
    let last = a
    for (;;) {
      if (ORCH_ENTRY.test(joined)) target = { kind: 'entry' }
      else {
        const s = scriptOf(joined, scripts, base)
        if (s) target = { kind: 'script', script: s }
      }
      if (target) last = b
      const next = lits[b + 1]
      if (target || !next || !/^\s*,\s*$/.test(source.slice(lits[b].end, next.start))) break
      b++
      joined = `${joined}/${next.value}`
    }
    if (!target) continue
    for (const at of src.usages({ start: lits[a].start, end: lits[last].end })) hit(target, src.argLists(at))
    a = last
  }
  return { rows: found, unmapped }
}

// 진입점 모듈에서 받은 이름. 함수(fns)는 `f(` 로, 모듈 객체(spaces)는 `m.f(` 로 부른다
function entryBindings(text: string): { fns: string[]; spaces: string[] } {
  const fns: string[] = []
  const spaces: string[] = []
  const names = (list: string) => {
    for (const part of list.split(',')) {
      const m = /^\s*(?:type\s+)?(\w+)(?:\s*(?:as|:)\s*(\w+))?\s*$/.exec(part)
      if (m && !/^\s*type\s/.test(part)) fns.push(m[2] ?? m[1])
    }
  }
  const from = `(['"])([^'"\\n]+)\\2`
  // import 기본, { 이름 }, * as 모듈 from '경로'
  for (const m of text.matchAll(new RegExp(`(?:^|\\n)\\s*import\\s+(?!type\\s)([^'";]*?)\\s+from\\s*${from}`, 'g'))) {
    if (!ENTRY_MODULE.test(m[3])) continue
    const clause = m[1]
    const space = /\*\s*as\s+(\w+)/.exec(clause)
    if (space) spaces.push(space[1])
    const braces = /\{([^}]*)\}/.exec(clause)
    if (braces) names(braces[1])
    const def = /^\s*(\w+)\s*(?:,|$)/.exec(clause)
    if (def) fns.push(def[1])
  }
  // const { 이름 } = await import('경로'), const 모듈 = await import('경로')
  for (const m of text.matchAll(new RegExp(`\\b(?:const|let)\\s+(\\{[^}]*\\}|\\w+)\\s*=\\s*(?:await\\s+)?import\\s*\\(\\s*${from}`, 'g'))) {
    if (!ENTRY_MODULE.test(m[3])) continue
    if (m[1].startsWith('{')) names(m[1].slice(1, -1))
    else spaces.push(m[1])
  }
  return { fns, spaces }
}

// 테스트 파일 하나가 진입점 모듈의 함수를 불러 확인하는 행을 낸다
export function scanCalls(source: string, rows: Row[]): Set<Row> {
  const found = new Set<Row>()
  const { fns, spaces } = entryBindings(source)
  if (fns.length === 0 && spaces.length === 0) return found
  const src = new Source(source)
  const active = rows.filter((r) => !r.retired)
  const callee = [...fns.map((f) => `(?<![.\\w])${f}`), ...spaces.map((m) => `(?<![.\\w])${m}\\s*\\.\\s*\\w+`)].join('|')
  for (const call of source.matchAll(new RegExp(`(?:${callee})\\s*\\(`, 'g'))) {
    const at = (call.index as number) + call[0].length
    // import 문 안의 이름은 호출이 아니다
    if (/\bimport\b[^\n]*$/.test(source.slice(source.lastIndexOf('\n', call.index as number) + 1, call.index as number))) continue
    for (const args of src.argLists(at)) for (const r of matchRows({ kind: 'entry' }, args, active)) found.add(r)
  }
  return found
}

const ORCH_SCRIPTS = 'skills/orch/scripts/'

// 저장소 상대 경로의 테스트가 orch scripts 폴더 안에 있으면 그 폴더(scripts 폴더 기준), 아니면 null
export function scriptsBase(path: string): string | null {
  return path.startsWith(ORCH_SCRIPTS) ? posix.dirname(path.slice(ORCH_SCRIPTS.length)) : null
}

export function countCoverage(files: TestFile[], rows: Row[], scripts: Set<string>): Coverage {
  const counts = new Map<string, string[]>()
  const calls = new Map<string, string[]>()
  for (const r of rows) {
    if (r.retired) continue
    counts.set(formOf(r), counts.get(formOf(r)) ?? [])
    calls.set(formOf(r), calls.get(formOf(r)) ?? [])
  }
  const unmapped = new Map<string, string[]>()
  for (const file of files) {
    for (const r of scanCalls(file.source, rows)) {
      const list = calls.get(formOf(r)) as string[]
      if (!list.includes(file.path)) list.push(file.path)
    }
    const hit = scanTest(file.source, rows, scripts, scriptsBase(file.path))
    for (const r of hit.rows) {
      if (r.retired) continue
      const list = counts.get(formOf(r)) as string[]
      if (!list.includes(file.path)) list.push(file.path)
    }
    for (const s of hit.unmapped) unmapped.set(s, [...(unmapped.get(s) ?? []), file.path])
  }
  return { counts, calls, unmapped }
}

export function render(coverage: Coverage): { lines: string[]; zero: string[]; processOnly: string[] } {
  const forms = [...coverage.counts.keys()]
  const called = (form: string) => (coverage.calls.get(form) ?? []).length > 0
  const zero = forms.filter((form) => !called(form) && (coverage.counts.get(form) as string[]).length === 0)
  const processOnly = forms.filter((form) => !called(form) && (coverage.counts.get(form) as string[]).length > 0)
  const lines = [
    ...zero.map((form) => `ZERO ${form}`),
    ...processOnly.map((form) => `PROCESS-ONLY ${form}`),
    ...[...coverage.unmapped].map(([script, tests]) => `UNMAPPED ${script} <- ${tests.join(', ')}`),
    `결과: 하위 명령 ${forms.length}개 가운데 확인이 0개인 것 ${zero.length}개, 자식 프로세스 확인만 있는 것 ${processOnly.length}개, 명령 표에 없는 스크립트 ${coverage.unmapped.size}개`,
  ]
  return { lines, zero, processOnly }
}

async function main(argv: string[]): Promise<number> {
  let repo = join(import.meta.dirname, '..', '..')
  let json = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') json = true
    else if (argv[i] === '--repo' && argv[i + 1] !== undefined) repo = resolve(argv[++i])
    else {
      process.stderr.write('사용: node scripts/test-runner/check-subcommand-tests.ts [--repo DIR] [--json]\n')
      return 2
    }
  }
  const targets = discover(repo)
  if (!targets) {
    process.stderr.write(`테스트 목록을 읽지 못했다(git ls-files 실패): ${repo}\n`)
    return 2
  }
  // 목록이 비면 모든 하위 명령이 ZERO 로 나와 확인을 다 지운 것처럼 보인다. git 이 무시하는 폴더 안의 복사본이 그 예다
  if (targets.node.length === 0) {
    process.stderr.write(`테스트 목록이 비었다(git 이 추적하는 *.spec.ts 가 없다). git 저장소의 전체 복사본인지 본다: ${repo}\n`)
    return 2
  }
  const { COMMANDS } = await import(join(repo, 'skills/orch/scripts/lib/commands.ts'))
  const rows = COMMANDS as Row[]
  if (!Array.isArray(rows) || rows.length === 0) {
    process.stderr.write(`하위 명령 목록이 비었다(skills/orch/scripts/lib/commands.ts 의 COMMANDS): ${repo}\n`)
    return 2
  }
  const scriptsDir = join(repo, 'skills/orch/scripts')
  // 띄울 수 있는 스크립트만 본다. 명령 표의 스크립트와 스스로 실행되는 진입 파일이다. 모듈 경로는 자식 프로세스의 -e 코드가 import 하는 것이라 뺀다
  const entries = globSync('**/*.ts', { cwd: scriptsDir }).filter((f) => ENTRY_FILE.test(readFileSync(join(scriptsDir, f), 'utf8')))
  const scripts = new Set([...rows.map((r) => r.script), ...entries])
  const files = targets.node.map((path) => ({ path, source: readFileSync(join(repo, path), 'utf8') }))
  const coverage = countCoverage(files, rows, scripts)
  const { lines, zero, processOnly } = render(coverage)
  if (json) {
    const commands = [...coverage.counts].map(([command, processes]) => ({ command, calls: coverage.calls.get(command) ?? [], processes }))
    const unmapped = [...coverage.unmapped].map(([script, tests]) => ({ script, tests }))
    process.stdout.write(`${JSON.stringify({ commands, zero, processOnly, unmapped }, null, 2)}\n`)
  } else process.stdout.write(`${lines.join('\n')}\n`)
  return zero.length > 0 ? 1 : 0
}

if (isMainModule(import.meta.url, import.meta.main)) process.exitCode = await main(process.argv.slice(2))
