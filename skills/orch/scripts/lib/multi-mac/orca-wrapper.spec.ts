// 두 맥 경계 orca 래퍼(orca-wrapper.ts)의 판정과 진짜 orca 찾기를 같은 프로세스에서 본다.
// 래퍼가 진짜 orca 를 실행하는 것과 셸이 PATH 로 래퍼를 찾는 것은 운영체제 동작이라 보지 않는다. 그 확인은 multi-mac-wrapper.spec.ts 에 남았다.
// PATH 의 orca 자리에는 실행 권한만 준 빈 파일을 둔다. 외부 명령은 tests/fixtures/multi-mac.ts 의 가짜가 답한다.

import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { realOrca, route } from './orca-wrapper.ts'
import { inFixture, makeFixture, otherBundle, type Fixture } from '../../../tests/fixtures/multi-mac.ts'

const GUARD = import.meta.dirname

describe('orca 래퍼 판정', () => {
  let fx: Fixture
  let bin: string
  let pathValue: string
  before(() => {
    fx = makeFixture()
    bin = join(fx.root, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'orca'), '', { mode: 0o755 })
    pathValue = `${GUARD}:${bin}:/usr/bin`
  })
  after(() => rmSync(fx.root, { recursive: true, force: true }))

  function decide(args: string[], extra: NodeJS.ProcessEnv = {}, cwd = fx.repo) {
    const env = { ...fx.env, PATH: pathValue, CLAUDECODE: '1', ...extra }
    return inFixture(fx, env, () => route(args, process.env, cwd))
  }

  test('로컬 호출과 허용한 send 는 PATH 에서 래퍼 뒤의 진짜 orca 로 넘긴다', () => {
    assert.deepEqual(decide(['terminal', 'list', '--json']), { bin: join(bin, 'orca') })
    assert.deepEqual(decide(['orchestration', 'send', '--on', 'peer-mac', '--to', 'term_peer', '--body', 'hello']), { bin: join(bin, 'orca') })
  })

  test('상대 맥 조회와 판별하지 못한 에이전트의 호출은 진짜 orca 로 넘기지 않고 126 으로 끝낸다', () => {
    for (const [args, extra] of [
      [['terminal', 'list', '--environment', 'peer-mac'], {}],
      [['search', 'x', '--on', 'peer-mac'], {}],
      [['terminal', 'list'], { ORCA_ENVIRONMENT: 'peer-mac' }],
      [['orchestration', 'send', '--on', 'peer-mac', '--to', 'term_peer', '--body', 'b'], { CLAUDECODE: undefined }],
      [['orchestration', 'send', '--on', 'peer-mac', '--to', 'term_peer', '--body-file', '/etc/hosts'], {}],
    ] as Array<[string[], NodeJS.ProcessEnv]>) {
      const r = decide(args, extra)
      assert.ok('code' in r && r.code === 126, args.join(' '))
      assert.match('message' in r ? r.message : '', /orch 두 맥 경계/)
    }
  })

  test('원격 지정 없는 reply 는 다른 맥 메일이면 막고 같은 맥 worker 메일이면 진짜 orca 로 넘긴다', () => {
    fx.inbox = [
      { id: 'msg_local', from: 'term_worker' },
      { id: 'msg_remote', from: 'term_far on peer-device' },
    ]
    try {
      assert.deepEqual(decide(['orchestration', 'reply', '--id', 'msg_local', '--body', 'b']), { bin: join(bin, 'orca') })
      const remote = decide(['orchestration', 'reply', '--id', 'msg_remote', '--body', 'b'])
      assert.ok('code' in remote && remote.code === 126)
      assert.match(remote.message, /orca orchestration send --on peer-mac --to term_peer/)
    } finally {
      fx.inbox = null
    }
  })

  test('세션 저장소가 허용 목록 밖이면 하위 스크립트가 허용 저장소로 옮겨 가 보내도 막는다', () => {
    const r = decide(['orchestration', 'send', '--on', 'peer-mac', '--to', 'term_peer', '--body', 'b'], { ORCH_SESSION_CWD: fx.outside })
    assert.ok('code' in r && r.code === 126)
    assert.match(r.message, /acme-corp\/internal/)
  })

  test('PATH 에 래퍼 말고 orca 가 없으면 127 로 끝낸다', () => {
    const r = decide(['terminal', 'list'], { PATH: `${GUARD}:/nowhere` })
    assert.deepEqual(r, { code: 127, message: 'orch 두 맥 경계: PATH 에서 래퍼가 아닌 진짜 orca 를 찾지 못했다' })
  })

  test('PATH 에 다른 버전의 래퍼가 함께 있어도 서로를 부르지 않고 진짜 orca 로 간다', () => {
    const other = otherBundle(fx.root, '0.1.0')
    assert.equal(realOrca(`${other}:${pathValue}`), join(bin, 'orca'))
    assert.deepEqual(decide(['terminal', 'list'], { PATH: `${other}:${pathValue}` }), { bin: join(bin, 'orca') })
  })
})
