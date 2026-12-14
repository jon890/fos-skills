// orch config show --all 이 설정 키, 현재 값, 기본값, 재정의 여부, 설명 열을 내고, 기존 show 는 저장된 값만 내는지 진입점으로 본다.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { showAllRows } from '../lib/setup/config-reference.ts'
import { GIT_ISOLATION } from '../../../../modules/testkit/git.ts'

const SCRIPTS = fileURLToPath(new URL('..', import.meta.url))
const BIN = fileURLToPath(new URL('../../bin/orch.ts', import.meta.url))
const cleanup: string[] = []
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function repoWith(config: unknown): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'config-show-all-')))
  cleanup.push(dir)
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env: { ...process.env, ...GIT_ISOLATION } })
  mkdirSync(join(dir, '.orch'))
  writeFileSync(join(dir, '.orch', 'config.json'), JSON.stringify(config))
  return dir
}

function orch(repo: string, ...args: string[]) {
  const env = { ...process.env, ...GIT_ISOLATION, ORCH_SCRIPTS_DIR: SCRIPTS, ORCH_OUTPUT: '', CLAUDE_CONFIG_DIR: join(repo, 'no-profile') }
  return spawnSync(process.execPath, [BIN, 'config', ...args], { cwd: repo, env, encoding: 'utf8' })
}

const row = (stdout: string, key: string) => {
  const line = stdout.split('\n').find((text) => text.startsWith(`| ${key} |`))
  assert.ok(line, `${key} 행이 없다`)
  return line.slice(2, -2).split(' | ')
}

test('show --all 은 다섯 열을 내고 생략, 기본값과 같은 명시 값, 없음, 계산되는 기본값을 구분한다', () => {
  const repo = repoWith({ queue: { method: 'merge' }, finish: { base_branch: null }, cleanup: { previews: null } })
  const result = orch(repo, 'show', '--all')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^\| 설정 키 \| 현재 값 \| 기본값 \| 재정의 여부 \| 설명 \|$/m)
  assert.deepEqual(row(result.stdout, 'queue.method').slice(0, 4), ['queue.method', '"merge"', '"merge"', '재정의'], '기본값과 같은 값도 재정의로 표시한다')
  assert.deepEqual(row(result.stdout, 'queue.verify_merged_when').slice(0, 4), ['queue.verify_merged_when', '(생략)', '"overlap"', '-'])
  assert.match(row(result.stdout, 'queue.docs_glob')[2], /^없음\(/)
  assert.match(row(result.stdout, 'queue.required')[2], /^계산\(/)
  assert.deepEqual(row(result.stdout, 'finish.base_branch').slice(1, 4), ['null (생략과 같다)', '계산(origin/HEAD)', '재정의'], '명시한 null 은 그 뜻과 함께 보인다')
  assert.equal(row(result.stdout, 'cleanup.previews')[1], 'null (미리보기 폴더를 보지 않는다)')
  assert.ok(existsSync(join(repo, '.orch', 'config.reference.jsonc')), 'show --all 은 참고 파일도 맞춘다')
})

test('show --all 은 잘못된 값의 이유, 옛 설정, 모르는 키를 행으로 알린다', () => {
  const repo = repoWith({ queue: { poll_min_sec: 0, skipped_is_missing: true, bogus: 1 } })
  const result = orch(repo, 'show', '--all', 'queue')
  assert.equal(result.status, 0, result.stderr)
  assert.match(row(result.stdout, 'queue.poll_min_sec')[1], /^0 \(잘못된 값: /)
  assert.equal(row(result.stdout, 'queue.skipped_is_missing')[3], '옛 설정')
  assert.equal(row(result.stdout, 'queue.bogus')[3], '모르는 키')
  assert.ok(!result.stdout.includes('| finish.'), '절을 주면 그 절만 보인다')
  assert.match(result.stderr, /설정 문제 queue\.bogus/)
})

test('옛 설정은 값이 없으면 행이 없고, 하위 키 기본값을 설명에 붙인다', () => {
  const rows = showAllRows({})
  assert.ok(!rows.some((entry) => entry.key === 'queue.skipped_is_missing'))
  assert.match(rows.find((entry) => entry.key === 'queue.auto_review')!.text, /request_after_sec 180/)
  assert.equal(rows.find((entry) => entry.key === 'board.steps')!.default, '["[merge] PR 머지"]')
})

test('기존 show 는 저장된 값만 JSON 으로 낸다', () => {
  const repo = repoWith({ queue: { method: 'merge' } })
  const result = orch(repo, 'show')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), { queue: { method: 'merge' } })
  const section = orch(repo, 'show', 'queue')
  assert.deepEqual(JSON.parse(section.stdout), { method: 'merge' })
})

test('--all 을 --machine 과 함께 쓰면 사용법 오류다', () => {
  const repo = repoWith({})
  const result = spawnSync(process.execPath, [join(SCRIPTS, 'config', 'orch-config.ts'), 'show', '--all', '--machine'], {
    cwd: repo,
    env: { ...process.env, ORCH_MACHINE_CONFIG: join(repo, 'machine.json') },
    encoding: 'utf8',
  })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /--all 은 저장소 설정에만 쓴다/)
})
