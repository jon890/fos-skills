// 실제 git commit 전에 인덱스의 변경 조각과 TypeScript를 검사하는지 본다.

import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, test } from 'node:test'
import { runCommand } from '../modules/testkit/command.ts'
import { gitEnv } from '../modules/testkit/git.ts'
import { tempDir } from '../modules/testkit/temp.ts'
import { copyFromRepo } from '../scripts/lib/boundary.ts'

const INSTALL = ['node', 'githooks/install.ts']
const FILES = [
  '.oxlintrc.json',
  'githooks/install.ts',
  'scripts/lib/is-main.ts',
  'scripts/lib/skill_paths.ts',
  'scripts/release/skill_changes.ts',
  'scripts/team-export/neutral-wording.ts',
  'scripts/team-export/export-lists.ts',
  'scripts/team-export/team-skill-content.ts',
  'modules/kit/py.ts',
  'githooks/pre-commit',
  'githooks/pre-commit.ts',
]
const FRAGMENT = 'skills/example/changes/update.patch.md'
let repo = ''
let bin = ''
const gitOnPath = runCommand(['which', 'git']).stdout.trim()

function git(...args: string[]) {
  return runCommand(['git', ...args], { cwd: repo, env: gitEnv({ ...process.env, PATH: bin }) })
}

function write(path: string, content: string) {
  const full = join(repo, path)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content)
  return git('add', path)
}

function commit() {
  return git('commit', '-q', '-m', 'test: fragment check')
}

function fakeOxlint() {
  writeFileSync(
    join(bin, 'oxlint'),
    `#!${process.execPath}
const { readFileSync } = process.getBuiltinModule('node:fs')
const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log('Version: 1.97.0')
} else {
  const separator = args.indexOf('--')
  const files = args.slice(separator + 1)
  if (!args.includes('--deny-warnings') || separator === -1 || files.join() !== 'nested/has space.ts') process.exit(2)
  if (readFileSync(files[0], 'utf8') === '경고가 있는 내용\\n') {
    console.error('스테이징된 파일에 경고가 있다')
    process.exitCode = 1
  }
}
`,
    { mode: 0o755 },
  )
}

function fakeOxfmt() {
  writeFileSync(
    join(bin, 'oxfmt'),
    `#!${process.execPath}
const { readFileSync } = process.getBuiltinModule('node:fs')
const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log('Version: 0.82.0')
} else {
  const expected = ['--config', '.oxfmtrc.json', '--check', '--no-error-on-unmatched-pattern', '--', './nested/has space.mjs']
  if (JSON.stringify(args) !== JSON.stringify(expected)) process.exit(2)
  if (JSON.parse(readFileSync(args[1], 'utf8')).semi !== false) process.exit(2)
  if (readFileSync(args.at(-1), 'utf8') === 'export const value=1;\\n') {
    console.error('스테이징된 파일의 포맷이 맞지 않는다')
    process.exitCode = 1
  }
}
`,
    { mode: 0o755 },
  )
}

