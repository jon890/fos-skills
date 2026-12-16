import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { tempDir } from '../../../../modules/testkit/temp.ts'
import { callMain } from './in-process.ts'

test('현재 환경 객체를 그대로 넘겨도 호출 안에서 환경 변수를 읽고 호출 뒤 환경이 복구된다', async (t) => {
  const cwd = tempDir('call-main-', t)
  const script = join(cwd, 'print-env.ts')
  writeFileSync(script, 'export function main() { process.stdout.write(process.env.CALL_MAIN_TEST_VALUE ?? ""); delete process.env.CALL_MAIN_TEST_VALUE; return 0 }\n')
  const previous = process.env.CALL_MAIN_TEST_VALUE
  process.env.CALL_MAIN_TEST_VALUE = '남아 있는 환경'
  t.after(() => {
    if (previous === undefined) delete process.env.CALL_MAIN_TEST_VALUE
    else process.env.CALL_MAIN_TEST_VALUE = previous
  })

  const result = await callMain(script, [], { env: process.env, cwd })

  assert.deepEqual(result, { status: 0, stdout: '남아 있는 환경', stderr: '' })
  assert.equal(process.env.CALL_MAIN_TEST_VALUE, '남아 있는 환경')
})
