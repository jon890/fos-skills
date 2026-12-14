// 두 맥 경계의 PreToolUse 훅(hooks/block-cross-mac.ts)을 실제 프로세스로 부른다.
// 합성 머신 정책과 임시 git 저장소를 쓰고, 원격 Orca 에는 닿지 않는다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { makeFixture, type Fixture } from '../tests/fixtures/multi-mac.ts'

const HOOK = fileURLToPath(new URL('./block-cross-mac.ts', import.meta.url))
const HOOKS_JSON = fileURLToPath(new URL('./hooks.json', import.meta.url))

describe('block-cross-mac 훅', () => {
  let fx: Fixture
  before(() => {
    fx = makeFixture()
  })
  after(() => rmSync(fx.root, { recursive: true, force: true }))

  function decide(command: string, cwd = fx.repo, env = fx.env): { decision: string; reason: string } {
    const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', HOOK], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }),
      encoding: 'utf8',
      env,
    })
    assert.equal(done.status, 0, done.stderr)
    if (!done.stdout.trim()) return { decision: 'pass', reason: '' }
    const out = JSON.parse(done.stdout).hookSpecificOutput
    return { decision: out.permissionDecision, reason: out.permissionDecisionReason }
  }

  test('허용한 저장소의 세션에서 등록한 상대로 보내는 send 는 통과한다', () => {
    assert.equal(decide('orca orchestration send --on peer-mac --to term_peer --subject s --body b').decision, 'pass')
  })

  test('상대 맥의 조회, 원격 셸, 미등록 수신처는 막는다', () => {
    for (const command of [
      'orca terminal list --environment peer-mac --json',
      'orca terminal read --terminal term_x --on peer-mac',
      'orca search foo --on peer-mac',
      'ssh me@100.64.0.9 ls',
      'orca orchestration send --on peer-mac --to term_other --body b',
    ]) {
      assert.equal(decide(command).decision, 'deny', command)
    }
  })

  test('허용 목록 밖 저장소의 세션에서 보내는 교차 맥 send 는 막는다', () => {
    const r = decide('orca orchestration send --on peer-mac --to term_peer --body b', fx.outside)
    assert.equal(r.decision, 'deny')
    assert.match(r.reason, /acme-corp\/internal/)
  })

  test('머신 정책이 없으면 교차 맥 호출은 모두 막고 로컬 호출은 통과한다', () => {
    const env = { ...fx.env, ORCH_MULTI_MAC_POLICY: join(fx.root, 'none.json') }
    assert.equal(decide('orca orchestration send --on peer-mac --to term_peer --body b', fx.repo, env).decision, 'deny')
    assert.equal(decide('orca terminal list --environment anything', fx.repo, env).decision, 'deny')
    assert.equal(decide('orca terminal list --json', fx.repo, env).decision, 'pass')
  })

  test('원격 지정 없는 reply 는 받은편지함의 보낸 쪽이 다른 맥이면 막고 같은 맥이면 통과한다', () => {
    const fake = join(fx.root, 'inbox-orca')
    const inbox = JSON.stringify({
      ok: true,
      result: {
        messages: [
          { id: 'msg_local', from: 'term_worker' },
          { id: 'msg_remote', from: 'term_far on peer-device' },
        ],
      },
    })
    writeFileSync(fake, `#!/bin/sh\nprintf '%s' '${inbox}'\n`, { mode: 0o755 })
    const env = { ...fx.env, ORCA: fake }
    assert.equal(decide('orca orchestration reply --id msg_local --body 그렇게 한다', fx.repo, env).decision, 'pass')
    const blocked = decide('orca orchestration reply --id msg_remote --body 회사자료', fx.repo, env)
    assert.equal(blocked.decision, 'deny')
    assert.match(blocked.reason, /orca orchestration send --on peer-mac --to term_peer/)
    const noPolicy = { ...env, ORCH_MULTI_MAC_POLICY: join(fx.root, 'none.json') }
    assert.equal(decide('orca orchestration reply --id msg_remote --body b', fx.repo, noPolicy).decision, 'pass')
  })

  test('리다이렉트 대상의 변수는 원격 지정이 아니라 통과한다', () => {
    assert.equal(decide('orca terminal list --json > $W/terms.json').decision, 'pass')
    assert.equal(decide('orca terminal list --json > /tmp/terms.json').decision, 'pass')
    assert.equal(decide('orca terminal list --json &> $W/terms.json').decision, 'pass')
  })

  test('옵션 값의 변수로 적은 원격 지정은 막는다', () => {
    const blocked = decide('orca terminal list --environment $X')
    assert.equal(blocked.decision, 'deny')
    assert.equal(decide('orca terminal list --environment $X > $W/terms.json').decision, 'deny')
  })

  test('경로 중간의 따옴표 안 공백 뒤 원격 옵션은 막는다', () => {
    assert.equal(decide('orca terminal list &>/tmp/"my log" --on peer-mac').decision, 'deny')
    assert.equal(decide('orca terminal list --json &>/tmp/"my log"').decision, 'pass')
    assert.equal(decide("orca terminal list &>$W$'a\\' b' --on peer-mac").decision, 'deny')
  })

  test('상대 이름이 든 문서 쓰기는 막지 않는다', () => {
    const command = "cat > docs/note.md <<'EOF'\n`orca terminal list --on peer-mac` 와 `ssh 100.64.0.9` 는 막힌다\nEOF"
    assert.equal(decide(command).decision, 'pass')
  })

  test('Bash 가 아닌 도구와 읽지 못한 입력은 통과한다', () => {
    const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', HOOK], { input: 'not json', encoding: 'utf8', env: fx.env })
    assert.equal(done.status, 0)
    assert.equal(done.stdout, '')
  })

  test('hooks.json 의 PreToolUse(Bash) 와 SessionStart 에 등록돼 있다', () => {
    const data = JSON.parse(readFileSync(HOOKS_JSON, 'utf8'))
    const bash = data.hooks.PreToolUse.find((g: { matcher: string }) => g.matcher === 'Bash')
    assert.ok(bash.hooks.some((h: { command: string }) => h.command.includes('skills/orch/hooks/block-cross-mac.ts')))
    assert.ok(
      data.hooks.SessionStart.some(
        (g: { matcher?: string; hooks: Array<{ command: string }> }) => g.matcher === undefined && g.hooks.some((h) => h.command.includes('skills/orch/hooks/multi-mac-env.ts')),
      ),
    )
  })
})
