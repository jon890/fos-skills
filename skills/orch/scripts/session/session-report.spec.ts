// 세션 마무리의 보고 묶음(report.ts)을 본다. 프로세스를 띄우지 않는다.
// 보드와 승인 파일은 임시 저장소에 실제로 쓰고, gh 와 git 은 withRun 가짜가, git 최상위는 withGitTop 이, 피드백 모으기는 deps 가 답한다.
// 묶음 순서와 루프 상태 줄과의 관계는 session-wrapup.spec.ts 가 본다.

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { tempDir } from '../../../../modules/testkit/temp.ts'
import { withGitTop } from '../../../../modules/work-board/path.ts'
import { real } from '../lib/fs.ts'
import { withRun, type RunResult } from '../lib/proc.ts'
import type { FeedbackCollected, FeedbackRow } from '../lib/records/feedback-loop.ts'
import { readReport, REPORT_TITLES, type ReportDeps, type ReportSection } from './report.ts'

const KEYS = ['GH', 'ORCH_DIR', 'GIT_CEILING_DIRECTORIES'] as const
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))

type Json = Record<string, unknown>
let repo: string
let prs: Json[] | 'fail'
let feedback: FeedbackCollected | 'fail'

function fake(argv: string[]): RunResult {
  const cmd = basename(argv[0])
  if (cmd === 'gh') {
    if (prs === 'fail') return { code: 1, stdout: '', stderr: 'gh: 연결 실패\n', timedOut: false }
    return { code: 0, stdout: JSON.stringify(prs), stderr: '', timedOut: false }
  }
  if (cmd === 'git') return { code: 128, stdout: '', stderr: 'fatal: not a git repository\n', timedOut: false }
  return { code: 0, stdout: '', stderr: '', timedOut: false }
}

function write(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
}

const boardFile = () => join(repo, '.orch', 'board.json')
const approvals = (entries: Json[]) => write(join(repo, '.orch', 'state', 'approvals.json'), { entries })

function pr(number: number, title: string, extra: Json = {}): Json {
  return { number, title, isDraft: false, mergeStateStatus: 'CLEAN', headRefName: `feat/${number}`, statusCheckRollup: [{ name: 'Tests', conclusion: 'SUCCESS' }], author: { login: 'me' }, ...extra }
}

function candidate(repoPath: string, name: string, slug: string, status: string, target: string): FeedbackRow {
  return {
    repo: { name, path: repoPath },
    candidate: { title: `${slug} 제목`, slug, file: join(repoPath, `${slug}.md`), text: '', values: { 상태: status, 대상: target } as FeedbackRow['candidate']['values'] },
    group: status === '후보' && target !== '이 저장소' ? '판정할 core 후보' : '저장소 몫',
  }
}

async function report(): Promise<Record<string, { items: string[]; failed: boolean }>> {
  const deps: ReportDeps = {
    feedback: () => {
      if (feedback === 'fail') throw new Error('Orca 저장소 목록을 읽지 못했다')
      return feedback
    },
  }
  const got: ReportSection[] = await withGitTop(
    () => repo,
    () => withRun(fake, () => readReport(repo, deps)),
  )
  assert.deepEqual(
    got.map((one) => one.title),
    [...REPORT_TITLES],
  )
  return Object.fromEntries(got.map((one) => [one.title, { items: one.items, failed: one.failed }]))
}

beforeEach(() => {
  repo = real(tempDir('session-report-'))
  process.env.GH = 'gh'
  process.env.GIT_CEILING_DIRECTORIES = dirname(repo)
  delete process.env.ORCH_DIR
  prs = []
  feedback = { rows: [], errors: [], core: { name: 'fos-skills', path: repo } }
})

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

