// 공통 지시서의 표지 항목을 설치된 틀에 맞춘다. 기본은 항목별 diff, --apply 만 파일을 쓴다.
// 사용법: orch spec sync-common [--repo DIR] [--specs-dir DIR] [--apply]
// 틀과 첫 줄이 같은 표지 없는 항목은 갱신하고(검증 줄은 표지만 붙인다), 나머지 항목과 keep 표지는 보존한다. 자리표시자 값이 있는 낡은 항목은 추측하지 않고 수동 확인으로 남긴다.
// 출력: SYNC-ADD/UPDATE 뒤 항목 diff, SYNC-KEEP(본문이 틀과 다르면 그 사실을 같은 줄에 덧붙인다), SYNC-MANUAL, 정보 줄 SYNC-UNTAGGED-MISSING 과 SYNC-COPY-ONLY, SYNC-PREVIEW/APPLIED/UNCHANGED.
//   마지막 줄 SYNC-FRONTMATTER 는 새 형식 지시서 안내(FRONTMATTER_RULES)의 전환 상태다. ready 면 그 저장소의 사본은 전환을 마쳤고, pending 뒤에 남은 표지를 적는다.
// 종료 코드: 0 성공(미리보기 포함), 1 수동 확인 필요(안전한 항목은 적용), 2 인자 또는 파일 오류.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { expandArgs } from '../lib/args.ts'
import { bundleRoot } from '../lib/bundle.ts'
import { atomicWrite } from '../lib/fs.ts'
import { CONDITIONAL_RULES, outsideFences, retiredRuleHint, ruleBodies, ruleIssues, ruleMarks, sameBody, type RuleBody } from '../lib/spec/common-rules.ts'
import { pathOf, requireMigrated } from '../lib/paths.ts'
import { withFileLock } from '../../../../modules/file-lock.ts'

// 표지를 붙이기 전 틀의 항목(5de00c3f 이전). 지시서 YAML 전환(docs/features/spec-frontmatter/spec.md 의 REQ6)에서 새 형식 안내로 바뀐 항목이다.
// 사본에 이 첫 줄의 표지 없는 항목이 있고 하위 줄까지 옛 틀과 같으면(자리표시자는 채운 값) 새 틀 항목으로 바꾼다.
// 저장소가 하위 줄을 바꾸거나 지우거나 더했으면 바꾸지 않고 수동 확인으로 남긴다. 어느 줄이 저장소의 뜻인지 알 수 없기 때문이다
export const LEGACY_ITEMS: Readonly<Record<string, readonly string[]>> = {
  'pr-permission': [
    '- **PR 생성은 지시서의 `허락:` 줄이 허락한 경우에만 한다.**',
    '  - 허락이 없으면 push 까지만 하고 `orch worker report --body` 로 알린다.',
    '  - base 는 {{BASE}} 이고, 다른 PR 브랜치를 base 로 두지 않는다.',
    '  - 제목과 본문은 {{PR_FORMAT}} 을 따른다.',
    '  - 지시서가 정한 PR 만 연다.',
  ],
  'pr-body-path': [
    '3. PR 본문은 `orch paths tmp` 로 만든 폴더에 `pr-body-<워크트리 이름>.md` 로 쓰고, 허락 줄이 PR 을 허락했으면 그 파일로 PR 을 연다.',
    '   - 본문 파일은 PR 이 열릴 때까지 지우지 않는다.',
    '   - PR 을 못 열거나 열지 않을 때만 본문을 `handoff/pending/<워크트리 이름>/` 에 두고 그 절대경로를 보고한다. 코디네이터는 worker 의 세션 임시 폴더를 열 수 없다.',
    '   - PR 등록이 허락된 일이면 본문 미리보기는 만들지 않아도 된다.',
  ],
}

