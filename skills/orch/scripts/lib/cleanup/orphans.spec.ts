// 끊긴 worker 의 워크트리에 남은 부모 없는 프로세스 찾기(lib/cleanup/orphans.ts)를 본다. docs/features/machine-load/spec.md REQ9.
// 대부분 ps, lsof 출력을 주입하고, 한 사례만 실제로 부모를 잃은 sleep 을 띄워 찾는다. 띄운 sleep 은 자기 PID 로만 끈다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { tempDir } from '../../../../../modules/testkit/temp.ts'
import { orphanNote, orphansAt } from './orphans.ts'
import type { OrphanHost } from './orphans.ts'

function host(ps: string, lsof: string, lsofCode = 0): OrphanHost & { asked: number[][] } {
  const asked: number[][] = []
  return {
    asked,
    ps: () => ({ code: 0, stdout: ps, stderr: '' }),
    lsof: (pids) => {
      asked.push(pids)
      return { code: lsofCode, stdout: lsof, stderr: lsofCode > 1 ? 'boom' : '' }
    },
  }
}

test('부모가 1 인 프로세스만 lsof 로 묻고, 작업 폴더가 워크트리나 그 아래인 것만 고른다', (t) => {
  const dir = realpathSync(tempDir('orphans-', t))
  const ps = [`  10     1 node vitest --watch`, `  11   500 node child-of-agent`, `  12     1 /usr/libexec/daemon`, `  13     1 sleep 999`].join('\n')
  const lsof = [`p10`, `fcwd`, `n${dir}/pkg`, `p12`, `fcwd`, `n/`, `p13`, `fcwd`, `n${dir}-other`].join('\n')
  const h = host(ps, lsof)
  const found = orphansAt(dir, h)
  assert.deepEqual(h.asked, [[10, 12, 13]])
  assert.deepEqual(found, { ok: true, orphans: [{ pid: 10, command: 'node vitest --watch', cwd: `${dir}/pkg` }] })
})

test('lsof 가 1 로 끝나도(그사이 끝난 pid) 찾은 것을 낸다. 부모 없는 프로세스가 없으면 lsof 를 부르지 않는다', (t) => {
  const dir = realpathSync(tempDir('orphans-', t))
  const found = orphansAt(dir, host('  10     1 node x', `p10\nn${dir}`, 1))
  assert.equal(found.ok && found.orphans.length, 1)
  const none = host('  11   500 node y', '')
  assert.deepEqual(orphansAt(dir, none), { ok: true, orphans: [] })
  assert.deepEqual(none.asked, [])
})

test('lsof 가 실패하면 빈 목록이 아니라 조회 실패로 내고, 알림 글에 그 이유의 첫 줄만 적는다', () => {
  const failing: OrphanHost = { ps: () => ({ code: 0, stdout: '  10     1 node x', stderr: '' }), lsof: () => ({ code: 2, stdout: '', stderr: 'boom\nsecond line' }) }
  const found = orphansAt('/nope', failing)
  assert.equal(found.ok, false)
  const note = orphanNote(found)
  assert.match(note, /남은 프로세스 조회 실패: lsof 종료 코드 2: boom$/)
  assert.ok(!note.includes('\n'))
})

test('lsof 가 1 로 끝나고 프로세스 줄 없이 오류만 냈으면(옵션 오류 같은 것) 없음이 아니라 조회 실패다', () => {
  const failing: OrphanHost = { ps: () => ({ code: 0, stdout: '  10     1 node x', stderr: '' }), lsof: () => ({ code: 1, stdout: '', stderr: 'lsof: unknown option' }) }
  assert.deepEqual(orphansAt('/nope', failing), { ok: false, error: 'lsof 종료 코드 1: lsof: unknown option' })
})

test('알림 글은 PID, 명령줄, kill 명령을 적고 남은 프로세스가 없으면 비어 있다', () => {
  assert.equal(orphanNote({ ok: true, orphans: [] }), '')
  const note = orphanNote({
    ok: true,
    orphans: [
      { pid: 42, command: 'node server.js', cwd: '/w' },
      { pid: 43, command: 'x'.repeat(300), cwd: '/w' },
    ],
  })
  assert.match(note, /남은 프로세스 2 개\(부모 없음, 루프는 끄지 않는다\): 42 node server\.js \(끄기: kill 42\); 43 x+… \(끄기: kill 43\)/)
})

test('실제로 부모를 잃은 sleep 을 그 워크트리의 남은 프로세스로 찾고 끄지 않는다', (t) => {
  const dir = join(realpathSync(tempDir('orphans-real-', t)), 'wt')
  mkdirSync(dir)
  // sh 가 sleep 을 백그라운드로 띄우고 바로 끝나 sleep 은 부모를 잃는다
  const started = spawnSync('sh', ['-c', 'sleep 60 >/dev/null 2>&1 & echo $!'], { cwd: dir, encoding: 'utf8' })
  const pid = Number(started.stdout.trim())
  assert.ok(pid > 0, started.stderr)
  t.after(() => {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* 이미 끝났다 */
    }
  })
  const ppid = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()
  const found = orphansAt(dir)
  assert.ok(found.ok, found.ok ? '' : found.error)
  const pids = found.orphans.map((o) => o.pid)
  // macOS 는 launchd(1)가 받는다. 서브리퍼가 받는 환경이면 부모 없는 프로세스로 세지 않아야 한다
  if (ppid === '1') assert.deepEqual(pids, [pid])
  else assert.ok(!pids.includes(pid), `ppid ${ppid}`)
  // 찾기만 하고 끄지 않는다
  process.kill(pid, 0)
})
