// plan_folders 의 명령 경계 테스트. 실제 git 저장소와 bare 원격으로 기준 브랜치에 없는 계획 폴더를 찾는지 본다.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { git, PLAN_FOLDERS, run, tempDir, write } from './helpers.ts'
import { planFolderCandidates } from '../scripts/plan_folders.ts'

function setup() {
  const root = tempDir('plan-folders-')
  const remote = join(root, 'remote.git')
  const repo = join(root, 'repo')
  git(root, 'init', '--quiet', '--bare', '-b', 'main', remote)
  git(root, 'clone', '--quiet', remote, repo)
  git(repo, 'checkout', '--quiet', '-b', 'main')
  const commit = (rel: string, message: string) => {
    write(join(repo, rel), 'x\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '--quiet', '-m', message)
  }
  commit('README.md', 'init')
  // 기준 브랜치에 이미 있는 계획 폴더는 이 PR 이 더한 것이 아니다
  commit('docs/features/old/tasks/kept/index.json', 'kept plan')
  git(repo, 'push', '--quiet', '-u', 'origin', 'main')
  git(repo, 'checkout', '--quiet', '-b', 'feat')
  return { repo, commit, check: (...args: string[]) => run(PLAN_FOLDERS, { cwd: repo, args: ['--base', 'main', ...args] }) }
}

test('기준 브랜치에 없는 기능 계획 폴더와 tasks 폴더를 알리고 1 로 끝난다', () => {
  const c = setup()
  c.commit('docs/features/run-cancel/spec.md', 'spec')
  assert.deepEqual([c.check().code, c.check().stdout], [0, '계획 폴더 없음\n'])
  c.commit('docs/features/run-cancel/tasks/cancel-api/index.json', 'plan')
  c.commit('docs/features/old/tasks/kept/phase-02.md', 'old plan phase')
  c.commit('tasks/plan3-a/index.json', 'old style plan')
  const done = c.check('--no-fetch')
  assert.equal(done.code, 1)
  assert.equal(done.stdout, [
    'docs/features/run-cancel/tasks/cancel-api: 계획 폴더는 PR 에 넣지 않는다',
    'tasks/plan3-a: 계획 폴더는 PR 에 넣지 않는다',
    '',
  ].join('\n'))
})

test('계획 폴더를 지운 뒤에는 0 이다', () => {
  const c = setup()
  c.commit('docs/features/run-cancel/tasks/cancel-api/index.json', 'plan')
  assert.equal(c.check().code, 1)
  git(c.repo, 'rm', '-r', '--quiet', 'docs/features/run-cancel/tasks/cancel-api')
  git(c.repo, 'commit', '--quiet', '-m', 'remove plan')
  assert.deepEqual([c.check().code, c.check().stdout], [0, '계획 폴더 없음\n'])
})

test('워크트리에서 불러도 레포 설정은 머지 전 검사처럼 주 체크아웃에서 읽는다', () => {
  const c = setup()
  // 추적하지 않는 오버레이가 주 체크아웃에만 있다
  write(join(c.repo, '.claude/plan-overlay.md'), '| 항목 | 값 |\n| --- | --- |\n| tasks 경로 | `custom-plans` |\n')
  const wt = join(c.repo, '..', 'wt')
  git(c.repo, 'worktree', 'add', '--quiet', '-b', 'wt-feat', wt, 'main')
  write(join(wt, 'custom-plans/p1/index.json'), '{}')
  git(wt, 'add', 'custom-plans')
  git(wt, 'commit', '--quiet', '-m', 'custom plan')
  const done = run(PLAN_FOLDERS, { cwd: wt, args: ['--base', 'main', '--no-fetch'] })
  assert.deepEqual([done.code, done.stdout], [1, 'custom-plans/p1: 계획 폴더는 PR 에 넣지 않는다\n'])
})

test('--base 가 없거나 기준 브랜치를 모르면 2 다', () => {
  const c = setup()
  assert.equal(c.check().code, 0)
  assert.equal(run(PLAN_FOLDERS, { cwd: c.repo }).code, 2)
  assert.equal(run(PLAN_FOLDERS, { cwd: c.repo, args: ['--base', 'nope'] }).code, 2)
})

test('planFolderCandidates 는 계획 폴더 안의 파일만 폴더로 묶는다', () => {
  const root = tempDir('plan-folders-unit-')
  git(root, 'init', '--quiet')
  const added = ['docs/features/a/spec.md', 'docs/features/a/tasks/p1/index.json', 'docs/features/a/tasks/p1/phase-01.md', 'tasks/README.md', 'tasks/plan2-b/index.json', 'src/a.ts']
  assert.deepEqual(planFolderCandidates(root, added), ['docs/features/a/tasks/p1', 'tasks/plan2-b'])
  assert.deepEqual(planFolderCandidates(root, []), [])
})

test('planFolderCandidates 는 features 아래 어느 깊이든 첫 tasks 폴더의 계획 폴더를 찾는다', () => {
  const root = tempDir('plan-folders-deep-')
  git(root, 'init', '--quiet')
  const added = [
    'docs/features/admin/claude-subscription/spec.md',
    'docs/features/admin/claude-subscription/tasks/category-tiers/index.json',
    'docs/features/admin/claude-subscription/tasks/README.md',
    'docs/features/a/tasks/p1/index.json',
  ]
  assert.deepEqual(planFolderCandidates(root, added), [
    'docs/features/a/tasks/p1',
    'docs/features/admin/claude-subscription/tasks/category-tiers',
  ])
})

test('tasks 경로 값의 꺾쇠 칸은 경로 한 칸에 맞고 그 값을 버리지 않는다', () => {
  const root = tempDir('plan-folders-overlay-')
  git(root, 'init', '--quiet')
  write(join(root, '.claude/plan-overlay.md'), '| 값 | 값 |\n| --- | --- |\n| tasks 경로 | 새 기능은 `plans/<영역>/<기능>/tasks/`, 나머지는 `tasks/` |\n')
  const added = ['plans/admin/sub/tasks/p1/index.json', 'plans/admin/sub/spec.md', 'tasks/p2/index.json', 'other/x/tasks/p3/index.json']
  assert.deepEqual(planFolderCandidates(root, added), ['plans/admin/sub/tasks/p1', 'tasks/p2'])
})
