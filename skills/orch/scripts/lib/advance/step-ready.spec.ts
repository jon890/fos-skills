// 보드 프로세스 호출 경계와 표시 후보의 사전 검사를 함께 확인한다.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from '../../../tests/helpers/repo-path-test.ts'
import type { TestContext } from 'node:test'
import { tempDir } from '../../../../../modules/testkit/temp.ts'
import { boardReadySteps } from './step-ready.ts'
import { collectStages } from './movement.ts'

function setup(t: TestContext) {
  const saved = { ...process.env },
    repo = tempDir('lib-step-ready-', t)
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })
  mkdirSync(join(repo, '.orch'), { recursive: true })
  mkdirSync(join(repo, '.orch'), { recursive: true })
  process.env.ORCH_DIR = join(repo, '.orch')
  process.env.HOME = repo
  process.env.GIT_CEILING_DIRECTORIES = repo
  const put = (items: unknown[]) => writeFileSync(join(repo, '.orch/board.json'), JSON.stringify({ items }))
  const live = { paths: new Set<string>(), dispatches: new Set<string>() }
  return { repo, put, live }
}

test('표시 없는 보드는 다음 단계 알림과 멈춤 확인에서 모든 항목의 첫 단계를 표시 없이 낸다', (t) => {
  const c = setup(t)
  const items = Array.from({ length: 12 }, (_, i) => ({ id: `plain-${i}`, status: 'doing', branch: `branch-${i}`, details: [{ text: '1. 다음', done: false }] }))
  c.put(items)
  assert.equal(
    boardReadySteps(c.repo, c.live, new Map(), []).every((row) => row.mark === null),
    true,
  )
  const stages = collectStages(c.repo, new Set(), { idleMin: 30, exited: false }, Date.now(), { branches: new Map() })
  assert.deepEqual(
    stages.map((row) => [row.id, row.step]),
    items.map((item) => [item.id, '1. 다음']),
  )
})

test('표시는 details·next 와 문자열·객체에서 찾되 첫 단계 선택은 보드 도구에 맡긴다', (t) => {
  const c = setup(t)
  c.put([
    { id: 'auto', status: 'doing', details: ['참고: 설명', '1. [auto] 다음'] },
    { id: 'ask', status: 'doing', details: [{ text: '1. [ask] 결정', done: false }] },
    { id: 'wait', status: 'wait', next: ['1. [wait: 조건] 대기'] },
    { id: 'later', status: 'doing', details: ['1. 먼저', '2. [auto] 나중'] },
    { id: 'plain', status: 'doing', next: ['1. 일반 단계'] },
    { id: 'done', status: 'done', details: ['1. [auto] 끝난 항목'] },
  ])
  const ready = boardReadySteps(c.repo, c.live, new Map(), [])
  assert.deepEqual(
    ready.map((row) => [row.id, row.mark]),
    [
      ['auto', 'auto'],
      ['ask', 'ask'],
      ['wait', 'wait'],
      ['later', null],
      ['plain', null],
      ['done', null],
    ],
  )
})

test('PR 줄이 있는 항목은 앞 PR 이 모두 머지된 미머지 줄마다 차례를 알리고, 표에서 빠져 남은 줄과 배정이 풀린 worker 를 따로 알린다', (t) => {
  const c = setup(t)
  const row = (id: string, number: number | null, name: string, extra: Record<string, unknown> = {}) => ({ id, number, name, requirements: [], after: [], status: '계획 전', prs: [], ...extra })
  c.put([
    {
      id: 'feat',
      status: 'doing',
      details: [
        { text: '1. 기능 spec', done: true },
        { text: '2. 기능 technical-design', done: true },
      ],
      workers: [
        { worktree: 'w-old', status: 'working', 'pr-row-lost': true },
        { worktree: 'w-done', status: 'done', 'pr-row-lost': true },
      ],
      'pr-rows': [
        row('r1', 1, '저장', { status: '머지됨', prs: [{ repo: '', number: 11, merged: true }] }),
        row('r2', 2, '화면', { after: ['r1'] }),
        row('r3', 3, '알림', { after: ['r1'], status: '작업 중' }),
        row('r4', 4, '검색', { after: ['r2', 'r3'], status: '차례 전' }),
        row('r9', null, '옛 줄', { was: 5, status: '리뷰 대기', prs: [{ repo: '', number: 102 }] }),
      ],
    },
    { id: 'closed', status: 'done', 'pr-rows': [row('r1', 1, '끝난 항목')] },
  ])
  const ready = boardReadySteps(c.repo, c.live, new Map(), []).filter((one) => one.key !== undefined)
  assert.deepEqual(
    ready.map((one) => [one.id, one.key, one.kind ?? 'STEP-READY', one.mark]),
    [
      ['feat', 'feat#r2', 'STEP-READY', 'ask'],
      ['feat', 'feat#r3', 'STEP-READY', 'ask'],
      ['feat', 'feat#r9#kept', 'BOARD-PR-ROW-KEPT', 'ask'],
      ['feat', 'feat@w-old#lost', 'BOARD-PR-ROW-UNASSIGNED', 'ask'],
    ],
  )
  assert.deepEqual(
    ready.slice(0, 2).map((one) => one.step),
    ['PR2 화면', 'PR3 알림'],
  )
  assert.match(String(ready[2].step), /^옛 줄 #102: /)
  assert.match(String(ready[3].step), /^w-old: .*orch board pr-row feat <번호> --assign w-old/)
})
