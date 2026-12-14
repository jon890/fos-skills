// 밤사이 기록을 쓰고(add), 검사하고(check), 아침에 처리한다(morning).
// 설계: docs/features/orch-folder-roles/design.md 「밤사이 기록 꼴」, 「아침 처리와 진행 표시」. 날짜 경계, 꼴, 진행 표시는 lib/records/night-log.ts 가 소유한다.
// 절차: references/night-log.md.
//
// 사용법:
//   orch night add --section decided|handled|ask --text <한 줄>   오늘 기록(nightDate)에 한국 시각을 붙여 덧붙인다
//   orch night check                                             모든 기록의 꼴을 검사한다
//   orch night morning                                           처리할 기록을 날짜 순으로 처리한다. 메인 코디네이터만 부른다(guardWrite)
//   공통 [--repo DIR] [--run <Run>]. morning 의 카드는 --run 에 올린다(orch 실행기가 지금 Run 을 붙인다).
//
// 사람 없는 원격 인스턴스(machine.unattended)는 밤사이 기록을 쓰지 않는다(instance-distribution 설계 DECISION29).
//   add 는 NIGHT-UNATTENDED 를 내며 1 로 끝나고, check 와 morning 은 NIGHT-UNATTENDED 만 내고 0 으로 끝난다.
//
// morning 차례(설계 「아침 처리와 진행 표시」). 진행 표시 잠금 안에서 한다:
//   1. 처리할 기록을 날짜 순으로 읽는다. 깨진 기록은 NIGHT-BROKEN 을 내고 옮기지 않는다
//   2. 요약을 보내지 않은 기록을 묶어 미리보기 하나와 카드 night-summary-<해시>(keepOpen)를 올린다. 묶음은 카드보다 먼저 pendingSummary 에 적고,
//      다시 실행했을 때 pendingSummary 가 있으면 새 기록을 섞지 않고 그 묶음부터 끝낸다. 기록마다 카드 id 를 적은 뒤 NIGHT-REPORT 와 본문을 낸다.
//      그 뒤 남은 새 기록은 별도 묶음이다. 이 실행 전에 이미 보낸 기록은 NIGHT-REPORTED 만 낸다
//   3. 물을 것은 항목마다 미리보기와 카드 night-ask-<날짜>-<해시>(keepOpen)를 올리고 진행 표시에 적은 뒤 NIGHT-ASK 를 낸다. 이미 올린 항목은 NIGHT-ASKED
//   4. 요약과 물을 것이 모두 올라간 기록을 <휴지통>/night-log/ 로 옮기고 진행 표시에서 그 날짜를 지운 뒤 NIGHT-DONE 을 낸다
//   5. 진행 표시 잠금을 놓은 뒤 지식 묶음 단계(lib/records/knowledge.ts 의 bundleStep)를 부르고 KNOWLEDGE-* 줄을 낸다.
//      묶음 단계가 실패해도 밤사이 기록 처리의 종료 코드는 바꾸지 않고 KNOWLEDGE-FAIL <이유> 를 낸다(references/knowledge-candidates.md)
//   미리보기는 <orch>/previews/night-log-<오늘 nightDate>/ 에 둔다. 이미 있는 미리보기 파일은 다시 쓰지 않는다.
//
// 짧은 출력:
//   NIGHT-ADDED <날짜> <절> <경로>
//   NIGHT-OK <날짜>                         check 가 읽은 기록
//   NIGHT-BROKEN <경로> <이유>              꼴이 깨졌거나 읽지 못한 기록. 옮기지 않는다
//   NIGHT-REPORT <미리보기 경로>            코디네이터가 보고서를 연다. 다음 줄부터 두 칸 들여 쓴 요약 본문도 낸다
//   NIGHT-REPORTED <날짜>                   요약을 이미 보낸 기록
//   NIGHT-ASK <카드 id> <글>                새로 올린 질문 카드. 코디네이터가 결정 블록으로 묻는다
//   NIGHT-ASKED <카드 id>                   이미 올린 질문 카드
//   NIGHT-DONE <날짜> <옮긴 경로>
//   NIGHT-NONE                              처리할 기록이 없다
//   NIGHT-UNATTENDED <안내>
//   KNOWLEDGE-*                             지식 묶음 단계의 줄. 뜻은 knowledge/knowledge-candidates.ts 와 references/knowledge-candidates.md
// 종료 코드: 0 성공, 1 거절(깨진 기록에 add, check 가 깨진 기록을 찾음, 사람 없는 인스턴스의 add, Run 없음, 메인 아님), 2 사용법 오류.

