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

test('실행 중에 원래 홈의 보드 파일이 바뀌면 실행기는 실패로 세지 않고 알림 줄만 낸다', (t) => {
  const { board, run } = fixture(t)
  const result = run(`
    import { writeFileSync } from 'node:fs'
    import { test } from 'node:test'
    test('부모 실행기의 가짜 홈 보드를 바꾼다', () => {
      writeFileSync(${JSON.stringify(board)}, '{"changed":true}')
    })
  `)
  // 다른 세션(코디네이터)이 보드를 고친 경우와 구분할 수 없어 실패로 세지 않는다. 테스트는 임시 홈과 세션 변수 제거로 고립한다
  assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr)
  assert.match(result.stdout, /^홈 보드 검사: 실행 중에 .* 바뀌었다\. 다른 세션이 고쳤을 수 있어 실패로 세지 않는다/m)
  assert.doesNotMatch(result.stdout, /실패 홈 보드 검사/)
  assert.equal(readFileSync(board, 'utf8'), '{"changed":true}')
})
