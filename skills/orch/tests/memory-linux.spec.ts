// Linux 의 메모리 여유 읽기(lib/machine/memory.ts 의 linuxFreePct)를 /proc 과 cgroup 파일 고정본으로 본다.
// 설계: docs/features/instance-distribution/design.md DECISION14. 장비 비율과 cgroup 상한의 여유 가운데 가장 작은 값을 쓴다.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { linuxFreePct } from '../scripts/lib/machine/memory.ts'

const roots: string[] = []
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

const GIB = 1024 * 1024 * 1024
// 장비 27 GiB 가운데 16 GiB 가 남았다(59%)
const MEMINFO = `MemTotal:       ${27 * 1024 * 1024} kB\nMemFree:         1000000 kB\nMemAvailable:   ${16 * 1024 * 1024} kB\nSwapTotal:             0 kB\n`

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'memory-linux-'))
  roots.push(root)
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), text)
  }
  return root
}

const OWN = 'user.slice/user-1001.slice/session-3.scope'
const group = (path: string, max: string, current: number) => ({ [`sys/fs/cgroup/${path}/memory.max`]: `${max}\n`, [`sys/fs/cgroup/${path}/memory.current`]: `${current}\n` })

test('cgroup 상한이 없으면 장비 전체의 MemAvailable 비율을 쓴다', () => {
  assert.equal(linuxFreePct(fixture({ 'proc/meminfo': MEMINFO })), 59)
  const root = fixture({ 'proc/meminfo': MEMINFO, 'proc/self/cgroup': `0::/${OWN}\n`, ...group(OWN, 'max', 3 * GIB) })
  assert.equal(linuxFreePct(root), 59, '자기 cgroup 의 상한이 max(없음)면 건너뛴다')
})

test('자기 cgroup 의 메모리 상한에 남은 여유가 장비보다 작으면 그 값을 쓴다', () => {
  const root = fixture({ 'proc/meminfo': MEMINFO, 'proc/self/cgroup': `0::/${OWN}\n`, ...group(OWN, String(8 * GIB), 6 * GIB) })
  assert.equal(linuxFreePct(root), 25)
})

test('자기 cgroup 에는 상한이 없고 부모(계정 slice)에 상한이 있으면 부모의 여유를 쓴다', () => {
  const root = fixture({
    'proc/meminfo': MEMINFO, 'proc/self/cgroup': `0::/${OWN}\n`,
    ...group(OWN, 'max', 1 * GIB), ...group('user.slice/user-1001.slice', String(10 * GIB), 9 * GIB), ...group('user.slice', 'max', 12 * GIB),
  })
  assert.equal(linuxFreePct(root), 10)
})

test('cgroup 상한에 여유가 많아도 장비 전체가 부족하면 장비 비율을 쓴다', () => {
  const low = MEMINFO.replace(/MemAvailable:\s+\d+/, `MemAvailable:   ${2 * 1024 * 1024}`)
  const root = fixture({ 'proc/meminfo': low, 'proc/self/cgroup': `0::/${OWN}\n`, ...group(OWN, String(8 * GIB), 1 * GIB) })
  assert.equal(linuxFreePct(root), 7)
})

test('상한을 넘겨 쓴 cgroup 은 여유 0 이고, meminfo 를 읽지 못하면 null 이다', () => {
  const root = fixture({ 'proc/meminfo': MEMINFO, 'proc/self/cgroup': `0::/${OWN}\n`, ...group(OWN, String(4 * GIB), 5 * GIB) })
  assert.equal(linuxFreePct(root), 0)
  assert.equal(linuxFreePct(fixture({ 'proc/self/cgroup': `0::/${OWN}\n` })), null)
  assert.equal(linuxFreePct(fixture({ 'proc/meminfo': 'MemTotal: 100 kB\n' })), null, 'MemAvailable 이 없으면 읽지 못한 것이다')
})

test('cgroup 이 쓴 양에서 비울 수 있는 파일 캐시(inactive_file)를 뺀다', () => {
  // 상한 8 GiB 에 7 GiB 를 썼지만 5 GiB 는 파일 캐시다. 실제로 쓴 것은 2 GiB 라 여유는 75% 이고, 장비 여유(59%)가 더 작다
  const stat = { [`sys/fs/cgroup/${OWN}/memory.stat`]: `anon ${2 * GIB}\ninactive_file ${5 * GIB}\nactive_file 0\n` }
  const root = fixture({ 'proc/meminfo': MEMINFO, 'proc/self/cgroup': `0::/${OWN}\n`, ...group(OWN, String(8 * GIB), 7 * GIB), ...stat })
  assert.equal(linuxFreePct(root), 59)
  const tight = fixture({ 'proc/meminfo': MEMINFO, 'proc/self/cgroup': `0::/${OWN}\n`, ...group(OWN, String(8 * GIB), 7 * GIB), [`sys/fs/cgroup/${OWN}/memory.stat`]: `inactive_file ${1 * GIB}\n` })
  assert.equal(linuxFreePct(tight), 25, '캐시를 빼고도 6 GiB 를 썼으면 여유는 25% 다')
})
