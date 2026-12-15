// plan_copy 의 명령 경계 테스트. 임시 폴더의 계획을 다른 이름으로 복사하거나 옮기고 index.json 의 name 이 폴더 이름과 맞는지 본다.

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { PLAN_COPY, run, tempDir, write } from './fixtures.ts'

function plan(dir: string, name: string): string {
  write(join(dir, 'index.json'), `${JSON.stringify({ name, description: '설명', phases: [{ phase: 1 }], total_phases: 1 }, null, 2)}\n`)
  write(join(dir, 'phase-1.md'), '# phase 1\n')
  return dir
}

const nameOf = (dir: string) => JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')).name

test('데이터 폴더의 계획을 다른 이름의 tasks 폴더로 복사하면 index.json name 이 새 폴더 이름이 된다', () => {
  const root = tempDir('plan-copy-')
  const source = plan(join(root, 'data', 'plan', 'store-adapter'), 'store-adapter')
  const dest = join(root, 'repo', 'docs', 'features', 'board-store', 'tasks', 'board-store-pr1')
  const done = run(PLAN_COPY, { args: [source, dest] })
  assert.equal(done.code, 0, done.stderr)
  assert.equal(nameOf(dest), 'board-store-pr1')
  assert.equal(readFileSync(join(dest, 'phase-1.md'), 'utf8'), '# phase 1\n')
  // 다른 값은 그대로 두고 원본도 남긴다
  assert.equal(JSON.parse(readFileSync(join(dest, 'index.json'), 'utf8')).total_phases, 1)
  assert.equal(nameOf(source), 'store-adapter')
  assert.match(done.stdout, /"store-adapter" -> board-store-pr1/)
})

test('--move 로 옮기면 원본 계획 폴더를 지운다', () => {
  const root = tempDir('plan-copy-')
  const source = plan(join(root, 'a'), 'a')
  const dest = join(root, 'b')
  assert.equal(run(PLAN_COPY, { args: [source, dest, '--move'] }).code, 0)
  assert.equal(existsSync(source), false)
  assert.equal(nameOf(dest), 'b')
})

test('이미 옮긴 계획은 --rename 으로 name 만 폴더 이름에 맞춘다', () => {
  const root = tempDir('plan-copy-')
  const dir = plan(join(root, 'board-store-pr1'), 'store-adapter')
  const done = run(PLAN_COPY, { args: ['--rename', dir] })
  assert.equal(done.code, 0, done.stderr)
  assert.equal(nameOf(dir), 'board-store-pr1')
  const again = run(PLAN_COPY, { args: ['--rename', dir] })
  assert.match(again.stdout, /그대로/)
})

test('새 폴더가 이미 있거나 원본이 계획 폴더가 아니면 덮지 않고 1 로 끝난다', () => {
  const root = tempDir('plan-copy-')
  const source = plan(join(root, 'a'), 'a')
  const taken = plan(join(root, 'b'), 'b')
  const refused = run(PLAN_COPY, { args: [source, taken] })
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, /이미 있다/)
  assert.equal(nameOf(taken), 'b')
  assert.equal(run(PLAN_COPY, { args: [join(root, 'none'), join(root, 'c')] }).code, 1)
  assert.equal(run(PLAN_COPY, { args: [source] }).code, 2)
})
