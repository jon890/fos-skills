// worker 를 띄우기 전의 맡음 확인(worker/launch-worker.ts 의 claimStartRefusal, lib/claims.ts 의 startCheck)을 대역 gh 로 본다.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { claimBody } from '../scripts/lib/claims.ts'
import { writeRecord } from '../scripts/lib/handoff-records.ts'
import { claimStartRefusal } from '../scripts/worker/launch-worker.ts'
import { claimFixture, claimMarker, ISSUE, ME, PEER } from './claims-fake-gh.ts'

const roots: string[] = []
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

// 판정은 이 프로세스에서 돌아 환경 변수를 잠시 바꾼다
function refusal(...args: Parameters<typeof claimFixture>): { reason: string | null; repo: string } {
  const e = claimFixture(...args)
  roots.push(e.root)
  const saved = { ...process.env }
  Object.assign(process.env, e.env)
  for (const key of Object.keys(process.env)) if (!(key in e.env)) delete process.env[key]
  try {
    return { reason: claimStartRefusal(e.repo, 'feat-a'), repo: e.repo }
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, saved)
  }
}

describe('worker 시작 전 맡음 확인', () => {
  test('이 맥이 맡은 이슈면 시작한다', () => {
    assert.equal(refusal([claimMarker('jon890', ME)]).reason, null)
  })

  test('이슈를 연결하지 않은 항목은 확인 없이 시작한다', () => {
    assert.equal(refusal([], {}, { issue: undefined }).reason, null)
    assert.equal(refusal([], {}, null).reason, null, '보드에 항목이 없어도 지금처럼 시작한다')
  })

  test('상대 맥이 맡은 이슈면 시작하지 않고 맡은 쪽을 알린다', () => {
    const { reason } = refusal([claimMarker('jon890', PEER)])
    assert.match(reason ?? '', /맡지 않았다\(맡음: jon890 \/ 회사 맥\)/)
  })

  test('맡은 쪽이 없으면 맡겠다고 알린 뒤 시작하라고 안내한다', () => {
    assert.match(refusal().reason ?? '', /orch board claim feat-a/)
  })

  test('넘기는 중이면 시작하지 않는다', () => {
    const handoff = { login: 'jon890', body: claimBody({ kind: 'handoff', mac: ME.id, name: ME.name, to: PEER.id, toName: PEER.name, handoff: 'ho-20261206000000-abcd' }, 'jon890') }
    assert.match(refusal([claimMarker('jon890', ME), handoff]).reason ?? '', /넘기는 중/)
  })

  test('이슈 조회에 실패하면 시작하지 않는다', () => {
    assert.match(refusal([claimMarker('jon890', ME)], { fail: ['/comments'] }).reason ?? '', /확인하지 못해 시작하지 않는다/)
  })

  test('끝나지 않은 인계 기록이 있으면 이 맥이 맡았어도 보류한다', () => {
    const e = claimFixture([claimMarker('jon890', ME)])
    roots.push(e.root)
    writeRecord(e.repo, { version: 1, id: 'ho-20261206000000-abcd', role: 'receive', state: 'claimed', issue: ISSUE, item: 'feat-a', peer: { id: PEER.id, environment: 'peer-mac', coordinator: 'term_peer' }, branch: 'feat/x', commit: 'a'.repeat(40), summary: '요약', messages: [], updatedAt: '' })
    const saved = { ...process.env }
    Object.assign(process.env, e.env)
    delete process.env.ORCH_DIR
    try {
      assert.match(claimStartRefusal(e.repo, 'feat-a') ?? '', /인계\(ho-20261206000000-abcd\)가 끝나지 않아/)
    } finally {
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, saved)
    }
  })
})