// 사본 항목이 옛 틀 항목과 줄마다 같은가. 목록 번호와 기호는 저장소 문맥이라 첫 줄에서만 무시한다. 자리표시자는 한 줄 안에서만 채운 값에 맞춘다
function sameLegacyItem(old: readonly string[], mine: string[]): boolean {
  const rows = mine.filter((line) => line.trim())
  const strip = (line: string) => line.replace(/^(?:[-*]|\d+\.)\s+/, '')
  return rows.length === old.length && rows.every((line, index) => (index === 0 ? sameBody(strip(old[0]), strip(line).trimEnd()) : sameBody(old[index], line.trimEnd())))
}

// 새 형식 지시서를 안내하는 표지. 사본에 모두 틀과 같은 본문(또는 keep)으로 있으면 그 저장소의 공통 지시서는 전환을 마친 것이다
export const FRONTMATTER_RULES: readonly string[] = ['pr-permission', 'pr-body-path']

export function frontmatterPending(copy: string, template: string): string[] {
  const wanted = ruleBodies(template)
  const existing = ruleBodies(copy)
  return FRONTMATTER_RULES.filter((name) => {
    const mine = existing.get(name)
    const want = wanted.get(name)
    return want !== undefined && !(mine && (mine.keep || sameBody(want.body, mine.body)))
  })
}

// 옛 틀과 같은 사본 항목을 새 틀 항목으로 바꾼다. 하위 줄은 틀 순서대로 두되 사본에 같은 줄(자리표시자는 채운 값)이 있으면 사본 줄을 쓴다.
// 자리표시자가 든 틀 줄이 사본에 없으면 null 이다(값을 추측하지 않는다)
function aliasReplacement(want: RuleBody, mineLines: string[], legacyRows: readonly string[] = []): string[] | null {
  const [wantHead, ...wantRest] = want.raw.replace(/\n+$/, '').split('\n')
  const prefix = mineLines[0].match(/^(?:[-*]|\d+\.)\s+/)?.[0]
  const head = prefix ? wantHead.replace(/^(?:[-*]|\d+\.)\s+/, prefix) : wantHead
  const rest = mineLines.slice(1).filter((line) => line.trim())
  const used = new Set<number>()
  const subs: string[] = []
  for (const line of wantRest.filter((row) => row.trim())) {
    const found = rest.findIndex((mine, index) => !used.has(index) && sameBody(line.trim(), mine.trim()))
    if (found >= 0) {
      used.add(found)
      subs.push(rest[found])
    } else if (/\{\{[^}]*\}\}/.test(line)) return null
    else subs.push(line)
  }
  // 쓰지 않은 사본 줄이 자리표시자 없는 옛 틀 줄이면 새 틀이 그 문장을 바꾼 것이다(옛 handoff/ 자리를 from-workers/ 로 바꾼 줄).
  // 채운 값이 없으니 새 틀 줄로 바꿔도 잃는 것이 없다. 자리표시자가 든 옛 줄을 버리면 채운 값을 잃으므로 null 이다
  const dropped = rest.map((_, index) => index).filter((index) => !used.has(index))
  return dropped.every((index) => legacyRows[index + 1] !== undefined && !/\{\{[^}]*\}\}/.test(legacyRows[index + 1])) ? [head, ...subs] : null
}

// 목록 기호와 표지를 제외한 첫 줄로 옛 항목과 중복을 찾는다. 코드 예시는 제외한다.
function ruleHead(line: string): string {
  return line
    .replace(/^(?:[-*]|\d+\.)\s+/, '')
    .replace(/<!--\s*orch-rule:[^>]*-->/g, '')
    .trimEnd()
}

function ruleHeadRows(text: string): Map<string, number[]> {
  const heads = new Map<string, number[]>()
  outsideFences(text.split(/\r\n|[\n\r\u2028\u2029]/)).forEach((line, index) => {
    if (!/^(?:[-*]|\d+\.)\s+/.test(line)) return
    const head = ruleHead(line)
    heads.set(head, [...(heads.get(head) ?? []), index + 1])
  })
  return heads
}

export function duplicateRuleHeads(text: string): { no: number; message: string }[] {
  return [...ruleHeadRows(text).entries()].filter(([, rows]) => rows.length > 1).map(([head, rows]) => ({ no: rows[0], message: `같은 머리 줄의 항목이 둘 이상 있다: ${rows.join(', ')}줄 (${head})` }))
}