import { AsyncLocalStorage } from 'node:async_hooks'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { applyAdd, type AddInput } from '../core/approvals.ts'
import { type BundleDeps, bundleStep } from '../lib/records/knowledge.ts'
import { previewSha, updateApprovals } from '../lib/board/approvals.ts'
import { unattended } from '../lib/machine/machine-config.ts'
import { guardWrite, MAIN_GUARD_OPTIONS } from '../lib/coordinator/main-guard.ts'
import {
  askCardId,
  askKey,
  dueRecords,
  emptyRecord,
  itemLine,
  listRecords,
  nightDate,
  nightTime,
  parseRecord,
  readRecordFile,
  recordPath,
  renderRecord,
  SECTION_ORDER,
  SECTIONS,
  summaryCardId,
  withProgress,
  type NightRecord,
  type Section,
} from '../lib/records/night-log.ts'
import { pathOf } from '../lib/paths.ts'
import { cleanupTrashDir, moveToTrash } from '../lib/spec/spec.ts'

const USAGE = ['사용법: orch night add --section decided|handled|ask --text <한 줄>', '        orch night check', '        orch night morning'].join('\n')

export const UNATTENDED_NOTICE = 'NIGHT-UNATTENDED 사람 없는 인스턴스는 밤사이 기록을 쓰지 않는다. 물을 것은 orch relay ask 로 맥에 전한다'
const SUMMARY_THEN = '읽음 표시만 한다'
const ASK_THEN = '고른 답으로 미뤄 둔 일을 이어 간다'

const REPORT_DIR = new URL('../../../report/', import.meta.url)
const TITLE = '밤사이 기록 요약'

const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  section: { type: 'string' },
  text: { type: 'string' },
  repo: { type: 'string' },
  run: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const

class Usage extends Error {}

function writeAtomic(file: string, body: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, body)
  renameSync(tmp, file)
}

export function addEntry(repo: string, section: Section, text: string, now = new Date()): { code: number; line: string } {
  return withProgress(repo, () => {
    const date = nightDate(now)
    const file = recordPath(repo, date)
    let record: NightRecord = emptyRecord(date)
    if (existsSync(file)) {
      const parsed = parseRecord(readFileSync(file, 'utf8'), date)
      if (!parsed.ok) return { code: 1, line: `NIGHT-BROKEN ${file} ${parsed.reason}` }
      record = parsed.record
    }
    record[section].push({ time: nightTime(now), text })
    writeAtomic(file, renderRecord(record))
    return { code: 0, line: `NIGHT-ADDED ${date} ${section} ${file}` }
  })
}

export type MorningOptions = {
  run: string
  now?: Date
  // 휴지통 폴더. 없으면 cleanupTrashDir()/night-log 다
  trash?: string
  out?: (line: string) => void
  // 테스트가 카드 추가 직후 끊김을 넣는 자리
  afterCard?: (id: string) => void
  // 지식 묶음 단계의 대역. false 면 부르지 않는다
  knowledge?: BundleDeps | false
}

function summaryBody(records: NightRecord[]): string {
  const out = ['# 밤사이 기록 요약', '', '이 카드는 읽음 표시만 한다. 아침에 물을 것은 항목마다 따로 카드로 올렸다.', '']
  for (const record of records) {
    out.push(`## ${record.date}`, '')
    for (const section of SECTION_ORDER) {
      out.push(`### ${SECTIONS[section]}`, '')
      if (!record[section].length) out.push('- 없음')
      for (const item of record[section]) out.push(`- ${itemLine(item)}`)
      out.push('')
    }
  }
  return out.join('\n')
}

