import assert from 'node:assert/strict'
import { test, beforeEach, afterEach } from 'node:test'
import { join } from 'node:path'
import { tempDir } from '../../../../../modules/testkit/temp.ts'
import { fakeBin, type FakeBin } from '../../../tests/fixtures/fake-bin.ts'
import { deliverNotice, sendNotice, setNoticeOwner } from './run-notice.ts'
import { flushDigest, markStreakSent, RELOAD_HINT, reportNetworkChanges, watchStreak } from './notice-digest.ts'
let repo: string, bin: FakeBin
const saved = { ...process.env }
beforeEach((t) => {
  repo = tempDir('notice-digest-', t)
  process.env.ORCH_DIR = join(repo, '.orch')
  process.env.GIT_CEILING_DIRECTORIES = repo
  bin = fakeBin(repo, 'orca', [{ args: ['send'], stdout: JSON.stringify({ ok: true, result: { message: { id: 'notice' } } }) }])
  process.env.ORCA = bin.path
})
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
})
const bodies = () =>
  bin
    .calls()
    .filter((c) => c.argv.includes('send'))
    .map((c) => c.argv[c.argv.indexOf('--body') + 1])
const kinds = () =>
  bin
    .calls()
    .filter((c) => c.argv.includes('send'))
    .map((c) => c.argv[c.argv.indexOf('--subject') + 1].split(' ')[0])
test('할 일이 있는 kind 는 그 틱에 바로 간다', () => {
  for (const kind of ['CI-FAILED', 'WORKER-STALLED', 'UNANSWERED', 'FINISH-MISSING', 'HEAVY-SLOT-HELD']) sendNotice(kind, null, 'x', 'R', repo)
  assert.deepEqual(kinds(), ['CI-FAILED', 'WORKER-STALLED', 'UNANSWERED', 'FINISH-MISSING', 'HEAVY-SLOT-HELD'])
})
test('안내성 kind 는 주기 전에는 가지 않고 주기에 DIGEST 하나로 묶여 간다', () => {
  for (const kind of ['WATCH-ERROR', 'LEGACY-NOTICE', 'STAGE-STALLED', 'LOOP-RESTARTED']) sendNotice(kind, null, `${kind} 본문`, 'R', repo)
  assert.deepEqual(kinds(), [])
  assert.equal(flushDigest(repo, 'R', 1800), false)
  assert.deepEqual(kinds(), [])
  assert.equal(flushDigest(repo, 'R', 1800, Date.now() + 1801_000), true)
  assert.deepEqual(kinds(), ['DIGEST'])
  const body = bin.calls().at(-1)!.argv[bin.calls().at(-1)!.argv.indexOf('--body') + 1]
  for (const kind of ['WATCH-ERROR', 'LEGACY-NOTICE', 'STAGE-STALLED', 'LOOP-RESTARTED']) assert.match(body, new RegExp(kind))
  assert.equal(flushDigest(repo, 'R', 1800, Date.now() + 9000_000), false, '모을 것이 없으면 보내지 않는다')
  assert.equal(kinds().length, 1)
})
test('DIGEST 전송이 실패하면 쌓아 둔 것을 지우지 않고 다음에 다시 보낸다', () => {
  sendNotice('STAGE-STALLED', null, 'x', 'R', repo)
  bin.setRules([{ args: ['send'], code: 1, stderr: 'offline' }])
  assert.equal(flushDigest(repo, 'R', 1, Date.now() + 5000), false)
  bin.setRules([{ args: ['send'], stdout: JSON.stringify({ ok: true, result: { message: { id: 'n' } } }) }])
  assert.equal(flushDigest(repo, 'R', 1, Date.now() + 5000), true)
})
test('같은 WATCH-ERROR 가 연속 세 번째 틱에 한 번 바로 보내고 풀리면 다시 센다', () => {
  assert.deepEqual(
    [1, 2, 3].map(() => watchStreak(repo, 'q@R', 'offline')),
    [false, false, true],
  )
  markStreakSent(repo, 'q@R')
  assert.equal(watchStreak(repo, 'q@R', 'offline'), false)
  assert.equal(watchStreak(repo, 'q@R', null), false)
  assert.deepEqual(
    [1, 2, 3].map(() => watchStreak(repo, 'q@R', 'offline')),
    [false, false, true],
  )
})
test('한 Run 에 등록된 다른 저장소의 루프가 보낸 같은 알림은 보내지 않는다', (t) => {
  process.env.ORCH_MACHINE_DIR = join(repo, 'machine')
  t.after(() => setNoticeOwner(null))
  setNoticeOwner('/repo/a')
  sendNotice('DECISION-PENDING', null, '같은 결정', 'R')
  setNoticeOwner('/repo/b')
  sendNotice('DECISION-PENDING', null, '같은 결정', 'R')
  assert.equal(kinds().length, 1, '다른 저장소의 루프는 이미 보낸 같은 알림을 건너뛴다')
  setNoticeOwner('/repo/a')
  sendNotice('DECISION-PENDING', null, '같은 결정', 'R')
  sendNotice('DECISION-PENDING', null, '다른 결정', 'R')
  assert.equal(kinds().length, 3, '같은 저장소의 되풀이 억제는 호출한 쪽이 맡고 다른 본문은 보낸다')
})
test('연속 오류의 바로 보내기가 실패하면 다음 틱도 다시 시도하고 성공을 확정한 뒤에는 멈춘다', () => {
  const fires = () => watchStreak(repo, 'q@R', 'offline')
  assert.deepEqual([fires(), fires(), fires()], [false, false, true])
  assert.equal(fires(), true, '전송이 실패해 확정하지 않았으면 다시 낸다')
  markStreakSent(repo, 'q@R')
  assert.equal(fires(), false)
})

