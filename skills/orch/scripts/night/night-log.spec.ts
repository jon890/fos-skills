// 밤사이 기록(lib/records/night-log.ts, night/night-log.ts)의 06시 경계, 기록 꼴, add, check, morning 을 본다(스펙 REQ6~REQ10).
// 임시 저장소(`.git` 폴더 하나)의 .orch 와 가짜 홈을 쓴다. morning 은 함수로 불러 카드 추가 직후 끊김을 넣는다.
// 프로세스를 띄우지 않는다. 명령은 night-log.ts 의 main 을 in-process.ts 의 inProcess 로 부르고, 저장소 위치를 묻는 git 은 repo-git.ts 의 가짜가 답한다.
// 머신 시간대가 UTC 인 경우는 이 프로세스의 TZ 를 잠시 바꿔 본다. morning 의 요약 HTML 구조 검사는 withReportCheck 로 검사 함수를 직접 부른다. 진입점(bin/orch.ts)이 `orch night <동작>` 을 이 스크립트로 푸는지 함수로 본다.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { Script } from 'node:vm'
import { main as orch } from '../../bin/orch.ts'
import { throughEntry } from '../../tests/helpers/entry-start.ts'
import { inProcess } from '../../tests/helpers/in-process.ts'
import { repoGit, repoRunner, repoTop } from '../../tests/helpers/repo-git.ts'
import { withGitTop } from '../../../../modules/work-board/path.ts'
import type { ApprovalFile } from '../core/approvals.ts'
import { dueRecords, nightDate, parseRecord, readProgress, recordPath, renderRecord, summaryCardId } from '../lib/records/night-log.ts'
import { addEntry, main, morning, withReportCheck } from './night-log.ts'
import { check as checkReport } from '../../../report/scripts/check-report.ts'
import { withRun } from '../lib/proc.ts'
import type { Runner } from '../lib/proc.ts'
import { addCandidate } from '../lib/records/knowledge.ts'

let sandbox: string
let repo: string
let home: string
let trash: string
const savedOrchDir = process.env.ORCH_DIR

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'night-log-')))
  repo = join(sandbox, 'repo')
  home = join(sandbox, 'home')
  trash = join(sandbox, 'trash')
  mkdirSync(join(repo, '.git'), { recursive: true })
  mkdirSync(home)
  delete process.env.ORCH_DIR
})
afterEach(() => {
  if (savedOrchDir === undefined) delete process.env.ORCH_DIR
  else process.env.ORCH_DIR = savedOrchDir
  rmSync(sandbox, { recursive: true, force: true })
})

async function run(args: string[], extra: Record<string, string | undefined> = {}) {
  const env = { HOME: home, ORCH_MACHINE_CONFIG: join(home, 'machine.json'), ORCH_DIR: undefined, ...extra }
  // 보드 기본 위치도 같은 저장소로 답해 사용자의 홈 보드를 건드리지 않게 한다
  const done = await inProcess(
    () =>
      withGitTop(
        (cwd) => repoTop(cwd) ?? '',
        () => main([...args, '--repo', repo]),
      ),
    { cwd: sandbox, env, runner: repoRunner },
  )
  return { code: done.code, stdout: done.stdout, stderr: done.stderr }
}