// 옛 틀에서 설명을 별도 목록으로 나눈 경우까지 기존 파서로 범위를 구한다.
function legacyItem(lines: string[], head: number, name: string, templateRaw = '') {
  const marked = [...lines]
  marked[head] += ` <!-- orch-rule: ${name} -->`
  const mine = ruleBodies(marked.join('\n')).get(name)!
  const next = mine.end
  const continuation = templateRaw
    .split('\n')
    .slice(1)
    .find((line) => line.trim())
  if (continuation && /^(?:[-*]|\d+\.)\s+/.test(lines[next] ?? '') && !/<!--\s*orch-rule:/.test(lines[next]) && ruleHead(lines[next]) === continuation.trim()) {
    const tail = [...lines]
    tail[next] += ` <!-- orch-rule: ${name} -->`
    const span = ruleBodies(tail.join('\n')).get(name)!
    mine.end = span.end
    mine.unsafe ||= span.unsafe
  }
  mine.raw = lines.slice(mine.head, mine.end).join('\n')
  // 표지 없는 옛 항목의 하위 목록은 틀의 일부인지 알 수 없어 저장소 규칙으로 지킨다.
  mine.unsafe ||= lines.slice(mine.head + 1, mine.end).some((line) => /^\s+(?:[-*+]|\d+[.)])\s+/.test(line))
  return mine
}

// 표지 밖 최상위 목록 줄의 머리와 줄 번호. 표지 항목의 본문과 하위 목록, 코드 예시는 제외한다.
function untaggedHeads(text: string): { no: number; head: string }[] {
  const lines = text.split(/\r\n|[\n\r\u2028\u2029]/)
  const spans = [...ruleBodies(text).values()]
  return outsideFences(lines).flatMap((line, index) =>
    /^(?:[-*]|\d+\.)\s+/.test(line) && !/<!--\s*orch-rule:/.test(line) && !spans.some((span) => index >= span.head && index < span.end) ? [{ no: index + 1, head: ruleHead(line) }] : [],
  )
}

// 틀의 {{...}} 는 저장소가 채운 값이라 아무 글자에나 맞춘다.
function headPattern(head: string): RegExp {
  const parts = head.split(/\{\{[^}]*\}\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return new RegExp(`^${parts.join('.+?')}$`)
}

// 표지 없는 항목은 고치지 않고 첫 줄만 비교해 알린다. 종료 코드에는 반영하지 않는다.
export function untaggedDrift(copy: string, template: string): string[] {
  const rows = (text: string) => outsideFences(text.split(/\r\n|[\n\r\u2028\u2029]/)).flatMap((line, index) => (/^(?:[-*]|\d+\.)\s+/.test(line) ? [{ no: index + 1, head: ruleHead(line) }] : []))
  const copyRows = rows(copy)
  const templateRows = rows(template)
  const placeholderOnly = (head: string) => !head.replace(/\{\{[^}]*\}\}/g, '').trim()
  // `- {{RULE}}` 처럼 자리표시자만 있는 줄은 모든 줄과 맞으므로, 바로 앞 틀 항목에 맞는 사본 줄의 다음 줄만 채운 값으로 본다.
  const filled = new Set(
    templateRows.flatMap((row, i) => {
      if (!placeholderOnly(row.head) || i === 0) return []
      const before = headPattern(templateRows[i - 1].head)
      return copyRows.flatMap((mine, j) => (before.test(mine.head) && copyRows[j + 1] ? [copyRows[j + 1].no] : []))
    }),
  )
  const templatePatterns = templateRows.filter(({ head }) => !placeholderOnly(head)).map(({ head }) => headPattern(head))
  return [
    ...untaggedHeads(template)
      .filter(({ head }) => !copyRows.some((mine) => headPattern(head).test(mine.head)))
      .map(({ no, head }) => `SYNC-UNTAGGED-MISSING 틀 ${no}줄: ${head}`),
    ...untaggedHeads(copy)
      .filter(({ no, head }) => !filled.has(no) && !templatePatterns.some((pattern) => pattern.test(head)))
      .map(({ no, head }) => `SYNC-COPY-ONLY 사본 ${no}줄: ${head}`),
  ]
}

