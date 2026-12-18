// 생성 인덱스(docker-index.ts)의 읽기와 쓰기. 머신 설정 경로를 임시 폴더로 돌린다.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { addToIndex, allIndexes, indexDir, readIndex, updateIndex } from './docker-index.ts'

let tmp: string
let saved: string | undefined
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'docker-index-')))
  saved = process.env.ORCH_MACHINE_CONFIG
  process.env.ORCH_MACHINE_CONFIG = join(tmp, 'orch', 'config.json')
})
afterEach(() => {
  if (saved === undefined) delete process.env.ORCH_MACHINE_CONFIG
  else process.env.ORCH_MACHINE_CONFIG = saved
  rmSync(tmp, { recursive: true, force: true })
})

const owner = { dispatch: 'd1', repo: '/repo', worktree: '/repo/worktrees/a', daemon: 'daemon-1' }

describe('생성 인덱스', () => {
  test('REQ8: 머신 설정 파일의 폴더 아래 docker-created 에 dispatch 마다 파일 하나를 둔다', () => {
    assert.equal(indexDir(), join(tmp, 'orch', 'docker-created'))
    addToIndex(owner, { containers: ['c1'] })
    assert.ok(existsSync(join(tmp, 'orch', 'docker-created', 'd1.json')))
  })

  test('더하기는 같은 ID 를 한 번만 두고 앞 기록을 지우지 않는다', () => {
    addToIndex(owner, { containers: ['c1'], images: ['i1'] })
    addToIndex(owner, { containers: ['c1', 'c2'], volumes: ['v1'] })
    assert.deepEqual(readIndex('d1'), { ...owner, resources: { containers: ['c1', 'c2'], images: ['i1'], volumes: ['v1'] } })
  })

  test('고친 결과가 null 이면 파일을 지우고, 임시 파일을 남기지 않는다', () => {
    addToIndex(owner, { images: ['i1'] })
    updateIndex('d1', () => null)
    assert.equal(readIndex('d1'), null)
    assert.deepEqual(readdirSync(indexDir()), [])
  })

  test('형식이 다르거나 파일 이름과 dispatch 가 다른 파일은 읽지 않는다', () => {
    addToIndex(owner, {})
    mkdirSync(indexDir(), { recursive: true })
    writeFileSync(join(indexDir(), 'broken.json'), '{')
    writeFileSync(join(indexDir(), 'd2.json'), JSON.stringify({ ...owner, dispatch: 'other' }))
    assert.deepEqual(
      allIndexes().map((i) => i.dispatch),
      ['d1'],
    )
  })

  test('다른 데몬의 자원은 같은 인덱스에 섞지 않고 앞 기록을 지킨다', () => {
    addToIndex(owner, { images: ['i1'] })
    assert.throws(() => addToIndex({ ...owner, daemon: 'daemon-2' }, { images: ['i2'] }), /다른 Docker 데몬/)
    assert.deepEqual(readIndex('d1')?.resources.images, ['i1'])
  })

  test('파일 이름으로 쓸 수 없는 dispatch id 는 거절한다', () => {
    assert.throws(() => addToIndex({ ...owner, dispatch: '../x' }, {}), /파일 이름으로 쓸 수 없다/)
    assert.equal(readIndex('../x'), null)
  })
})
