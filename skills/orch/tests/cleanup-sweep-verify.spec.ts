// cleanup-sweep.ts 테스트 가운데 검증 하위 에이전트가 `orch worktree verify-add` 로 만든 워크트리의 정리를 본다.
// 스펙: docs/features/verify-worktree/spec.md 의 REQ3, REQ4. 가짜 실행 파일과 공통 도우미는 fixtures/cleanup-sweep.ts 가 소유한다.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { exists, fx, git, gone, has, lacks, runSweep } from './fixtures/cleanup-sweep.ts'
import { recordLaunch } from '../scripts/lib/launched.ts'
import { VERIFY_TTL_MS, readVerifyRecord, verifyPath, writeVerifyRecord } from '../scripts/worktree/verify-records.ts'

const HOUR = 60 * 60 * 1000

// 검증 워크트리를 만든다. ageMs 가 있으면 그만큼 전에 만든 기록을 남긴다. null 이면 기록 없이 만든다(옛 워크트리)
function verifyWorktree(name: string, ageMs: number | null): string {
  const path = verifyPath(fx.repo, name)
  git('-C', fx.repo, 'worktree', 'add', '-q', '--detach', path, 'origin/main')
  if (ageMs !== null) {
    const sha = git('-C', path, 'rev-parse', 'HEAD')
    writeVerifyRecord(fx.repo, { name, path, sha, at: new Date(Date.now() - ageMs).toISOString(), session: 'sess-1' })
  }
  return path
}

describe('기록한 검증 워크트리', () => {
  test('기록이 있고 6시간이 지났고 쓰는 프로세스가 없으면 워크트리와 기록을 지운다', () => {
    const path = verifyWorktree('old', VERIFY_TTL_MS + HOUR)
    const out = runSweep(['--apply'])
    gone(path, out)
    has(out, `검증 워크트리 삭제 ${path}`)
    assert.equal(readVerifyRecord(fx.repo, 'old'), null, '기록도 지워야 한다')
  })

  test('설치한 의존성이나 빌드 산출물이 있어도 지운다', () => {
    const path = verifyWorktree('built', VERIFY_TTL_MS + HOUR)
    writeFileSync(join(path, 'build-output.txt'), 'x')
    const out = runSweep(['--apply'])
    gone(path, out)
  })

  test('dry-run 은 지울 것만 내고 남긴다', () => {
    const path = verifyWorktree('dry', VERIFY_TTL_MS + HOUR)
    const out = runSweep()
    exists(path, out)
    has(out, `검증 워크트리를 지울 것 ${path}`)
    assert.ok(readVerifyRecord(fx.repo, 'dry'))
  })

  test('6시간이 지나지 않았으면 남긴다', () => {
    const path = verifyWorktree('fresh', HOUR)
    const out = runSweep(['--apply'])
    exists(path, out)
    has(out, `남김 검증 워크트리 ${path}`)
    has(out, '6시간이 지나지 않았다')
    assert.ok(readVerifyRecord(fx.repo, 'fresh'))
  })

  test('그 경로의 하위 폴더를 작업 폴더로 쓰는 프로세스가 있으면 남긴다', () => {
    const path = verifyWorktree('held', VERIFY_TTL_MS + HOUR)
    const sub = join(path, 'packages', 'a')
    mkdirSync(sub, { recursive: true })
    fx.held = [sub]
    const out = runSweep(['--apply'])
    exists(path, out)
    has(out, '그 경로를 쓰는 프로세스 1 개')
  })

  test('--run 으로 돌린 정리에서도 worker 행 없이 지운다', () => {
    const path = verifyWorktree('run', VERIFY_TTL_MS + HOUR)
    const out = runSweep(['--run', 'run_x', '--apply'])
    gone(path, out)
    lacks(out, `건너뜀 ${path}: 이 Run 의 워크트리가 아니다`)
  })

  test('같은 경로에 띄우기 기록(PR 전 검증 worker)이 있으면 기록으로 지우지 않는다', () => {
    const path = verifyWorktree('worker', VERIFY_TTL_MS + HOUR)
    writeFileSync(join(path, 'work.txt'), 'x')
    recordLaunch(fx.repo, { dispatch: 'ctx_v', terminal: null, worktree: path, run: null, spec: null })
    const out = runSweep(['--apply'])
    exists(path, out)
    lacks(out, `검증 워크트리 삭제 ${path}`)
    lacks(out, `옛 검증 워크트리 ${path}`)
  })

  test('워크트리가 사라진 기록은 지운다', () => {
    const path = verifyWorktree('vanished', HOUR)
    git('-C', fx.repo, 'worktree', 'remove', '--force', path)
    const out = runSweep(['--apply'])
    has(out, '검증 워크트리 기록 정리 vanished')
    assert.equal(readVerifyRecord(fx.repo, 'vanished'), null)
  })
})

describe('기록 없는 옛 검증 워크트리', () => {
  test('경로를 알리고 디스크에 남긴다', () => {
    const path = verifyWorktree('legacy', null)
    const out = runSweep(['--apply'])
    exists(path, out)
    has(out, `옛 검증 워크트리 ${path}`)
  })

  test('--run 으로 돌린 정리에서도 알린다', () => {
    const path = verifyWorktree('legacy-run', null)
    const out = runSweep(['--run', 'run_x', '--apply'])
    exists(path, out)
    has(out, `옛 검증 워크트리 ${path}`)
  })

  test('verify- 로 시작하지 않는 저장소 안 detached 워크트리는 옛 검증 워크트리로 알리지 않는다', () => {
    const path = join(fx.repo, 'worktrees', 'repo', 'tmp-check')
    git('-C', fx.repo, 'worktree', 'add', '-q', '--detach', path, 'origin/main')
    const out = runSweep(['--apply'])
    exists(path, out)
    lacks(out, '옛 검증 워크트리')
    assert.ok(existsSync(path))
  })
})