// 검증 줄(틀의 verify 표지 항목)의 명령. `검증 명령(` 바로 뒤의 백틱 묶음이다. 옛 사본은 다른 문장 뒤에 이어 쓰거나 백틱을 두 겹 쓰기도 한다.
const VERIFY_COMMAND = /검증 명령\((`+)(.+?)(?<!`)\1(?!`)/

// 검증 줄의 명령. 없으면 null 이다
export function verifyCommandOf(line: string): string | null {
  return VERIFY_COMMAND.exec(line)?.[2].trim() ?? null
}

// 검증 줄의 명령만 바꾼 줄. 명령 자리가 없으면 null 이다
export function withVerifyCommand(line: string, command: string): string | null {
  const match = VERIFY_COMMAND.exec(line)
  if (!match) return null
  const ticks = command.includes('`') ? '``' : '`'
  return line.slice(0, match.index) + `검증 명령(${ticks}${command}${ticks}` + line.slice(match.index + match[0].length)
}

// 표지 없는 최상위 목록 줄 가운데 검증 명령이 든 줄의 줄 번호(0부터). 다른 표지 항목의 범위와 코드 예시는 제외한다.
// sync-common 의 이행과 orch init --apply 가 같은 규칙으로 기존 검증 줄을 찾는다.
export function verifyCandidates(text: string): number[] {
  const lines = text.split(/\r\n|[\n\r\u2028\u2029]/)
  const spans = [...ruleBodies(text).values()]
  return outsideFences(lines).flatMap((line, index) =>
    /^(?:[-*]|\d+\.)\s+/.test(line) && verifyCommandOf(line) !== null && !/<!--\s*orch-rule:/.test(line) && !spans.some((span) => index >= span.head && index < span.end) ? [index] : [],
  )
}

export function syncCommon(copy: string, template: string, repo: string): { text: string; output: string[]; manual: boolean } {
  const templateIssues = [...ruleIssues(template), ...duplicateRuleHeads(template)]
  if (templateIssues.length) throw new Error('틀: ' + templateIssues.map((issue) => issue.message).join('; '))
  const marks = ruleMarks(copy)
  const invalid = marks.filter((mark) => mark.error)
  if (invalid.length) throw new Error('사본: ' + invalid.map((mark) => mark.error).join('; '))
  const blockedNames = new Set(marks.filter((mark) => marks.filter((other) => other.name === mark.name).length > 1).map((mark) => mark.name))
  const blockedHeads = new Set<string>()
  const output: string[] = []
  for (const issue of ruleIssues(copy)) output.push(`SYNC-MANUAL 사본: ${issue.message}`)
  const lines = copy.split(/\r\n|[\n\r\u2028\u2029]/)
  const offsets = [0, ...[...copy.matchAll(/\r\n|[\n\r\u2028\u2029]/g)].map((match) => match.index! + match[0].length)]
  const deletions: { head: number; end: number }[] = []
  const wanted = ruleBodies(template)
  for (const [head, rows] of ruleHeadRows(copy)) {
    if (rows.length < 2) continue
    const marked = rows.filter((no) => ruleMarks(lines[no - 1]).length > 0)
    if (rows.length === 2 && marked.length === 1) {
      const name = ruleMarks(lines[marked[0] - 1])[0].name
      const unmarked = rows.find((no) => no !== marked[0])! - 1
      const mine = legacyItem(lines, unmarked, '__orch_legacy_candidate', wanted.get(name)?.raw)
      if (!blockedNames.has(name) && !mine.unsafe) {
        deletions.push({ head: mine.head, end: mine.end })
        output.push(
          `SYNC-UPDATE ${name}: 중복된 표지 없는 사본 항목 제거`,
          `@@ -${mine.head + 1},${mine.end - mine.head} +${mine.head},0 @@`,
          ...lines.slice(mine.head, mine.end).map((line) => `-${line}`),
        )
        continue
      }
    }
    blockedHeads.add(head)
    output.push(`SYNC-MANUAL 사본: 중복 머리 줄 ${rows.join(', ')}줄: 어느 항목을 남길지 직접 확인한다`)
  }
  let cleaned = copy
  for (const span of deletions.sort((a, b) => b.head - a.head)) {
    cleaned = cleaned.slice(0, offsets[span.head]) + cleaned.slice(offsets[span.end] ?? copy.length)
  }
  const result = syncUniqueCommon(cleaned, template, repo, blockedHeads, blockedNames)
  return { text: result.text, output: [...output, ...result.output], manual: result.manual || blockedHeads.size > 0 || blockedNames.size > 0 }
}

function syncUniqueCommon(copy: string, template: string, repo: string, blockedHeads: Set<string>, blockedNames: Set<string>): { text: string; output: string[]; manual: boolean } {
  const wanted = ruleBodies(template)
  const existing = ruleBodies(copy)
  // 한 항목에 표지가 여럿이면 keep 항목까지 함께 교체할 수 있어 쓰기 전에 거부한다.
  for (const [source, rules] of [
    ['틀', wanted],
    ['사본', existing],
  ] as const) {
    const spans = [...rules.values()].sort((a, b) => a.head - b.head)
    if (spans.some((span, i) => i > 0 && span.head < spans[i - 1].end)) throw new Error(`${source}: 표지 항목의 범위가 겹친다`)
  }
  const lines = copy.split(/\r\n|[\n\r\u2028\u2029]/)
  const separators = [...copy.matchAll(/\r\n|[\n\r\u2028\u2029]/g)].map((match) => match[0])
  const starts: number[] = []
  let offset = 0
  for (const [index, line] of lines.entries()) {
    starts.push(offset)
    offset += line.length + (separators[index]?.length ?? 0)
  }
  const edits: { head: number; end: number; lines: string[] }[] = []
  const output: string[] = []
  let manual = false
  const addedSections = new Set<string>()
  const visible = outsideFences(lines)
  const readHeadings = (rows: string[]) =>
    rows.flatMap((line, head) => {
      const match = /^(#{1,6})\s+/.exec(line)
      return match ? [{ title: line.trim(), head, depth: match[1].length }] : []
    })
  const headings = readHeadings(visible)
  const templateHeadings = readHeadings(outsideFences(template.split(/\r\n|[\n\r\u2028\u2029]/)))
  for (const name of existing.keys()) {
    const retired = retiredRuleHint(name, wanted)
    if (!retired) continue
    output.push(`SYNC-MANUAL ${name}: ${retired}`)
    manual = true
  }
  for (const [name, want] of wanted) {
    let mine = existing.get(name)
    if (blockedNames.has(name) || blockedHeads.has(ruleHead(want.raw.split('\n')[0])) || (mine && blockedHeads.has(ruleHead(mine.raw.split('\n')[0])))) continue
    let legacy = false
    if (!mine) {
      const head = visible.findIndex((line) => /^(?:[-*]|\d+\.)\s+/.test(line) && !/<!--\s*orch-rule:/.test(line) && ruleHead(line) === ruleHead(want.raw.split('\n')[0]))
      if (head >= 0) {
        mine = legacyItem(lines, head, name, want.raw)
        legacy = true
      }
    }
    // 틀이 바꾼 옛 항목. 옛 틀과 같으면 새 틀로 바꾸고 채운 자리표시자 값은 지킨다(aliasReplacement). 저장소가 바꾼 항목은 수동 확인이다
    const legacyRows = LEGACY_ITEMS[name]
    if (!mine && legacyRows) {
      const oldHead = ruleHead(legacyRows[0])
      const head = visible.findIndex((line) => /^(?:[-*]|\d+\.)\s+/.test(line) && !/<!--\s*orch-rule:/.test(line) && ruleHead(line) === oldHead)
      if (head >= 0) {
        const old = legacyItem(lines, head, name)
        const mineLines = lines.slice(old.head, old.end)
        const trailing = mineLines.toReversed().findIndex((line) => line.trim() !== '')
        const replacement = sameLegacyItem(legacyRows, mineLines) ? aliasReplacement(want, mineLines, legacyRows) : null
        if (!replacement) {
          output.push(`SYNC-MANUAL ${name}: 옛 항목(${head + 1}줄)을 저장소가 바꿨다. 틀 항목으로 직접 바꾸고, 저장소 문장을 지키려면 <!-- orch-rule: ${name} keep --> 을 붙인다`)
          manual = true
          continue
        }
        replacement.push(...Array(Math.max(0, trailing)).fill(''))
        edits.push({ head: old.head, end: old.end, lines: replacement })
        output.push(
          `SYNC-UPDATE ${name}: 옛 틀 항목을 새 형식 안내로 바꾼다`,
          `@@ -${old.head + 1},${old.end - old.head} +${old.head + 1},${replacement.length} @@`,
          ...mineLines.map((line) => `-${line}`),
          ...replacement.map((line) => `+${line}`),
        )
        continue
      }
    }
    // 옛 사본의 검증 줄은 저장소 명령을 품어 틀과 첫 줄이 다르다. 후보가 하나면 표지만 붙이고 명령과 문장은 그대로 둔다.
    // 틀과 문장까지 다르면 저장소가 덧붙인 문장을 지키도록 keep 을 붙인다. 후보가 없거나 여럿이면 고칠 곳을 알리고 쓰지 않는다.
    if (!mine && name === 'verify') {
      const rows = verifyCandidates(copy)
      if (rows.length !== 1) {
        output.push(
          `SYNC-MANUAL verify: 백틱 명령이 든 표지 없는 검증 줄(\`검증 명령(\`...\`)\`) 후보가 ${rows.length === 0 ? '없다' : `${rows.length}개다(${rows.map((row) => row + 1).join(', ')}줄)`}. 검증 줄 하나에 <!-- orch-rule: verify --> 를 붙인다`,
        )
        manual = true
        continue
      }
      const [row] = rows
      const probe = [...lines]
      probe[row] += ' <!-- orch-rule: verify -->'
      const same = sameBody(want.body, ruleBodies(probe.join('\n')).get('verify')!.body)
      const marked = `${lines[row]} <!-- orch-rule: verify${same ? '' : ' keep'} -->`
      edits.push({ head: row, end: row + 1, lines: [marked] })
      output.push(
        `SYNC-UPDATE verify: 기존 검증 줄에 표지를 붙인다${same ? '' : '. 틀과 문장이 달라 keep 으로 저장소 문장을 지킨다'}`,
        `@@ -${row + 1},1 +${row + 1},1 @@`,
        `-${lines[row]}`,
        `+${marked}`,
      )
      continue
    }
    if (!mine && Object.hasOwn(CONDITIONAL_RULES, name) && !CONDITIONAL_RULES[name](repo)) continue
    if (mine?.keep) {
      // keep 은 저장소가 일부러 바꾼 문장을 지킨다. 틀이 그 뒤에 바뀌어도 사본이 옛 문장에 남는 것을 알아채도록 본문이 다를 때만 한 줄 덧붙인다
      output.push(sameBody(want.body, mine.body) ? `SYNC-KEEP ${name}` : `SYNC-KEEP ${name}: 본문이 틀과 다르다. 틀의 새 문장을 따르려면 keep 을 지우고 다시 동기화한다`)
      continue
    }
    if (mine && !legacy && sameBody(want.body, mine.body)) continue
    if (mine?.unsafe || want.unsafe) {
      output.push(`SYNC-MANUAL ${name}: 표지가 하위 항목에 있어 표지 없는 부모가 교체 범위에 있다`)
      manual = true
      continue
    }
    // 현재 틀만으로 바뀐 본문 안의 저장소 값을 확정할 수 없다. 원문을 남기고 직접 맞추게 한다.
    if (/\{\{[^}]*\}\}/.test(want.raw)) {
      output.push(`SYNC-MANUAL ${name}: 자리표시자 값을 확인해 직접 맞춘다`)
      manual = true
      continue
    }
    let head = mine?.head ?? lines.length
    let end = mine?.end ?? head
    let sectionPrefix: string[] = []
    if (!mine) {
      const sections = headings.filter((heading) => heading.title === want.section)
      if (sections.length > 1) {
        output.push(`SYNC-MANUAL ${name}: 같은 절 제목이 둘 이상이다: ${want.section}`)
        manual = true
        continue
      }
      // 같은 절의 기존 표지가 한 절에 모여 있으면 저장소가 붙인 그 제목을 쓴다.
      const peers = [...wanted.entries()].filter(([, rule]) => rule.section === want.section)
      const peerHeadings = new Set(
        peers.flatMap(([key]) => {
          const peer = existing.get(key)
          return peer ? [headings.findLast((heading) => heading.head < peer.head)] : []
        }),
      )
      const section = sections[0] ?? (peerHeadings.size === 1 ? [...peerHeadings][0] : undefined)
      const sectionEnd = section ? (headings.find((heading) => heading.head > section.head)?.head ?? lines.length) : lines.length
      const next = peers.find(
        ([key, rule]) => rule.head > want.head && existing.has(key) && (!want.section || (section && existing.get(key)!.head > section.head && existing.get(key)!.head < sectionEnd)),
      )
      head = end = next ? existing.get(next[0])!.head : sectionEnd
      if (want.section && !section) {
        const own = templateHeadings.findLast((heading) => heading.head < want.head)!
        const parent = templateHeadings.findLast((heading) => heading.head < own.head && heading.depth < own.depth)
        const parents = parent ? headings.filter((heading) => heading.title === parent.title) : []
        if (parent && parents.length > 1) {
          output.push(`SYNC-MANUAL ${name}: 같은 상위 절 제목이 둘 이상이다: ${parent.title}`)
          manual = true
          continue
        }
        if (parents.length === 1) {
          const [existingParent] = parents
          head = end = headings.find((heading) => heading.head > existingParent.head && heading.depth <= existingParent.depth)?.head ?? lines.length
        }
        if (!addedSections.has(want.section)) {
          if (parent && parents.length === 0 && !addedSections.has(parent.title)) {
            sectionPrefix.push('', parent.title)
            addedSections.add(parent.title)
          }
          sectionPrefix.push('', want.section, '')
          addedSections.add(want.section)
        }
      }
      const title = section?.title ?? want.section ?? '절 제목 없음'
      output.push(`SYNC-LOCATION ${name}: ${title}, ${head + 1}줄 앞${next ? `, 표지 ${next[0]} 앞` : ''}`)
    }
    // 기존 목록 번호와 기호는 저장소의 문맥이다.
    const prefix = mine?.raw.match(/^(?:[-*]|\d+\.)\s+/)?.[0]
    const raw = prefix ? want.raw.replace(/^(?:[-*]|\d+\.)\s+/, prefix) : want.raw
    const replacement = [...sectionPrefix, ...raw.replace(/\n+$/, '').split('\n')]
    if (mine) {
      const trailing = lines
        .slice(mine.head, mine.end)
        .reverse()
        .findIndex((line) => line.trim() !== '')
      replacement.push(...Array(Math.max(0, trailing)).fill(''))
    } else replacement.push('')
    edits.push({ head, end, lines: replacement })
    output.push(
      `SYNC-${mine ? 'UPDATE' : 'ADD'} ${name}${legacy ? `: 저장소가 일부러 바꾼 항목이면 <!-- orch-rule: ${name} keep --> 을 붙인다` : ''}`,
      `@@ -${head === end ? head : head + 1},${end - head} +${head + 1},${replacement.length} @@`,
    )
    if (mine) output.push(...lines.slice(head, end).map((line) => `-${line}`))
    output.push(...replacement.map((line) => `+${line}`))
  }
  if (wanted.has('browser-space') && !existing.get('browser-space')?.keep && !blockedNames.has('browser-space')) {
    // 옛 사본에서 프로세스 종료 규칙에 합쳐 둔 브라우저 금지만 걷어낸다.
    const old = '`pkill`, `killall`, `browser-driver reset` 은 다른 worker 의 호스트와 탭까지 닫아 쓰지 않는다.'
    const next = '`pkill`, `killall` 은 다른 worker 의 호스트까지 꺼서 쓰지 않는다.'
    for (const [head, line] of visible.entries()) {
      if (!/^[-*] 프로세스는 /.test(line) || !line.includes(old) || /<!--\s*orch-rule:/.test(line) || edits.some((edit) => edit.head <= head && head < edit.end)) continue
      const replacement = line.replace(old, next)
      edits.push({ head, end: head + 1, lines: [replacement] })
      output.push('SYNC-UPDATE browser-space: 옛 브라우저 종료 금지 정리', `@@ -${head + 1},1 +${head + 1},1 @@`, `-${line}`, `+${replacement}`)
    }
  }
  // 원문의 문자 오프셋으로 잘라 붙여 교체 범위 밖의 줄바꿈은 그대로 둔다.
  let text = copy
  for (const edit of edits.toReversed().sort((a, b) => b.head - a.head)) {
    const start = starts[edit.head] ?? copy.length
    const end = starts[edit.end] ?? copy.length
    const eol = separators[edit.head] ?? separators[edit.head - 1] ?? separators[0] ?? '\n'
    let replacement = edit.lines.join(eol)
    if (edit.end < lines.length) replacement += eol
    if (edit.head === edit.end && start === copy.length && copy.length && !/[\r\n\u2028\u2029]$/.test(copy)) replacement = eol + replacement
    text = text.slice(0, start) + replacement + text.slice(end)
  }
  const issues = [
    ...ruleIssues(text).filter((issue) => !blockedNames.has(/^같은 표지 (\S+) 가/.exec(issue.message)?.[1] ?? '')),
    ...duplicateRuleHeads(text).filter((issue) => !blockedHeads.has(ruleHead(text.split(/\r\n|[\n\r\u2028\u2029]/)[issue.no - 1]))),
  ]
  if (issues.length) throw new Error('사본(적용 후): ' + issues.map((issue) => issue.message).join('; '))
  return { text, output, manual }
}

