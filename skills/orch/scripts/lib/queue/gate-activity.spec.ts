import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '../../../tests/helpers/repo-path-test.ts'
import { readGateActivity, recordGateWait } from './gate-activity.ts'
import { nap } from '../../queue/steps/runtime.ts'

test('Gate는 검사 사이에만 대기를 읽을 수 있고 다른 프로세스로 바뀐 PID는 무시한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gate-activity-'))
  try {
    const waiting = nap({ script: '', here: '', sleepScale: 1, recordWait: () => recordGateWait(root, '34', 'term_worker') }, 0.03)
    assert.deepEqual(readGateActivity(root), ['term_worker'])
    assert.deepEqual(
      readGateActivity(root, () => 'recycled'),
      [],
    )
    await waiting
    assert.deepEqual(readGateActivity(root), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
