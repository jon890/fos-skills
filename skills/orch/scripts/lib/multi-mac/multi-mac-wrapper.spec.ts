// 두 맥 경계에서 셸이 맡는 부분만 실제 프로세스로 본다. 이 파일은 프로세스 허용 목록에 남는다.
//   - 하위 스크립트의 `orca` 가 PATH 앞의 래퍼 shim(scripts/lib/multi-mac/orca)으로 가서 판정을 거친다
//   - 세션 시작 hook(hooks/multi-mac-env.ts)이 적은 줄을 sh 와 bash 가 읽으면 PATH 에서 옛 래퍼 폴더가 빠진다
// 래퍼의 판정과 진짜 orca 찾기는 orca-wrapper.spec.ts, 설치 점검은 multi-mac-check.spec.ts 가 같은 프로세스에서 본다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { writeEnvFile } from '../../../hooks/multi-mac-env.ts'
import { makeFixture, type Fixture } from '../../../tests/fixtures/multi-mac.ts'

const GUARD = import.meta.dirname

describe('orca 래퍼와 세션 시작 hook 의 셸 동작', () => {
  let fx: Fixture
  before(() => {
    fx = makeFixture()
  })
  after(() => rmSync(fx.root, { recursive: true, force: true }))

  test('하위 스크립트가 부른 orca 도 PATH 앞의 래퍼를 거쳐 같은 판정을 받는다', () => {
    const bin = join(fx.root, 'bin')
    mkdirSync(bin)
    const log = join(fx.root, 'orca.log')
    writeFileSync(join(bin, 'orca'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexit 7\n`)
    chmodSync(join(bin, 'orca'), 0o755)
    const done = spawnSync('sh', ['-c', 'orca terminal list --on peer-mac; echo "exit=$?"; orca terminal list --json; echo "exit=$?"'], {
      cwd: fx.repo,
      env: { ...fx.env, PATH: `${GUARD}:${bin}:${process.env.PATH}`, CLAUDECODE: '1' },
      encoding: 'utf8',
    })
    assert.match(done.stdout, /exit=126\nexit=7/, done.stderr)
    assert.match(done.stderr, /orch 두 맥 경계/)
    assert.equal(existsSync(log), true, '로컬 호출은 진짜 orca 로 넘긴다')
  })

  test('세션 시작 hook 이 적은 줄은 PATH 에 남은 다른 버전의 래퍼 폴더를 모두 빼고 지금 버전 하나만 맨 앞에 둔다', () => {
    const envFile = join(fx.root, 'claude-env-stale')
    writeEnvFile(JSON.stringify({ hook_event_name: 'SessionStart', cwd: fx.repo }), envFile)
    const stale = '/cache/0.206.0/skills/orch/scripts/lib/multi-mac:/cache/0.197.1/skills/orch/scripts/lib/multi-mac/'
    for (const shell of ['sh', 'bash']) {
      const sourced = spawnSync(shell, ['-c', `. '${envFile}'; printf '%s' "$PATH"`], { env: { PATH: `${stale}:/usr/bin:/a b:/bin` }, encoding: 'utf8' })
      assert.equal(sourced.stdout, `${GUARD}:/usr/bin:/a b:/bin`, shell)
    }
  })

  test('세션 시작 hook 은 래퍼 폴더를 PATH 앞에, 세션 디렉터리를 ORCH_SESSION_CWD 로 적는다', () => {
    const envFile = join(fx.root, 'claude-env')
    writeEnvFile(JSON.stringify({ hook_event_name: 'SessionStart', cwd: fx.repo }), envFile)
    const sourced = spawnSync('sh', ['-c', `. '${envFile}'; . '${envFile}'; printf '%s|%s' "$PATH" "$ORCH_SESSION_CWD"`], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
    assert.equal(sourced.stdout, `${GUARD}:/usr/bin:/bin|${fx.repo}`)
  })
})
