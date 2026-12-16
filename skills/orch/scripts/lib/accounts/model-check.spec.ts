import assert from 'node:assert/strict'
import { fakeCommand, test } from '../../../tests/helpers/command-test.ts'
import { join } from 'node:path'
import { tempDir } from '../../../../../modules/testkit/temp.ts'
import { checkLaunchSettings } from './model-check.ts'

test('한 프로세스에서 모델 목록을 한 번만 조회하고 읽을 수 없는 항목만 건너뛴다', (t) => {
  const dir = tempDir('model-check-', t)
  let calls = 0
  const bin = fakeCommand(join(dir, 'codex'), () => {
    calls += 1
    return { stdout: '{"models":[{"slug":"bad","visibility":"hide"},{"slug":"gpt-6-sol","visibility":"list","supported_reasoning_levels":[{"effort":"low"}]}]}' }
  })
  const previous = process.env.CODEX_BIN
  process.env.CODEX_BIN = bin
  process.env.ORCH_WORKER_CODEX_HOME = ''
  try {
    assert.equal(checkLaunchSettings({ agent: 'codex', model: 'gpt-6-sol', effort: 'low' }).reject, null)
    assert.equal(checkLaunchSettings({ agent: 'codex', model: 'gpt-6-sol', effort: 'high' }).reject?.includes('EFFORT-UNAVAILABLE'), true)
    assert.equal(calls, 1)
  } finally {
    if (previous === undefined) delete process.env.CODEX_BIN
    else process.env.CODEX_BIN = previous
  }
})