function askBody(date: string, line: string): string {
  return [`# 아침에 물을 것 (${date} ${line.slice(0, 5)})`, '', line.slice(6), '', `밤사이 기록 ${date} 의 항목이다. 고른 답으로 미뤄 둔 일을 이어 간다.`, ''].join('\n')
}

function short(text: string, max = 40): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function writePreview(file: string, body: string): void {
  if (!existsSync(file)) writeAtomic(file, body)
}

function addCard(repo: string, id: string, title: string, preview: string, run: string, then: string): string {
  const sha = previewSha(preview)
  if (!sha) throw new Error(`미리보기 파일을 읽지 못했다: ${preview}`)
  const input: AddInput = {
    id,
    title,
    kind: 'spec',
    run,
    terminal: process.env.ORCA_TERMINAL_HANDLE || null,
    preview: { path: preview, sha256: sha },
    item: null,
    step: null,
    then,
    real: null,
    command: null,
    links: [],
    keepOpen: true,
  }
  const added = updateApprovals(
    repo,
    (file, now) => {
      const result = applyAdd(file, input, now)
      return { file: result.file, result }
    },
    { recoverBroken: true },
  )
  if ('error' in added) throw new Error(`카드를 올리지 못했다: ${id}`)
  return added.entry.preview?.path ?? preview
}

function escapeText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function renderSummaryReport(records: NightRecord[]): string {
  const template = readFileSync(new URL('assets/template.html', REPORT_DIR), 'utf8')
  const head = template.match(/^[\s\S]*?<\/head>/)?.[0]
  const script = template.replace(/<!--[\s\S]*?-->/g, '').match(/<script>[\s\S]*?<\/script>/)?.[0]
  if (!head?.includes('<title>') || !script) throw new Error('보고서 틀의 머리나 스크립트를 찾지 못했다')

  const handled = records.flatMap((record) => record.handled)
  const merges = handled.filter(({ text }) => /머지\s*(?:완료|했다|됐다|됨)/u.test(text)).length
  const blockers = handled.filter(({ text }) => /막힘/u.test(text)).length
  const asks = records.reduce((count, record) => count + record.ask.length, 0)
  const details = records.map((record) => {
    const sections = SECTION_ORDER.map((section) => {
      const items = record[section].map((item) => `<li>${escapeText(itemLine(item))}</li>`).join('\n')
      return `<h4>${SECTIONS[section]}</h4>\n${items ? `<ul>\n${items}\n</ul>` : '<p>없음</p>'}`
    })
    return `<details><summary>${record.date}</summary><div class="body">\n${sections.join('\n')}\n</div></details>`
  })
  return `${head.replace(/<title>[^<]*<\/title>/, `<title>${TITLE}</title>`)}
<body>
<main>
<header class="top">
  <h1>${TITLE}</h1>
  <p class="lead">머지 완료 기록 ${merges}건, 막힘 기록 ${blockers}건, 아침에 물을 것 ${asks}건</p>
  <p class="note">머지와 막힘은 처리 기록의 글을 기준으로 센다. 질문은 보드에서 각각 확인할 수 있다.</p>
</header>
<section id="detail">
  <h2>날짜별 기록</h2>
  ${details.join('\n')}
</section>
<footer>원본은 밤사이 기록이다.</footer>
</main>
${script}
</body>
</html>
`
}

// 보고서 구조 검사기(report 스킬의 check-report.ts)를 부르는 자리. 기본은 자식 프로세스로 돌린다. 테스트는 withReportCheck 로 바꿔 넣는다
export type ReportCheck = (checker: string, draft: string) => { status: number | null; stdout: string; error?: Error }
const reportChecks = new AsyncLocalStorage<ReportCheck>()
export function withReportCheck<T>(check: ReportCheck, action: () => T): T {
  return reportChecks.run(check, action)
}
const spawnReportCheck: ReportCheck = (checker, draft) => spawnSync(process.execPath, [checker, draft], { encoding: 'utf8', timeout: 5000 })