// 저장소 위치를 묻는 git 은 가짜가 답하고 다른 명령은 거절한다. 함수로 직접 부르는 기록 도우미를 감싼다
const refuse: Runner = (argv) => ({ code: 127, stdout: '', stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(' ')}\n`, timedOut: false })
const inRepo = <T>(action: () => T): T => withRun(repoGit(refuse), action)

function writeRecord(date: string, body: { decided?: string[]; handled?: string[]; ask?: string[] }) {
  const file = inRepo(() => recordPath(repo, date))
  mkdirSync(join(file, '..'), { recursive: true })
  const items = (lines: string[] = []) =>
    lines.map((line) => {
      const [time, ...rest] = line.split(' ')
      return { time, text: rest.join(' ') }
    })
  writeFileSync(file, renderRecord({ date, decided: items(body.decided), handled: items(body.handled), ask: items(body.ask) }))
  return file
}

function approvals(): ApprovalFile {
  const file = join(repo, '.orch', 'state', 'approvals.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { seq: 0, entries: [] }
}

function runMorning(now: Date, afterCard?: (id: string) => void): string[] {
  const lines: string[] = []
  // 요약 HTML 의 구조 검사는 report 스킬의 검사 함수를 이 프로세스에서 부른다(실제로는 check-report.ts 를 자식 프로세스로 돌린다)
  const reportCheck = (_checker: string, draft: string) => {
    const problems = checkReport(draft, readFileSync(draft, 'utf8'))
    return { status: problems.length ? 1 : 0, stdout: problems.map(([line, kind, msg]) => `${draft}:${line}: ${kind}: ${msg}\n`).join('') }
  }
  withReportCheck(reportCheck, () =>
    withGitTop(
      (cwd) => repoTop(cwd) ?? '',
      () => withRun(repoGit(refuse), () => morning(repo, { run: 'R', now, trash, out: (line) => lines.push(line), afterCard })),
    ),
  )
  return lines
}

// 기준 시각: 2026-12-12 09:00 한국 시간. 이때 처리할 기록은 2026-12-11 까지다
const MORNING = new Date('2026-12-12T00:00:00Z')

describe('날짜 경계', () => {
  test('한국 시간 05:59 는 전날 기록, 06:00 은 그날 기록이다', async () => {
    assert.equal(nightDate(new Date('2026-12-11T20:59:00Z')), '2026-12-11')
    assert.equal(nightDate(new Date('2026-12-11T21:00:00Z')), '2026-12-12')
  })

  test('머신 시간대가 UTC 여도 한국 시간 06시로 나눈다', async () => {
    // node 는 process.env.TZ 를 바꾸면 그 뒤의 날짜 계산부터 새 시간대를 쓴다
    const saved = process.env.TZ
    process.env.TZ = 'UTC'
    try {
      assert.equal(new Date('2026-12-11T20:59:00Z').getHours(), 20)
      assert.equal(`${nightDate(new Date('2026-12-11T20:59:00Z'))} ${nightDate(new Date('2026-12-11T21:00:00Z'))}`, '2026-12-11 2026-12-12')
    } finally {
      if (saved === undefined) delete process.env.TZ
      else process.env.TZ = saved
    }
  })

  test('오늘 날짜의 기록은 처리하지 않고 다음 날 06시 뒤에 처리한다', async () => {
    process.env.ORCH_DIR = join(repo, '.orch')
    writeRecord('2026-12-12', { decided: ['01:00 오늘 것'] })
    writeRecord('2026-12-11', { decided: ['23:00 어제 것'] })
    assert.deepEqual(
      inRepo(() => dueRecords(repo, MORNING)).ok.map((r) => r.date),
      ['2026-12-11'],
    )
    assert.deepEqual(
      inRepo(() => dueRecords(repo, new Date('2026-12-12T21:00:00Z'))).ok.map((r) => r.date),
      ['2026-12-11', '2026-12-12'],
    )
  })
})

describe('기록 꼴과 add', () => {
  test('add 는 세 절 꼴의 오늘 기록 파일에 한국 시각을 붙인 한 줄 항목을 덧붙인다', async () => {
    assert.equal((await run(['add', '--section', 'decided', '--text', '리뷰 반영 PR 을 대신 머지했다'])).code, 0)
    const r = await run(['add', '--section', 'ask', '--text', '배포 시각을 언제로 할까'])
    assert.equal(r.code, 0, r.stderr)
    const date = nightDate(new Date())
    assert.match(r.stdout, new RegExp(`^NIGHT-ADDED ${date} ask .+/\\.orch/night-log/${date}\\.md\\n$`))
    const parsed = parseRecord(readFileSync(join(repo, '.orch', 'night-log', `${date}.md`), 'utf8'), date)
    assert.ok(parsed.ok)
    assert.deepEqual(
      parsed.record.decided.map((i) => i.text),
      ['리뷰 반영 PR 을 대신 머지했다'],
    )
    assert.deepEqual(
      parsed.record.ask.map((i) => i.text),
      ['배포 시각을 언제로 할까'],
    )
    assert.match(parsed.record.ask[0].time, /^\d\d:\d\d$/)
    assert.equal((await run(['check'])).stdout, `NIGHT-OK ${date}\n`)
  })

  test('꼴이 깨진 기록에는 쓰지 않고 이유를 내며 1 로 끝나고, check 도 1 로 알린다', async () => {
    const date = nightDate(new Date())
    const file = join(repo, '.orch', 'night-log', `${date}.md`)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, `# 밤사이 기록 ${date}\n\n## 대신 정한 결정\n\n아무 글\n`)
    const r = await run(['add', '--section', 'handled', '--text', '막힘을 풀었다'])
    assert.equal(r.code, 1)
    assert.match(r.stdout, /^NIGHT-BROKEN .+ 5번 줄: "- HH:MM <글>" 한 줄 항목이 아니다\n$/)
    assert.equal(readFileSync(file, 'utf8'), `# 밤사이 기록 ${date}\n\n## 대신 정한 결정\n\n아무 글\n`)
    assert.equal((await run(['check'])).code, 1)
  })

  test('절 순서가 틀리거나 절이 빠지면 깨진 기록이다', async () => {
    assert.match((parseRecord('# 밤사이 기록 2026-12-11\n## 처리한 알림과 막힘\n', '2026-12-11') as { reason: string }).reason, /대신 정한 결정/)
    assert.match((parseRecord('# 밤사이 기록 2026-12-11\n## 대신 정한 결정\n## 처리한 알림과 막힘\n', '2026-12-11') as { reason: string }).reason, /아침에 물을 것" 절이 없다/)
    assert.match((parseRecord('# 밤사이 기록 2026-12-10\n', '2026-12-11') as { reason: string }).reason, /첫 줄/)
  })

  test('줄바꿈이 든 글과 모르는 절은 사용법 오류 2 로 거절한다', async () => {
    assert.equal((await run(['add', '--section', 'ask', '--text', '첫 줄\n둘째 줄'])).code, 2)
    assert.equal((await run(['add', '--section', 'later', '--text', '글'])).code, 2)
    assert.equal(existsSync(join(repo, '.orch', 'night-log')), false)
  })

  test('사람 없는 원격 인스턴스에서는 add 가 세 절 모두 거절하고 morning 과 check 는 아무것도 하지 않는다', async () => {
    writeFileSync(join(home, 'machine.json'), JSON.stringify({ machine: { unattended: true } }))
    for (const section of ['decided', 'handled', 'ask']) {
      const r = await run(['add', '--section', section, '--text', '글'])
      assert.equal(r.code, 1)
      assert.match(r.stdout, /^NIGHT-UNATTENDED /)
    }
    assert.equal(existsSync(join(repo, '.orch', 'night-log')), false)
    const m = await run(['morning', '--run', 'R'])
    assert.equal(m.code, 0, m.stderr)
    assert.match(m.stdout, /^NIGHT-UNATTENDED /)
  })

  test('addEntry 는 06시 전 시각의 항목을 전날 기록에 남긴다', async () => {
    process.env.ORCH_DIR = join(repo, '.orch')
    const got = inRepo(() => addEntry(repo, 'handled', 'CI 실패를 다시 돌렸다', new Date('2026-12-11T20:30:00Z')))
    assert.equal(got.code, 0)
    const parsed = parseRecord(
      readFileSync(
        inRepo(() => recordPath(repo, '2026-12-11')),
        'utf8',
      ),
      '2026-12-11',
    )
    assert.ok(parsed.ok)
    assert.deepEqual(parsed.record.handled, [{ time: '05:30', text: 'CI 실패를 다시 돌렸다' }])
  })
})

