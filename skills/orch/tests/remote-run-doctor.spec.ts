// orch doctor 의 원격 실행 점검(remoteLines)을 본다. 스펙 docs/features/machine-load/spec.md REQ14, REQ17.
// 별칭 풀이(ssh -G)는 대역 함수로 바꾼다. 접속하지 않는다.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { remoteLines } from '../scripts/doctor/orch-doctor.ts'

let repo: string

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'remote-doctor-'))
})

afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
})

test('remote 절이 없거나 틀렸으면 아무것도 내지 않는다', () => {
  assert.deepEqual(remoteLines(repo, {}, () => 'x'), [])
  assert.deepEqual(remoteLines(repo, { remote: { host: '-bad', commands: ['x'] } }, () => 'x'), [])
})

test('별칭이 ssh 설정에 없으면(hostname 이 별칭 그대로) REMOTE-ALIAS-MISSING 을 낸다', () => {
  const lines = remoteLines(repo, { remote: { host: 'homeserver', commands: ['run-tests'] } }, (alias) => alias)
  assert.match(lines[0], /^REMOTE-ALIAS-MISSING homeserver: /)
  assert.ok(lines.some((line) => line.startsWith('REMOTE-READY homeserver(homeserver)')))
})

test('별칭이 풀리면 준비 목록만 내고, node 버전, lockfile 설치, 비밀값 이름, 대상 명령을 담는다', () => {
  writeFileSync(join(repo, 'package-lock.json'), '{}')
  const config = { remote: { host: 'homeserver', commands: ['run-tests\\.ts'], node: '22', secrets: ['GH_TOKEN'], slots: 3 } }
  const lines = remoteLines(repo, config, () => '192.168.0.10')
  assert.equal(lines.some((line) => line.startsWith('REMOTE-ALIAS-MISSING')), false)
  assert.equal(lines[0].startsWith('REMOTE-READY homeserver(192.168.0.10)'), true)
  const text = lines.join('\n')
  assert.match(text, /node: 22 로 시작하는 버전/)
  assert.match(text, /npm ci --ignore-scripts/)
  assert.match(text, /GH_TOKEN 가 원격 환경에 있다/)
  assert.match(text, /대상 명령: run-tests\\\.ts \(when always, 자리 3\)/)
})