function writeSummaryReport(file: string, records: NightRecord[]): void {
  const body = renderSummaryReport(records)
  mkdirSync(dirname(file), { recursive: true })
  const temp = mkdtempSync(join(dirname(file), '.report-'))
  try {
    const draft = join(temp, basename(file))
    writeFileSync(draft, body)
    const checker = fileURLToPath(new URL('scripts/check-report.ts', REPORT_DIR))
    const result = (reportChecks.getStore() ?? spawnReportCheck)(checker, draft)
    if (result.error) throw result.error
    if (result.status !== 0) {
      const finding = result.stdout.trim().split('\n')[0]?.replace(`${draft}:`, '').trim()
      throw new Error(finding || '보고서 구조 검사기를 실행하지 못했다')
    }
    renameSync(draft, file)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function summaryPreview(base: string, records: NightRecord[], body: string): { path: string; then: string } {
  const html = `${base}.html`
  try {
    if (!existsSync(html)) writeSummaryReport(html, records)
    if (!previewSha(html)) throw new Error('HTML 미리보기를 읽지 못했다')
    return { path: html, then: SUMMARY_THEN }
  } catch (error) {
    const reason = `HTML 보고서를 만들지 못했다 (${String((error as Error).message).replace(/\s+/g, ' ')}).`
    const path = `${base}.md`
    writePreview(path, body.replace('\n\n', `\n\n${reason}\n\n`))
    return { path, then: `${SUMMARY_THEN}. ${reason}` }
  }
}

export function morning(repo: string, opts: MorningOptions): number {
  const now = opts.now ?? new Date()
  const out = opts.out ?? ((line: string) => console.log(line))
  const trash = opts.trash ?? join(cleanupTrashDir(), 'night-log')
  const previews = join(pathOf('previews', repo), `night-log-${nightDate(now)}`)
  const code = nightStep(repo, opts, now, out, trash, previews)
  if (opts.knowledge !== false) {
    try {
      bundleStep(repo, { now, out, deps: opts.knowledge ?? {} })
    } catch (e) {
      out(`KNOWLEDGE-FAIL ${(e as Error).message.replace(/\s+/g, ' ')}`)
    }
  }
  return code
}

function nightStep(repo: string, opts: MorningOptions, now: Date, out: (line: string) => void, trash: string, previews: string): number {
  return withProgress(repo, (io) => {
    const progress = io.read()
    const due = dueRecords(repo, now)
    for (const broken of due.broken) out(`NIGHT-BROKEN ${broken.path} ${broken.reason}`)
    if (!due.ok.length) {
      if (!due.broken.length) out('NIGHT-NONE')
      return 0
    }
    // 파일이 없어진 날짜의 진행 표시는 지운다
    const present = new Set(listRecords(repo).map((f) => f.date))
    for (const date of Object.keys(progress.records)) if (!present.has(date)) delete progress.records[date]
    const byDate = new Map(due.ok.map((r) => [r.date, r]))
    const reportedBefore = due.ok.filter((r) => progress.records[r.date]?.summary).map((r) => r.date)

    // 2. 요약 묶음
    for (;;) {
      let batch: { dates: string[]; card: string }
      if (progress.pendingSummary) {
        batch = { dates: progress.pendingSummary.dates.filter((d) => byDate.has(d)), card: progress.pendingSummary.card }
        if (!batch.dates.length) {
          progress.pendingSummary = null
          io.write(progress)
          continue
        }
      } else {
        const dates = due.ok.filter((r) => !progress.records[r.date]?.summary).map((r) => r.date)
        if (!dates.length) break
        batch = { dates, card: summaryCardId(dates) }
        progress.pendingSummary = batch
        io.write(progress)
      }
      const records = batch.dates.map((d) => byDate.get(d)!)
      const body = summaryBody(records)
      const base = join(previews, `summary-${batch.card.slice('night-summary-'.length)}`)
      const preview = summaryPreview(base, records, body)
      const cardPreview = addCard(repo, batch.card, `밤사이 기록 요약 ${batch.dates.join(', ')}`, preview.path, opts.run, preview.then)
      opts.afterCard?.(batch.card)
      for (const date of batch.dates) progress.records[date] = { summary: batch.card, asks: progress.records[date]?.asks ?? {} }
      progress.pendingSummary = null
      io.write(progress)
      out(`NIGHT-REPORT ${cardPreview}`)
      for (const line of body.split('\n')) out(line ? `  ${line}` : '')
    }
    for (const date of reportedBefore) out(`NIGHT-REPORTED ${date}`)

    // 3. 물을 것
    for (const record of due.ok) {
      const state = (progress.records[record.date] ??= { summary: null, asks: {} })
      for (const item of record.ask) {
        const key = askKey(item)
        const card = askCardId(record.date, item)
        if (state.asks[key]) {
          out(`NIGHT-ASKED ${state.asks[key]}`)
          continue
        }
        const preview = join(previews, `ask-${record.date}-${key}.md`)
        writePreview(preview, askBody(record.date, itemLine(item)))
        addCard(repo, card, `아침에 물을 것: ${short(item.text)}`, preview, opts.run, ASK_THEN)
        opts.afterCard?.(card)
        state.asks[key] = card
        io.write(progress)
        out(`NIGHT-ASK ${card} ${item.text}`)
      }
    }

    // 4. 다 올린 기록 옮기기
    for (const record of due.ok) {
      const state = progress.records[record.date]
      if (!state?.summary || !record.ask.every((item) => state.asks[askKey(item)])) continue
      const moved = moveToTrash(record.path, trash)
      delete progress.records[record.date]
      io.write(progress)
      out(`NIGHT-DONE ${record.date} ${moved}`)
    }
    return 0
  })
}

export function check(repo: string, out: (line: string) => void = (line) => console.log(line)): number {
  let broken = 0
  for (const file of listRecords(repo)) {
    const read = readRecordFile(file)
    if ('reason' in read) {
      broken += 1
      out(`NIGHT-BROKEN ${read.path} ${read.reason}`)
    } else out(`NIGHT-OK ${read.date}`)
  }
  return broken ? 1 : 0
}

export function main(argv: string[]): number {
  let parsed
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS })
  } catch (e) {
    console.error(`${(e as Error).message}\n${USAGE}`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    console.log(USAGE)
    return 0
  }
  const [verb, ...rest] = positionals
  const repo = resolve(values.repo ?? '.')
  try {
    if (rest.length) throw new Usage(`인자가 너무 많다: ${rest.join(' ')}`)
    if (verb === 'add') {
      const section = values.section as Section | undefined
      if (!section || !Object.hasOwn(SECTIONS, section)) throw new Usage('--section 은 decided, handled, ask 가운데 하나다')
      const text = values.text?.trim() ?? ''
      if (!text) throw new Usage('--text 가 비었다')
      if (/[\r\n]/.test(text)) throw new Usage('--text 는 한 줄이다. 줄바꿈 없이 쓴다')
      if (unattended()) {
        console.log(UNATTENDED_NOTICE)
        return 1
      }
      const result = addEntry(repo, section, text)
      console.log(result.line)
      return result.code
    }
    if (verb === 'check' || verb === 'morning') {
      if (values.section !== undefined || values.text !== undefined) throw new Usage(`${verb} 은 --section, --text 를 받지 않는다`)
      if (unattended()) {
        console.log(UNATTENDED_NOTICE)
        return 0
      }
      if (verb === 'check') return check(repo)
      const run = values.run?.trim()
      if (!run) {
        console.error('지금 Run 을 찾지 못했다. --run 을 준다')
        return 1
      }
      const guard = guardWrite(repo, 'night morning', values['not-main'])
      if (guard.code !== 0) return guard.code
      return morning(repo, { run })
    }
    throw new Usage(`모르는 동사다: ${verb ?? '(없음)'}`)
  } catch (e) {
    if (e instanceof Usage) {
      console.error(`${e.message}\n${USAGE}`)
      return 2
    }
    throw e
  }
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (e) {
    console.error((e as Error).message)
    process.exitCode = 1
  }
}