describe('아침 처리', () => {
  beforeEach(() => {
    process.env.ORCH_DIR = join(repo, '.orch')
  })

  test('요약 카드에서 건수와 날짜별 기록을 담은 HTML을 열고, 질문 카드와 기록 정리도 마친다', async () => {
    const files = [
      writeRecord('2026-12-11', { decided: ['23:40 셋째 날 결정'], ask: ['02:30 셋째 날 질문'] }),
      writeRecord('2026-12-09', { handled: ['01:12 PR 머지 완료', '01:13 승인 대기 막힘', '01:14 <script>alert(1)</script> & 기록'], ask: ['03:00 첫날 질문 하나', '04:00 첫날 질문 둘'] }),
      writeRecord('2026-12-10', { decided: ['22:00 둘째 날 결정'] }),
    ]
    const lines = runMorning(MORNING)
    const cards = approvals().entries
    const summaries = cards.filter((c) => c.id.startsWith('night-summary-'))
    assert.equal(summaries.length, 1)
    assert.equal(summaries[0].id, summaryCardId(['2026-12-09', '2026-12-10', '2026-12-11']))
    assert.equal(summaries[0].kind, 'spec')
    assert.equal(summaries[0].then, '읽음 표시만 한다')
    const body = readFileSync(summaries[0].preview!.path, 'utf8')
    const order = ['2026-12-09', '2026-12-10', '2026-12-11'].map((date) => body.indexOf(`<summary>${date}</summary>`))
    assert.ok(
      order.every((i, n) => i >= 0 && (n === 0 || i > order[n - 1])),
      body,
    )
    assert.match(summaries[0].preview!.path, /\.orch\/previews\/night-log-2026-12-12\/summary-[0-9a-f]{12}\.html$/)
    assert.match(body, /<p class="lead">머지 완료 기록 1건, 막힘 기록 1건, 아침에 물을 것 3건<\/p>/)
    assert.ok(body.indexOf('class="lead"') < order[0])
    assert.ok(body.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; 기록'))
    assert.ok(!body.includes('<script>alert(1)</script>'))
    const script = body.match(/^<script>([\s\S]*?)<\/script>$/m)?.[1]
    assert.ok(script)
    assert.doesNotThrow(() => new Script(script))
    assert.ok(!body.includes('상품 조회 캐시'))
    const asks = cards.filter((c) => c.id.startsWith('night-ask-'))
    assert.equal(asks.length, 3)
    assert.ok(asks.every((c) => c.then === '고른 답으로 미뤄 둔 일을 이어 간다' && c.run === 'R'))
    assert.ok(asks.every((c) => c.preview?.path.endsWith('.md')))
    assert.equal(lines.filter((l) => l.startsWith('NIGHT-REPORT ')).length, 1)
    assert.equal(lines.filter((l) => l.startsWith('NIGHT-ASK ')).length, 3)
    assert.deepEqual(
      lines.filter((l) => l.startsWith('NIGHT-DONE ')).map((l) => l.split(' ')[1]),
      ['2026-12-09', '2026-12-10', '2026-12-11'],
    )
    for (const file of files) assert.equal(existsSync(file), false)
    assert.deepEqual(readdirSync(trash).sort(), ['2026-12-09.md', '2026-12-10.md', '2026-12-11.md'])
    assert.deepEqual(inRepo(() => readProgress(repo)).records, {})
    assert.deepEqual(runMorning(MORNING), ['NIGHT-NONE'])
  })

  test('HTML 미리보기를 쓸 수 없으면 카드에 이유를 남기고 마크다운 요약과 질문 처리를 마친다', async () => {
    const date = '2026-12-11'
    writeRecord(date, { handled: ['01:00 머지 완료'], ask: ['02:00 아침 질문'] })
    const card = summaryCardId([date])
    const html = join(repo, '.orch', 'previews', 'night-log-2026-12-12', `summary-${card.slice('night-summary-'.length)}.html`)
    mkdirSync(html, { recursive: true })

    const lines = runMorning(MORNING)
    const summary = approvals().entries.find((entry) => entry.id === card)!
    assert.match(summary.then, /HTML 보고서를 만들지 못했다.*HTML 미리보기를 읽지 못했다/)
    assert.match(summary.preview!.path, /\.md$/)
    assert.match(readFileSync(summary.preview!.path, 'utf8'), /HTML 보고서를 만들지 못했다/)
    assert.ok(lines.includes(`NIGHT-REPORT ${summary.preview!.path}`))
    assert.ok(lines.some((line) => line.startsWith('NIGHT-ASK ')))
    assert.ok(lines.some((line) => line.startsWith(`NIGHT-DONE ${date} `)))
  })

  test('카드를 올린 뒤 진행 표시를 쓰기 전에 끊겨도 다시 돌리면 같은 카드와 요약 보고가 두 번 생기지 않고 남은 항목부터 이어 간다', async () => {
    writeRecord('2026-12-10', { decided: ['23:00 결정'], ask: ['02:00 질문 하나'] })
    writeRecord('2026-12-11', { ask: ['03:00 질문 둘'] })
    let calls = 0
    assert.throws(
      () =>
        runMorning(MORNING, () => {
          calls += 1
          if (calls === 2) throw new Error('끊김')
        }),
      /끊김/,
    )
    const progress = inRepo(() => readProgress(repo))
    assert.equal(progress.pendingSummary, null)
    assert.equal(Object.values(progress.records).filter((r) => r.summary).length, 2)
    assert.equal(approvals().entries.filter((c) => c.id.startsWith('night-ask-')).length, 1)
    const lines = runMorning(MORNING)
    assert.equal(lines.filter((l) => l.startsWith('NIGHT-REPORT ')).length, 0)
    assert.deepEqual(
      lines.filter((l) => l.startsWith('NIGHT-REPORTED ')),
      ['NIGHT-REPORTED 2026-12-10', 'NIGHT-REPORTED 2026-12-11'],
    )
    // 첫 실행은 질문 카드를 올린 직후 끊겨 NIGHT-ASK 를 내지 못했다. 다시 돌린 실행이 같은 카드를 돌려받고 두 질문을 한 번씩 알린다
    assert.equal(lines.filter((l) => l.startsWith('NIGHT-ASK ')).length, 2, lines.join('\n'))
    const cards = approvals().entries
    assert.equal(cards.filter((c) => c.id.startsWith('night-summary-')).length, 1)
    assert.equal(cards.filter((c) => c.id.startsWith('night-ask-')).length, 2)
    assert.equal(lines.filter((l) => l.startsWith('NIGHT-DONE ')).length, 2)
  })

  test('요약 카드를 올린 직후 끊기면 다음 실행이 같은 묶음을 같은 카드로 끝내고 요약 보고를 한 번 낸다', async () => {
    writeRecord('2026-12-11', { decided: ['23:00 결정'] })
    assert.throws(
      () =>
        runMorning(MORNING, () => {
          throw new Error('끊김')
        }),
      /끊김/,
    )
    assert.deepEqual(inRepo(() => readProgress(repo)).pendingSummary?.dates, ['2026-12-11'])
    writeRecord('2026-12-10', { handled: ['01:00 뒤늦게 고친 기록'] })
    const lines = runMorning(MORNING)
    const summaries = approvals().entries.filter((c) => c.id.startsWith('night-summary-'))
    assert.deepEqual(
      summaries.map((c) => c.id),
      [summaryCardId(['2026-12-11']), summaryCardId(['2026-12-10'])],
    )
    assert.equal(lines.filter((l) => l.startsWith('NIGHT-REPORT ')).length, 2)
    assert.equal(lines.filter((l) => l.startsWith('NIGHT-DONE ')).length, 2)
  })

  test('같은 날 두 번째 요약은 다른 카드와 다른 미리보기 파일로 올라가 첫 카드를 덮지 않는다', async () => {
    writeRecord('2026-12-10', { decided: ['23:00 첫 묶음'] })
    runMorning(MORNING)
    writeRecord('2026-12-11', { decided: ['23:30 둘째 묶음'] })
    runMorning(new Date(MORNING.getTime() + 3600_000))
    const summaries = approvals().entries.filter((c) => c.id.startsWith('night-summary-'))
    assert.equal(summaries.length, 2)
    assert.notEqual(summaries[0].preview!.path, summaries[1].preview!.path)
    assert.match(readFileSync(summaries[0].preview!.path, 'utf8'), /첫 묶음/)
  })

  test('깨진 기록은 옮기지 않고 경로와 이유를 아침 처리 때마다 다시 알린다', async () => {
    const file = inRepo(() => recordPath(repo, '2026-12-10'))
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, '아무 글\n')
    writeRecord('2026-12-11', { decided: ['23:00 결정'] })
    const first = runMorning(MORNING)
    assert.ok(first.includes(`NIGHT-BROKEN ${file} 1번 줄: 첫 줄이 "# 밤사이 기록 2026-12-10" 가 아니다`), first.join('\n'))
    assert.equal(existsSync(file), true)
    assert.deepEqual(runMorning(MORNING), [`NIGHT-BROKEN ${file} 1번 줄: 첫 줄이 "# 밤사이 기록 2026-12-10" 가 아니다`])
    assert.equal(existsSync(file), true)
  })

  test('밤사이 기록 처리 뒤 지식 묶음 단계가 돌아 묶을 후보가 있으면 KNOWLEDGE-BUNDLE 을 낸다. 기록이 없어도 돈다', async () => {
    inRepo(() => addCandidate(repo, { layer: 'team', topic: '배포 절차', fact: '사실', source: '실측 2026-12-12, 가짜 명령', kind: '새 사실', from: '코디네이터' }))
    const lines = runMorning(MORNING)
    assert.equal(lines[0], 'NIGHT-NONE')
    assert.match(lines[1] ?? '', /^KNOWLEDGE-BUNDLE 2026-12-12 \S+bundle\.md 층별 team=1 /)
  })

  test('오늘 날짜의 기록만 있으면 처리할 것이 없다', async () => {
    writeRecord('2026-12-12', { ask: ['01:00 아직 아침이 아니다'] })
    assert.deepEqual(runMorning(MORNING), ['NIGHT-NONE'])
    assert.equal(approvals().entries.length, 0)
  })
})

