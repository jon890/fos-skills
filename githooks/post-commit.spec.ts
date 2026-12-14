// 고친 공용 스킬의 커밋에서 로컬 팀 변경 조회만 실행하는지 확인한다.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runCommand } from '../modules/testkit/command.ts'
import { git, gitEnv } from '../modules/testkit/git.ts'
import { tempDir } from '../modules/testkit/temp.ts'
import { copyFromRepo, REPO_ROOT } from '../scripts/lib/boundary.ts'

const HOOK = join(REPO_ROOT, 'githooks/post-commit')
const SYNC = 'scripts/team-export/export-to-team.ts'
const INSTALL = ['node', 'githooks/install.ts']
const HOOK_FILES = [
  'githooks/install.ts',
  'scripts/lib/is-main.ts',
  'scripts/lib/skill_paths.ts',
  'scripts/team-export/export-lists.ts',
  'modules/kit/py.ts',
  'githooks/post-commit',
  'githooks/post-commit.ts',
]
const PENDING = '    수정 skills/alpha/SKILL.md\n'

function setup(t: { after(fn: () => void): void }, code = 3): string {
  const repo = join(tempDir('post-commit-', t), 'repo')
  copyFromRepo(repo, HOOK_FILES)
  const output = code === 3 ? PENDING : '팀 변경을 대조한 기준을 확인할 수 없다\n'
  writeFileSync(
    join(repo, SYNC),
    [
      "export const SHARED_SKILLS = ['alpha', 'beta', 'browser']",
      "if (process.argv.slice(2).join(' ') !== '--team-changes --cached') throw new Error('unexpected arguments')",
      `process.${code === 2 ? 'stderr' : 'stdout'}.write(${JSON.stringify(output)})`,
      `process.exitCode = ${code}`,
    ].join('\n'),
  )
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'init', '--no-verify'])
  return repo
}

function stage(repo: string, dir: string): void {
  mkdirSync(join(repo, dir), { recursive: true })
  writeFileSync(join(repo, dir, 'f.txt'), dir)
  git(repo, ['add', '-A'])
}

function commitAndRun(repo: string, dir: string) {
  stage(repo, dir)
  git(repo, ['commit', '-q', '-m', 'change', '--no-verify'])
  return runCommand([HOOK], { cwd: repo, env: gitEnv() })
}

for (const dir of ['alpha', 'skills/browser/browser-driver', 'export-only-skills/beta']) {
  test(`${dir} 변경 뒤 미반영 팀 변경 목록과 조회 명령을 보인다`, (t) => {
    const done = commitAndRun(setup(t), dir)
    assert.equal(done.code, 0)
    assert.ok(done.stdout.includes(PENDING), done.stdout)
    assert.match(done.stdout, /최신 팀 변경과 PR 조회: node .* --team-changes/)
    assert.doesNotMatch(done.stdout, /--apply|unexpected arguments/)
  })
}

test('공용 스킬을 건드리지 않았거나 미반영 팀 변경이 없으면 조용하다', (t) => {
  assert.equal(commitAndRun(setup(t), 'unrelated').stdout, '')
  assert.equal(commitAndRun(setup(t, 0), 'alpha').stdout, '')
})

test('팀 기준을 확인하지 못하면 이유를 알리고 커밋은 성공한다', (t) => {
  const done = commitAndRun(setup(t, 2), 'alpha')
  assert.equal(done.code, 0)
  assert.match(done.stdout, /팀 변경을 대조한 기준을 확인할 수 없다/)
  assert.doesNotMatch(done.stdout, /--apply/)
})

test('설치한 훅은 연결된 워크트리의 커밋에서도 조회한다', (t) => {
  const repo = setup(t)
  const installed = runCommand(INSTALL, { cwd: repo, env: gitEnv() })
  assert.equal(installed.code, 0, installed.stderr)
  const worktree = join(repo, '..', 'wt')
  git(repo, ['worktree', 'add', '-q', worktree])
  stage(worktree, 'beta')
  const done = runCommand(['git', 'commit', '-q', '-m', 'beta'], { cwd: worktree, env: gitEnv() })
  assert.equal(done.code, 0, done.stderr)
  assert.ok((done.stdout + done.stderr).includes(PENDING), done.stdout + done.stderr)
})
