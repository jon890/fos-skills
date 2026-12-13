import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { BOARD_PATHS } from '../../work-board/locations.ts'
import { tempDir } from '../temp.ts'

const runner = fileURLToPath(new URL('../../../scripts/run-tests.ts', import.meta.url))
const boardPathModule = new URL('../../work-board/path.ts', import.meta.url).href

function fixture(t: TestContext) {
  const dir = tempDir('runner-home-', t)
  const home = join(dir, 'home')
  const board = join(home, BOARD_PATHS[0])
  mkdirSync(join(home, '.orch'), { recursive: true })
  writeFileSync(board, '{}')
  const spec = join(dir, 'fixture.spec.ts')
  function run(source: string) {
    writeFileSync(spec, source)
    return spawnSync(process.execPath, [runner, '--out', join(dir, 'result'), spec], {
      cwd: dir,
      env: { ...process.env, HOME: home, USERPROFILE: home, CI: '1' },
      encoding: 'utf8',
      timeout: 30_000,
    })
  }
  return { board, run }
}

test('실행기가 띄운 테스트에서 git 밖 폴더의 기본 보드가 임시 홈을 가리킨다', (t) => {
  const { board, run } = fixture(t)
  const before = statSync(board, { bigint: true }).mtimeNs
  const result = run(`
    import assert from 'node:assert/strict'
    import { existsSync } from 'node:fs'
    import { defaultBoardPath } from ${JSON.stringify(boardPathModule)}
    import { test } from 'node:test'
    test('git 밖 폴더에서는 빈 임시 홈을 본다', () => {
      const fallback = defaultBoardPath(process.cwd())
      assert.notEqual(fallback, ${JSON.stringify(board)})
      assert.equal(existsSync(fallback), false)
    })
  `)
  assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr)
  assert.equal(readFileSync(board, 'utf8'), '{}')
  assert.equal(statSync(board, { bigint: true }).mtimeNs, before)
})

test('테스트가 원래 홈의 보드 파일에 쓰면 실행기가 실패한다', (t) => {
  const { board, run } = fixture(t)
  const result = run(`
    import { writeFileSync } from 'node:fs'
    import { test } from 'node:test'
    test('부모 실행기의 가짜 홈 보드를 바꾼다', () => {
      writeFileSync(${JSON.stringify(board)}, '{"changed":true}')
    })
  `)
  assert.equal(result.status, 1, result.error?.message ?? result.stdout + result.stderr)
  assert.match(result.stdout, /실패 홈 보드 검사/)
  assert.equal(readFileSync(board, 'utf8'), '{"changed":true}')
})
