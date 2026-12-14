// 요청 닫기와 세션 마무리의 지식 후보 읽기(lib/records/knowledge-harvest.ts)를 본다. 프로세스를 띄우지 않는다.
// 보드와 후보 파일은 임시 저장소의 .orch 에 실제로 쓰고, git 최상위는 withGitTop 이 답한다.

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { tempDir } from '../../../../../modules/testkit/temp.ts'
import { withGitTop } from '../../../../../modules/work-board/path.ts'
import { render } from '../../core/knowledge.ts'
import { real } from '../fs.ts'
import { chosenLines, requestWorkerLines, todayKnowledge } from './knowledge-harvest.ts'
import { nightDate } from './night-log.ts'
import { localDate } from './study.ts'

const KEYS = ['ORCH_DIR', 'GIT_CEILING_DIRECTORIES'] as const
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))
let repo: string

function write(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
}

function candidate(id: string, topic: string, status: string, facts: { date: string; fact: string; from: string; source?: string }[]): void {
  write(
    join(repo, '.orch', 'knowledge', `${id}.md`),
    render(
      { 종류: '새 사실', 층: 'team', 주제: topic, 상태: status, '적은 날': facts[0].date },
      facts.map((f) => ({ ...f, source: f.source ?? '' })),
    ),
  )
}

function board(workers: Record<string, unknown>[]): void {
  write(join(repo, '.orch', 'board.json'), { items: [{ id: 'req-1', title: '요청', status: 'doing', workers }] })
}

const inRepo = <T>(fn: () => T): T => withGitTop(() => repo, fn)

beforeEach(() => {
  repo = real(tempDir('knowledge-harvest-'))
  process.env.GIT_CEILING_DIRECTORIES = dirname(repo)
  delete process.env.ORCH_DIR
})

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

describe('요청 worker 후보 읽기', () => {
  test('보드 항목의 worker 가 일한 기간에 적은 후보만 돌려준다', () => {
    board([{ role: 'impl', worktree: 'wt-a', at: '2026-12-10T10:00:00', endedAt: '2026-12-12T10:00:00', status: 'done', dispatch: null, branch: null, pr: null }])
    candidate('2026-12-11-aaaaaaaa', '안쪽', '후보', [{ date: '2026-12-11', fact: '기간 안', from: 'worker wt-a', source: 's' }])
    candidate('2026-12-01-bbbbbbbb', '바깥', '후보', [{ date: '2026-12-01', fact: '기간 밖', from: 'worker wt-a', source: 's' }])
    candidate('2026-12-11-cccccccc', '남', '후보', [{ date: '2026-12-11', fact: '다른 worker', from: 'worker wt-b', source: 's' }])
    const got = inRepo(() => requestWorkerLines(repo, 'req-1', new Date('2026-12-14T10:00:00')))
    assert.deepEqual(got, [{ id: '2026-12-11-aaaaaaaa', line: '안쪽: 기간 안 (2026-12-11-aaaaaaaa)' }])
  })

  test('끝나지 않은 worker 는 지금까지를 기간으로 본다', () => {
    board([{ role: 'impl', worktree: 'wt-a', at: '2026-12-10T10:00:00', endedAt: null, status: 'working', dispatch: null, branch: null, pr: null }])
    candidate('2026-12-14-aaaaaaaa', '오늘', '보류', [{ date: '2026-12-14', fact: '오늘 적음', from: 'worker wt-a' }])
    const got = inRepo(() => requestWorkerLines(repo, 'req-1', new Date('2026-12-14T10:00:00')))
    assert.deepEqual(got, [{ id: '2026-12-14-aaaaaaaa', line: '오늘: 오늘 적음 (2026-12-14-aaaaaaaa) (출처 없음)' }])
  })

  test('보드 파일이 없으면 빈 목록이다', () => {
    candidate('2026-12-11-aaaaaaaa', '안쪽', '후보', [{ date: '2026-12-11', fact: '기간 안', from: 'worker wt-a', source: 's' }])
    assert.deepEqual(
      inRepo(() => requestWorkerLines(repo, 'req-1', new Date())),
      [],
    )
  })

  test('at 이 날짜가 아닌 worker 줄은 뺀다', () => {
    board([{ role: 'impl', worktree: 'wt-a', at: '날짜 아님', endedAt: null, status: 'working' }])
    candidate('2026-12-11-aaaaaaaa', '안쪽', '후보', [{ date: '2026-12-11', fact: '기간 안', from: 'worker wt-a', source: 's' }])
    assert.deepEqual(
      inRepo(() => requestWorkerLines(repo, 'req-1', new Date('2026-12-14T10:00:00'))),
      [],
    )
  })
})

