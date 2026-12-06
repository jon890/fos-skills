#!/usr/bin/env node
// orch 하위 명령마다 명령 전체를 자식 프로세스로 띄워 확인하는 테스트가 몇 개인지 센다(test-speed 스펙 REQ6, DECISION20).
// 테스트를 가볍게 하는 PR 이 하위 명령의 마지막 자식 프로세스 확인을 지우지 않았는지 보는 데 쓴다.
//
// 사용: node scripts/check-subcommand-tests.ts [--repo DIR] [--json]
// 저장소 기본값은 이 파일의 상위 폴더다. 테스트 파일은 실행기와 같은 기준(`tests/` 아래 `*.spec.ts`)으로 고른다.
// 명령 표는 skills/orch/scripts/lib/commands.ts 의 COMMANDS 다(은퇴한 행은 뺀다).
//
// 세는 법(정적 분석이라 근사치다):
//   - 파일에 자식 프로세스 호출(node:child_process 와 lib/proc.ts 의 도우미)이 없으면 세지 않는다
//   - 스크립트 경로: 문자열(또는 쉼표로 이어진 문자열 묶음을 `/` 로 이은 것)이 `scripts/<묶음>/<이름>.ts` 로 끝나는 것.
//     스크립트는 명령 표의 스크립트와 스스로 실행되는 진입 파일(ENTRY_FILE)이다.
//     import 문과 import() 의 경로는 자식 프로세스가 아니라 세지 않는다
//   - 경로가 맞은 스크립트의 행 가운데 앞 인자(prepend)가 없는 행은 그것만으로 센다. 앞 인자가 있는 행은
//     같은 파일의 문자열 묶음 첫 낱말이나 그 경로 바로 뒤 낱말이 앞 인자의 첫 낱말과 같을 때 센다
//   - 진입점: 파일이 `bin/orch.ts` 를 가리키면 문자열 묶음의 첫 낱말(또는 orch 경로 바로 뒤 낱말)부터
//     `<묶음> <동작>` 이나 옛 이름을 명령 표로 푼다. 공백이 든 문자열은 낱말로 나눠 같은 규칙으로 본다
//
// 출력: 확인이 0 개인 하위 명령마다 `ZERO orch <묶음> <동작>`, 명령 표에 없는 orch 스크립트를 띄우면
//       `UNMAPPED <스크립트> <- <테스트 경로>` 를 내고, 마지막 줄은 `결과: ` 로 시작하는 요약이다.
//       --json 이면 { commands: [{ command, tests }], zero, unmapped: [{ script, tests }] } 하나를 낸다.
// 종료 코드: 0 확인이 0 개인 하위 명령이 없다, 1 있다, 2 사용법 오류나 테스트 목록을 읽지 못했다

import { globSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isMainModule } from './is-main.ts'
import { discover } from './run-tests.ts'

// retired 가 있는 행은 세지 않지만, 그 스크립트를 명령 표에 없는 것으로 보이지도 않는다
export type Row = { group: string; verb: string | null; script: string; prepend: string[]; legacy: { name: string; flags: string[] } | null; retired?: unknown }
export type TestFile = { path: string; source: string }
export type Coverage = { counts: Map<string, string[]>; unmapped: Map<string, string[]> }