describe('세션 마무리 보고 묶음', () => {
  test('대기 항목 둘, 승인 카드 하나, 개선 후보 하나, 열린 PR 둘이면 묶음마다 항목이 나오고 외부 대기에는 회신 줄만 든다', async () => {
    write(boardFile(), {
      items: [
        {
          id: 'deploy-wait',
          title: '배포 대기 항목',
          status: 'wait',
          details: [
            { text: '1. 구현', done: true },
            { text: '2. [wait: 기획 회신] 정책 확인', done: false },
          ],
        },
        { id: 'plain-wait', title: '그냥 대기 항목', status: 'wait', details: [{ text: '1. [wait] 사용자 결정', done: false }] },
        { id: 'doing-item', title: '진행 중 항목', status: 'doing', details: [{ text: '1. [wait: 외부 회신] 진행 중 항목의 줄', done: false }] },
      ],
    })
    approvals([
      { id: 'approval-1', version: 1, state: 'open', title: 'PR 게시 승인', kind: 'publish' },
      { id: 'approval-0', version: 0, state: 'done', title: '끝난 카드', kind: 'publish' },
    ])
    feedback = {
      rows: [candidate(repo, 'fos-skills', 'better-wrapup', '후보', 'core 스킬'), candidate(repo, 'fos-skills', 'old-one', '채택 #12', 'core 스킬')],
      errors: [],
      core: { name: 'fos-skills', path: repo },
    }
    prs = [pr(12, '두 번째', { mergeStateStatus: 'DIRTY' }), pr(11, '첫 번째')]
    const got = await report()
    assert.deepEqual(got['보드 대기'].items, ['deploy-wait 배포 대기 항목', 'plain-wait 그냥 대기 항목'])
    assert.deepEqual(got['외부 대기'].items, ['deploy-wait 2. [wait: 기획 회신] 정책 확인'])
    assert.deepEqual(got['승인 대기'].items, ['approval-1 PR 게시 승인'])
    assert.deepEqual(got['판정할 개선 후보'].items, ['fos-skills better-wrapup 제목 (better-wrapup)'])
    assert.deepEqual(got['열린 PR'].items, ['#11 첫 번째 (feat/11, 머지 가능)', '#12 두 번째 (feat/12, 충돌)'])
    for (const title of REPORT_TITLES) assert.equal(got[title].failed, false, title)
  })

  test('보드, 승인 파일, 피드백, 열린 PR 이 모두 비었으면 다섯 묶음 모두 빈 목록이고 실패가 없다', async () => {
    const got = await report()
    for (const title of REPORT_TITLES) assert.deepEqual(got[title], { items: [], failed: false }, title)
  })

  test('보드 파일이 깨졌으면 보드 대기와 외부 대기만 확인 실패이고 다른 묶음은 그대로 읽는다', async () => {
    write(boardFile(), '{ 깨진 json')
    approvals([{ id: 'approval-1', version: 1, state: 'open', title: '승인 카드', kind: 'publish' }])
    const got = await report()
    for (const title of ['보드 대기', '외부 대기']) {
      assert.equal(got[title].failed, true, title)
      assert.match(got[title].items[0], /^확인 실패: 보드를 읽지 못했다: /)
    }
    assert.deepEqual(got['승인 대기'], { items: ['approval-1 승인 카드'], failed: false })
  })

  test('gh 가 실패하면 열린 PR 묶음만 확인 실패다', async () => {
    prs = 'fail'
    const got = await report()
    assert.equal(got['열린 PR'].failed, true)
    assert.match(got['열린 PR'].items[0], /^확인 실패: gh pr list 가 실패했다: .*연결 실패/)
    assert.equal(got['보드 대기'].failed, false)
  })

  test('피드백 모으기가 예외를 던지거나 읽지 못한 후보를 알리면 개선 후보 묶음이 확인 실패를 담는다', async () => {
    feedback = 'fail'
    const thrown = await report()
    assert.deepEqual(thrown['판정할 개선 후보'], { items: ['확인 실패: 피드백을 모으지 못했다: Orca 저장소 목록을 읽지 못했다'], failed: true })
    feedback = { rows: [], errors: ['fos-skills\t읽지 못한 후보 형식: x.md'], core: { name: 'fos-skills', path: repo } }
    const partial = await report()
    assert.deepEqual(partial['판정할 개선 후보'], { items: ['확인 실패: fos-skills 읽지 못한 후보 형식: x.md'], failed: true })
  })

  test('core 가 아닌 저장소에서는 그 저장소의 저장소 몫 후보만 판정할 후보로 낸다', async () => {
    const core = join(dirname(repo), 'core-repo')
    feedback = {
      rows: [candidate(core, 'fos-skills', 'core-one', '후보', 'core 스킬'), candidate(repo, 'here', 'core-from-here', '후보', 'core 스킬'), candidate(repo, 'here', 'local-one', '후보', '이 저장소')],
      errors: [],
      core: { name: 'fos-skills', path: core },
    }
    const got = await report()
    assert.deepEqual(got['판정할 개선 후보'].items, ['here local-one 제목 (local-one)'])
  })

  test('큐 대기나 체크 대기만 적힌 대기 항목은 보드 대기에만 나오고 외부 대기에 들지 않는다', async () => {
    write(boardFile(), {
      items: [
        {
          id: 'queue-wait',
          title: '큐 대기 항목',
          status: 'wait',
          details: [
            { text: '1. [wait: 머지 큐] PR 머지', done: false },
            { text: '체크 대기 중인 PR 이 있다', done: false },
          ],
          next: [{ text: 'CI 회신 대기', done: false }],
        },
      ],
    })
    const got = await report()
    assert.deepEqual(got['보드 대기'].items, ['queue-wait 큐 대기 항목'])
    assert.deepEqual(got['외부 대기'].items, [])
  })

  test('열린 PR 이 보드 한도만큼 오면 한도까지만 보였다는 줄을 덧붙인다', async () => {
    prs = Array.from({ length: 30 }, (_, i) => pr(i + 1, `PR ${i + 1}`))
    const got = await report()
    assert.equal(got['열린 PR'].items.length, 31)
    assert.match(got['열린 PR'].items[30], /한도 30개까지만 보였다/)
  })
})