test('서로 다른 호스트나 틱 종류의 성공으로 진행 중인 연결 장애를 풀지 않고, 장애와 회복은 DIGEST 로 모은다', () => {
  const report = (tick: 'fast' | 'slow', host: string, failed: boolean) => reportNetworkChanges(repo, 'R', tick, [{ host, failed }])
  const host = 'github.example.com'
  report('slow', host, true)
  report('fast', host, false)
  report('slow', 'github.com', false)
  report('slow', host, true)
  report('slow', host, false)
  report('slow', host, false)
  assert.deepEqual(kinds(), [], '연결 장애와 회복은 코디네이터를 깨우지 않는다')
  assert.equal(flushDigest(repo, 'R', 1, Date.now() + 5000), true)
  const body = bodies().at(-1)!
  assert.deepEqual(
    body
      .split('\n')
      .slice(1)
      .map((line) => line.split(' ').slice(2).join(' ')),
    [`NETWORK-DOWN ${host}`, `NETWORK-UP ${host}`],
  )
})

test('할 일 없는 루프 알림 일곱 종류는 바로 가지 않고 DIGEST 로 모인다', () => {
  const quiet = ['LOOP-UPDATED', 'BOARD-AUTO', 'LAUNCH-WAIT-STARTED', 'LAUNCH-WAIT-LONG', 'LIMIT-CHECK', 'NETWORK-DOWN', 'NETWORK-UP']
  for (const kind of quiet) sendNotice(kind, null, `${kind} 본문`, 'R', repo)
  assert.deepEqual(kinds(), [])
  for (const kind of ['LOOP-UPDATE-FAIL', 'LAUNCH-WAIT-FAILED', 'LAUNCH-WAIT-UNKNOWN']) sendNotice(kind, null, 'x', 'R', repo)
  assert.deepEqual(kinds(), ['LOOP-UPDATE-FAIL', 'LAUNCH-WAIT-FAILED', 'LAUNCH-WAIT-UNKNOWN'], '실패와 결과 모름은 그대로 바로 간다')
  assert.equal(flushDigest(repo, 'R', 1, Date.now() + 5000), true)
  for (const kind of quiet) assert.match(bodies().at(-1)!, new RegExp(` ${kind} ${kind} 본문`))
})

test('루프가 새 설치본으로 다시 떴으면 DIGEST 맨 위 줄이 사람이 칠 /reload-plugins 안내다', () => {
  sendNotice('STAGE-STALLED', null, 'x', 'R', repo)
  sendNotice('LOOP-UPDATED', null, 'repo 루프: 1.0.0 → 2.0.0 으로 다시 떴다', 'R', repo)
  assert.equal(flushDigest(repo, 'R', 1, Date.now() + 5000), true)
  const lines = bodies().at(-1)!.split('\n')
  assert.equal(lines[0], RELOAD_HINT)
  assert.match(lines[0], /\/reload-plugins/)
  assert.equal(lines[1], '2건')
  sendNotice('STAGE-STALLED', null, 'y', 'R', repo)
  assert.equal(flushDigest(repo, 'R', 1, Date.now() + 9000), true)
  assert.equal(bodies().at(-1)!.split('\n')[0], '1건', 'LOOP-UPDATED 가 없는 묶음에는 안내를 붙이지 않는다')
})

test('deliverNotice 는 저장소가 주어진 모음 kind 를 쌓고 성공으로 돌려주며 나머지는 바로 보낸다', () => {
  assert.deepEqual(deliverNotice('R', 'LAUNCH-WAIT-LONG', '대기 30분', null, { repo }), { ok: true, id: 'digest' })
  assert.deepEqual(kinds(), [])
  assert.equal(deliverNotice('R', 'LAUNCH-WAIT-LONG', '저장소 없음').ok, true)
  assert.equal(deliverNotice('R', 'LAUNCH-WAIT-FAILED', '실패', null, { repo }).ok, true)
  assert.deepEqual(kinds(), ['LAUNCH-WAIT-LONG', 'LAUNCH-WAIT-FAILED'])
})