describe('pre-commit 훅', () => {
  beforeEach(() => {
    repo = tempDir('pre-commit-')
    bin = join(repo, 'bin')
    mkdirSync(bin)
    symlinkSync(process.execPath, join(bin, 'node'))
    symlinkSync(gitOnPath, join(bin, 'git'))
    copyFromRepo(repo, FILES)
    git('init', '-q')
    const installed = runCommand(INSTALL, { cwd: repo, env: gitEnv() })
    assert.equal(installed.code, 0, installed.stderr)
    assert.match(installed.stdout, /pre-commit/)
    writeFileSync(join(repo, 'base.txt'), 'base\n')
    git('add', 'base.txt')
    assert.equal(git('commit', '-q', '-m', 'init').code, 0)
  })

  test('잘못된 조각을 스테이징하면 이유를 내고 커밋을 막는다', () => {
    write(FRAGMENT, '이것은 목록 항목이 아니다\n')
    const done = commit()
    assert.equal(done.code, 1)
    assert.match(done.stderr, new RegExp(`${FRAGMENT}: 목록 항목`))
    assert.equal(git('rev-list', '--count', 'HEAD').stdout.trim(), '1')
  })

  test('맞는 조각은 커밋한다', () => {
    write(FRAGMENT, '- 형식이 맞는 조각이다\n')
    const done = commit()
    assert.equal(done.code, 0, done.stderr)
    assert.equal(git('rev-list', '--count', 'HEAD').stdout.trim(), '2')
  })

  test('변경 조각이 없으면 커밋한다', () => {
    write('plain.txt', '일반 파일\n')
    const done = commit()
    assert.equal(done.code, 0, done.stderr)
  })

  test('작업 트리 내용 대신 인덱스의 blob 을 검사한다', () => {
    write(FRAGMENT, '목록이 아닌 스테이징 내용\n')
    writeFileSync(join(repo, FRAGMENT), '- 작업 트리의 올바른 내용\n')
    const done = commit()
    assert.equal(done.code, 1)
    assert.match(done.stderr, new RegExp(`${FRAGMENT}: 목록 항목`))
  })

  test('전역 Oxlint도 npx도 없으면 설치 안내 한 줄을 내고 커밋한다', () => {
    assert.equal(write('example.ts', 'export const value = 1\n').code, 0)
    const done = commit()
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stderr, /npm install -g oxlint@1\.97\.0/)
    assert.equal(done.stderr.trim().split('\n').length, 1)
  })

  test('Oxlint는 스테이징된 TypeScript 경고를 보고 커밋을 막는다', () => {
    fakeOxlint()
    assert.equal(write('nested/has space.ts', '경고가 있는 내용\n').code, 0)
    writeFileSync(join(repo, 'nested/has space.ts'), '수정한 내용\n')
    assert.equal(write('notes.md', '스테이징된 문서\n').code, 0)
    const done = commit()
    assert.equal(done.code, 1)
    assert.match(done.stderr, /스테이징된 파일에 경고가 있다/)
  })

  test('스테이징한 TypeScript가 검사에 통과하면 작업 트리에 경고가 있어도 커밋한다', () => {
    fakeOxlint()
    assert.equal(write('nested/has space.ts', '수정한 내용\n').code, 0)
    writeFileSync(join(repo, 'nested/has space.ts'), '경고가 있는 내용\n')
    writeFileSync(join(repo, 'unstaged.ts'), '경고가 있는 내용\n')
    const done = commit()
    assert.equal(done.code, 0, done.stderr)
  })

  test('Oxfmt가 없으면 설치 안내 한 줄을 내고 커밋한다', () => {
    assert.equal(write('.oxfmtrc.json', '{"semi":false}\n').code, 0)
    assert.equal(write('example.mjs', 'export const value = 1\n').code, 0)
    const done = commit()
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stderr, /npm install -g oxfmt@0\.82\.0/)
    assert.equal(done.stderr.trim().split('\n').length, 1)
  })

  test('Oxfmt는 작업 트리에 고쳐 둔 파일도 인덱스에서 읽어 포맷이 다르면 커밋을 막는다', () => {
    fakeOxfmt()
    assert.equal(write('.oxfmtrc.json', '{"semi":false}\n').code, 0)
    assert.equal(write('nested/has space.mjs', 'export const value=1;\n').code, 0)
    writeFileSync(join(repo, 'nested/has space.mjs'), 'export const value = 1\n')
    const done = commit()
    assert.equal(done.code, 1)
    assert.match(done.stderr, /스테이징된 파일의 포맷이 맞지 않는다/)
  })

  test('Oxfmt는 스테이징된 포맷 설정과 파일을 검사해 작업 트리의 수정과 상관없이 커밋한다', () => {
    fakeOxfmt()
    assert.equal(write('.oxfmtrc.json', '{"semi":false}\n').code, 0)
    assert.equal(write('nested/has space.mjs', 'export const value = 1\n').code, 0)
    assert.equal(write('notes.md', '스테이징된 문서\n').code, 0)
    writeFileSync(join(repo, '.oxfmtrc.json'), '{"semi":true}\n')
    writeFileSync(join(repo, 'nested/has space.mjs'), 'export const value=1;\n')
    writeFileSync(join(repo, 'unstaged.mjs'), 'export const value=1;\n')
    const done = commit()
    assert.equal(done.code, 0, done.stderr)
  })
})
