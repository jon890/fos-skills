import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isTest } from '../scripts/verify_task.ts'

test('spec과 specs 폴더에서는 테스트 이름을 가진 코드만 테스트로 판정한다', () => {
  assert.equal(isTest('scripts/spec/spec-lint.ts'), false)
  assert.equal(isTest('scripts/spec/spec-lint.spec.ts'), true)
  assert.equal(isTest('tools/specs/schema.ts'), false)
  assert.equal(isTest('tools/specs/schema_spec.rb'), true)
})