// node:child_process 의 호출과 orch 의 프로세스 도우미(lib/proc.ts)
const SPAWN = /\b(?:spawn|spawnSync|execFile|execFileSync|fork|exec|execSync|run|runProcess|runAsync|runGroup|runInherit|scriptCommand)\s*\(/
// 리터럴 바로 앞이 이 꼴이면 import 경로다
const IMPORT_PATH = /(?:\bfrom\s*|\bimport\s*\(\s*|(?:^|\n)\s*import\s+)$/
// 스스로 실행되는 파일. shebang, isMainModule, import.meta.main, 맨 앞에서 부르는 main()
const ENTRY_FILE = /^#!|\bisMainModule\(|import\.meta\.main\b|^(?:process\.exitCode\s*=\s*)?(?:await\s+)?main\(/m
const ORCH_ENTRY = /(?:^|\/)bin\/orch(?:\.ts)?$/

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

// 문자열 리터럴을 쉼표로만 이어진 묶음으로 모은다. import 경로는 뺀다
export function literalRuns(source: string): string[][] {
  const runs: string[][] = []
  let run: string[] = []
  let end = -1
  for (const lit of scanLiterals(source)) {
    if (IMPORT_PATH.test(source.slice(Math.max(0, lit.start - 40), lit.start))) continue
    if (run.length > 0 && /^\s*,\s*$/.test(source.slice(end, lit.start))) run.push(lit.value)
    else {
      if (run.length > 0) runs.push(run)
      run = [lit.value]
    }
    end = lit.end
  }
  if (run.length > 0) runs.push(run)
  return runs
}

// 낱말 하나나 묶음의 이은 꼴이 orch 스크립트를 가리키면 그 스크립트(scripts 폴더 기준 상대 경로)를 낸다
function scriptOf(text: string, scripts: Set<string>): string | null {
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

// 테스트 파일 하나가 자식 프로세스로 확인하는 행과 명령 표에 없는 스크립트를 낸다
export function scanTest(source: string, rows: Row[], scripts: Set<string>): { rows: Set<Row>; unmapped: Set<string> } {
  const found = new Set<Row>()
  const unmapped = new Set<string>()
  if (!SPAWN.test(source)) return { rows: found, unmapped }
  const runs = literalRuns(source)
  const spawned = new Set<string>()
  let entry = false
  // 스크립트 경로 바로 뒤 낱말과 묶음 첫 낱말. 앞 인자가 있는 행을 고르는 데 쓴다
  const leads = new Set<string>()
  for (const run of runs) {
    leads.add(run[0])
    const words = run.flatMap((v) => v.split(/\s+/).filter(Boolean))
    for (let k = 0; k < words.length; k++) {
      const w = words[k].replace(/^["']|["']$/g, '')
      if (ORCH_ENTRY.test(w)) {
        entry = true
        const row = commandAt(words, k + 1, rows)
        if (row) found.add(row)
      }
      const s = scriptOf(w, scripts)
      if (s) {
        spawned.add(s)
        if (words[k + 1] !== undefined) leads.add(words[k + 1])
      }
    }
    for (let k = 0; k < run.length; k++) {
      const s = scriptOf(run.slice(k).join('/'), scripts)
      if (s) spawned.add(s)
    }
  }
  if (source.includes('bin/orch.ts') || source.includes("bin/orch'")) entry = true
  if (entry) {
    // `[ENTRY, 'board', ...args]` 처럼 묶음만 적고 동작은 도우미를 부르는 곳(`run(['set', ...])`)에서 주는 묶음
    const open = new Set<string>()
    for (const run of runs) {
      const row = commandAt(run, 0, rows)
      if (row) found.add(row)
      else if (rows.some((r) => r.group === run[run.length - 1])) open.add(run[run.length - 1])
    }
    for (const run of runs) {
      for (const r of rows) {
        if (!open.has(r.group) || r.verb === null) continue
        if (r.verb.split(' ').every((w, k) => run[k] === w)) found.add(r)
      }
    }
  }
  const tabled = new Set(rows.map((r) => r.script))
  for (const s of spawned) {
    if (!tabled.has(s)) {
      unmapped.add(s)
      continue
    }
    for (const r of rows) {
      if (r.script !== s || r.retired) continue
      if (r.prepend.length === 0 || leads.has(r.prepend[0])) found.add(r)
    }
  }
  return { rows: found, unmapped }
}

export function countCoverage(files: TestFile[], rows: Row[], scripts: Set<string>): Coverage {
  const counts = new Map<string, string[]>()
  for (const r of rows) if (!r.retired) counts.set(formOf(r), counts.get(formOf(r)) ?? [])
  const unmapped = new Map<string, string[]>()
  for (const file of files) {
    const hit = scanTest(file.source, rows, scripts)
    for (const r of hit.rows) {
      if (r.retired) continue
      const list = counts.get(formOf(r)) as string[]
      if (!list.includes(file.path)) list.push(file.path)
    }
    for (const s of hit.unmapped) unmapped.set(s, [...(unmapped.get(s) ?? []), file.path])
  }
  return { counts, unmapped }
}

export function render(coverage: Coverage): { lines: string[]; zero: string[] } {
  const zero = [...coverage.counts].filter(([, tests]) => tests.length === 0).map(([form]) => form)
  const lines = [
    ...zero.map((form) => `ZERO ${form}`),
    ...[...coverage.unmapped].map(([script, tests]) => `UNMAPPED ${script} <- ${tests.join(', ')}`),
    `결과: 하위 명령 ${coverage.counts.size}개 가운데 자식 프로세스 확인이 0개인 것 ${zero.length}개, 명령 표에 없는 스크립트 ${coverage.unmapped.size}개`,
  ]
  return { lines, zero }
}

async function main(argv: string[]): Promise<number> {
  let repo = join(import.meta.dirname, '..')
  let json = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') json = true
    else if (argv[i] === '--repo' && argv[i + 1] !== undefined) repo = resolve(argv[++i])
    else {
      process.stderr.write('사용: node scripts/check-subcommand-tests.ts [--repo DIR] [--json]\n')
      return 2
    }
  }
  const targets = discover(repo)
  if (!targets) {
    process.stderr.write(`테스트 목록을 읽지 못했다(git ls-files 실패): ${repo}\n`)
    return 2
  }
  const { COMMANDS } = await import(join(repo, 'skills/orch/scripts/lib/commands.ts'))
  const rows = COMMANDS as Row[]
  const scriptsDir = join(repo, 'skills/orch/scripts')
  // 띄울 수 있는 스크립트만 본다. 명령 표의 스크립트와 스스로 실행되는 진입 파일이다. 모듈 경로는 자식 프로세스의 -e 코드가 import 하는 것이라 뺀다
  const entries = globSync('**/*.ts', { cwd: scriptsDir }).filter((f) => ENTRY_FILE.test(readFileSync(join(scriptsDir, f), 'utf8')))
  const scripts = new Set([...rows.map((r) => r.script), ...entries])
  const files = targets.node.map((path) => ({ path, source: readFileSync(join(repo, path), 'utf8') }))
  const coverage = countCoverage(files, rows, scripts)
  const { lines, zero } = render(coverage)
  if (json) {
    const commands = [...coverage.counts].map(([command, tests]) => ({ command, tests }))
    const unmapped = [...coverage.unmapped].map(([script, tests]) => ({ script, tests }))
    process.stdout.write(`${JSON.stringify({ commands, zero, unmapped }, null, 2)}\n`)
  } else process.stdout.write(`${lines.join('\n')}\n`)
  return zero.length > 0 ? 1 : 0
}

if (isMainModule(import.meta.url, import.meta.main)) process.exitCode = await main(process.argv.slice(2))
