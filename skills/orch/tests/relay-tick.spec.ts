// 상주 루프의 질문 전달 틱(lib/distribute.ts 의 relaySyncTick)이 받음 없는 질문과 답을 다시 보내고, 그 뒤 한 번 알리며,
// 주소 변경과 GitHub 에 닿지 않는 틱에도 질문 전달을 이어 가는지 본다. 시계는 틱의 지금 시각 인자로 바꾼다.
// 스펙: docs/features/instance-distribution/spec.md 의 REQ20(다시 보내기), REQ23(무응답 표시), REQ24(루프에서 도는 자리).
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { byEnvironment, notifyAddress, ok, syncA, syncB } from './handoff-world.ts'
import { ask, board, idOf, relay, relays, relayTick, relayWorld, subjects } from './relay-world.ts'

// 주 Run 에 알린 줄(notices)과 loop.log 에만 남는 줄(RELAY-RESENT 같은)을 함께 본다. 알림 줄은 log 에도 있다
const kinds = (tick: { log: string[] }) => tick.log
const told = (tick: { notices: Array<{ kind: string; text: string }> }) => tick.notices.map((n) => `${n.kind} ${n.text}`)

describe('질문 전달의 다시 보내기', () => {
  test('받음 없이 30분이면 질문을 다시 보내고, 다시 30분이면 보드 단계를 무응답으로 바꿔 한 번 알린다', () => {
    const w = relayWorld()
    ok(board(w.b, 'step-add', 'issue-7', '구현'))
    const id = idOf(ask(w).stdout)
    assert.deepEqual(kinds(relayTick(w.b, 'run_b', 29)).filter((k) => k.startsWith('RELAY-')), [])
    assert.ok(kinds(relayTick(w.b, 'run_b', 31)).includes(`RELAY-RESENT ${id} 질문`))
    assert.equal(subjects(w, '[orch 질문] ').length, 2)
    const unreachable = kinds(relayTick(w.b, 'run_b', 62))
    assert.ok(unreachable.some((k) => k.startsWith(`RELAY-UNREACHABLE ${id} issue-7 `)), unreachable.join('\n'))
    assert.match((JSON.parse(board(w.b, 'steps', 'issue-7').stdout) as Array<{ text: string }>)[0].text, /\[wait: 맥이 응답하지 않아 답을 기다린다\]/)
    assert.deepEqual(kinds(relayTick(w.b, 'run_b', 120)).filter((k) => k.startsWith('RELAY-UNREACHABLE')), [], '한 번만 알린다')
    // 늦게라도 맥이 받으면 기다림 표시를 질문 대기로 되돌린다
    ok(syncA(w))
    ok(syncB(w))
    assert.match((JSON.parse(board(w.b, 'steps', 'issue-7').stdout) as Array<{ text: string }>)[0].text, /\[wait: 맥에 질문을 전하고 답을 기다린다\]/)
    assert.equal(relays(w.b)[0].unreachableAt, undefined)
  })

  test('맥이 보낸 답에 받음이 없으면 30분 뒤 다시 보내고, 그 뒤 RELAY-UNACKED 로 한 번 알린다', () => {
    const w = relayWorld()
    const id = idOf(ask(w).stdout)
    ok(syncA(w))
    ok(relay(w.a, 'answer', id, '--answer', '1시간'))
    assert.ok(kinds(relayTick(w.a, 'run_a', 31)).includes(`RELAY-RESENT ${id} 답`))
    assert.equal(subjects(w, '[orch 답] ').length, 2)
    assert.ok(kinds(relayTick(w.a, 'run_a', 62)).includes(`RELAY-UNACKED ${id} 답`))
  })

  test('보내지 못한 질문은 다음 틱에 바로 다시 보낸다', () => {
    const w = relayWorld()
    const failed = relay({ ...w.b, env: { ...w.b.env, FAKE_ORCA_FAIL: '1' } }, 'ask', 'issue-7', '--kind', 'confirm', '--question', '스펙을 확인해 달라: https://github.com/jon890/fos-skills/blob/feat/x/docs/spec.md')
    ok(failed)
    const id = /^RELAY-WAIT (\S+) 질문을 보내지 못했다/m.exec(failed.stdout)?.[1]
    assert.ok(id, failed.stdout)
    assert.equal(relays(w.b)[0].resendDue, true)
    assert.ok(kinds(relayTick(w.b, 'run_b', 1)).includes(`RELAY-RESENT ${id} 질문`))
    assert.equal(subjects(w, '[orch 질문] ').length, 1)
    assert.equal(relays(w.b)[0].resendDue, undefined)
  })

  test('맥의 주소가 바뀌면 받음을 받지 못한 질문을 새 주소로 바로 다시 보낸다', () => {
    const w = relayWorld()
    byEnvironment(w)
    const id = idOf(ask(w).stdout)
    ok(notifyAddress(w.a, 'term_a_new', { FAKE_ORCA_SELF: 'term_a_new' }))
    ok(syncB(w))
    assert.equal(relays(w.b)[0].resendDue, true)
    assert.ok(kinds(relayTick(w.b, 'run_b', 1)).includes(`RELAY-RESENT ${id} 질문`))
    assert.equal(subjects(w, '[orch 질문] ').at(-1)!.target, 'term_a_new')
  })
})

describe('루프에서 도는 자리', () => {
  test('GitHub 에 닿지 않는 틱에도 질문 전달 메시지는 처리하고 인계 메시지는 미룬다', () => {
    const w = relayWorld()
    const id = idOf(ask(w).stdout)
    const tick = relayTick(w.a, 'run_a', 1, { offline: true })
    assert.ok(told(tick).some((k) => k.startsWith(`RELAY-QUESTION ${id} mac-b `)), kinds(tick).join('\n'))
    assert.ok(tick.log.includes('HANDOFF-SYNC 1'))
  })

  test('분배를 켜지 않은 저장소도 질문 기록이 있으면 돌고, 주 Run 이 바뀌면 답하지 않은 질문을 다시 알린다', () => {
    const w = relayWorld()
    const id = idOf(ask(w).stdout)
    const first = told(relayTick(w.a, 'run_a', 1))
    assert.equal(first.filter((k) => k.startsWith(`RELAY-QUESTION ${id} `)).length, 1, '받으며 한 번만 알린다')
    assert.deepEqual(told(relayTick(w.a, 'run_a', 2)).filter((k) => k.startsWith('RELAY-QUESTION')), [], '같은 Run 에는 다시 알리지 않는다')
    const moved = told(relayTick(w.a, 'run_a2', 3))
    assert.equal(moved.filter((k) => k.startsWith(`RELAY-QUESTION ${id} `)).length, 1)
    assert.equal(relays(w.a)[0].run, 'run_a2', '카드를 지금 주 Run 으로 옮긴다')
  })

  test('질문 기록도 인계도 없는 저장소는 받은편지함을 읽지 않는다', () => {
    const w = relayWorld()
    const tick = relayTick({ ...w.a, repo: w.root }, 'run_a', 1)
    assert.deepEqual(tick, { notices: [], log: [] })
  })
})