export function main(argv: string[]): number {
  try {
    const options = { repo: { type: 'string' }, 'specs-dir': { type: 'string' }, apply: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } as const
    const { values } = parseArgs({ args: expandArgs(argv, options), options })
    if (values.help) {
      console.log('사용법: orch spec sync-common [--repo DIR] [--specs-dir DIR] [--apply]')
      return 0
    }
    const repo = resolve(values.repo ?? process.cwd())
    if (!requireMigrated(repo, 'sync-common', null)) return 2
    const file = join(resolve(values['specs-dir'] ?? pathOf('specs', repo)), 'spec-common.md')
    const template = readFileSync(process.env.SPEC_TEMPLATE || join(bundleRoot(), 'templates', 'spec-common.md'), 'utf8')
    // 적용은 지시서 잠금 안에서 다시 읽고 쓴다. orch init --apply 가 같은 잠금으로 검증 줄을 고친다
    const run = () => {
      const original = readFileSync(file, 'utf8')
      const result = syncCommon(original, template, repo)
      for (const line of [...result.output, ...untaggedDrift(result.text, template)]) console.log(line)
      const changed = result.text !== original
      if (values.apply && changed) atomicWrite(realpathSync(file), result.text)
      console.log(`SYNC-${changed ? (values.apply ? 'APPLIED' : 'PREVIEW') : 'UNCHANGED'} ${file}`)
      // 새 형식 안내의 전환 상태. 적용하면 적용한 사본, 미리보기면 지금 사본 기준이다. 틀에 그 표지가 없으면 내지 않는다
      if (FRONTMATTER_RULES.some((name) => ruleBodies(template).has(name))) {
        const pending = frontmatterPending(values.apply ? result.text : original, template)
        console.log(pending.length ? `SYNC-FRONTMATTER pending: ${pending.join(', ')}` : 'SYNC-FRONTMATTER ready')
      }
      return result.manual ? 1 : 0
    }
    return values.apply ? withFileLock(realpathSync(file), run) : run()
  } catch (error) {
    console.error(`sync-common: ${(error as Error).message}`)
    return 2
  }
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2))