describe('명령 표', () => {
  test('orch night add, check, morning 이 night/night-log.ts 로 풀린다', async () => {
    const { COMMANDS } = await import('../lib/commands.ts')
    const rows = COMMANDS.filter((c) => c.group === 'night').map((c) => [c.verb, c.script])
    assert.deepEqual(rows, [
      ['add', 'night/night-log.ts'],
      ['check', 'night/night-log.ts'],
      ['morning', 'night/night-log.ts'],
    ])
  })
})

describe('진입점', () => {
  test('orch night add, check, morning 을 이 스크립트에 같은 인자로 넘긴다', async () => {
    const routed = (r: Awaited<ReturnType<typeof throughEntry>>) => {
      assert.equal(r.code, 0, r.stderr)
      return r.started.map((s) => [s.script, s.args])
    }
    const script = 'night/night-log.ts'
    assert.deepEqual(routed(await throughEntry((start) => orch(['night', 'add', '--section', 'ask', '--text', '글'], start), repo)), [[script, ['add', '--section', 'ask', '--text', '글']]])
    assert.deepEqual(routed(await throughEntry((start) => orch(['night', 'check'], start), repo)), [[script, ['check']]])
    assert.deepEqual(routed(await throughEntry((start) => orch(['night', 'morning', '--run', 'R'], start), repo)), [[script, ['morning', '--run', 'R']]])
  })
})