describe('코디네이터가 고른 후보 읽기', () => {
  test('있는 후보는 줄을 돌려주고, 없는 id 와 뺀 id 는 그 id 로 실패다', () => {
    candidate('2026-12-11-aaaaaaaa', '있음', '후보', [{ date: '2026-12-11', fact: '사실', from: '코디네이터', source: 's' }])
    candidate('2026-12-11-bbbbbbbb', '뺌', '뺌: 일반 지식', [{ date: '2026-12-11', fact: '사실', from: '코디네이터', source: 's' }])
    assert.deepEqual(
      inRepo(() => chosenLines(repo, ['2026-12-11-aaaaaaaa'])),
      { ok: true, lines: [{ id: '2026-12-11-aaaaaaaa', line: '있음: 사실 (2026-12-11-aaaaaaaa)' }] },
    )
    assert.deepEqual(
      inRepo(() => chosenLines(repo, ['2026-12-11-aaaaaaaa', 'none-id'])),
      { ok: false, id: 'none-id' },
    )
    assert.deepEqual(
      inRepo(() => chosenLines(repo, ['2026-12-11-bbbbbbbb'])),
      { ok: false, id: '2026-12-11-bbbbbbbb' },
    )
  })
})

describe('세션 마무리의 오늘 후보', () => {
  test('한국 시간 06시 경계 앞이면 전날 줄도 세고, 경계 뒤면 이 머신의 날과 06시 경계의 날만 센다', () => {
    candidate('2026-12-13-aaaaaaaa', '전날', '후보', [{ date: '2026-12-13', fact: '전날 사실', from: '코디네이터', source: 's' }])
    candidate('2026-12-14-bbbbbbbb', '오늘', '보류', [{ date: '2026-12-14', fact: '오늘 사실', from: 'worker wt' }])
    candidate('2026-12-01-cccccccc', '옛날', '후보', [{ date: '2026-12-01', fact: '옛 사실', from: '코디네이터', source: 's' }])
    const expected = (now: Date) => {
      const dates = new Set([nightDate(now), localDate(now)])
      return [
        { id: '2026-12-13-aaaaaaaa', topic: '전날', status: '후보', date: '2026-12-13' },
        { id: '2026-12-14-bbbbbbbb', topic: '오늘', status: '보류', date: '2026-12-14' },
      ]
        .filter((one) => dates.has(one.date))
        .map(({ date: _date, ...rest }) => rest)
    }
    const early = new Date('2026-12-14T05:00:00+09:00')
    assert.equal(nightDate(early), '2026-12-13')
    const earlyGot = inRepo(() => todayKnowledge(repo, early))
    assert.deepEqual(earlyGot, expected(early))
    assert.ok(earlyGot.some((one) => one.id === '2026-12-13-aaaaaaaa'))
    const late = new Date('2026-12-14T12:00:00+09:00')
    assert.equal(nightDate(late), '2026-12-14')
    const lateGot = inRepo(() => todayKnowledge(repo, late))
    assert.deepEqual(lateGot, expected(late))
    assert.ok(lateGot.some((one) => one.id === '2026-12-14-bbbbbbbb'))
  })
})
