// git 을 직접 부르던 가벼운 모듈(보드 위치 찾기, 비공개 낱말 검사)이 withGitExec 로 넣은 git 을 쓰는지 본다. git 메모리 가짜로 부르고 프로세스를 띄우지 않는다.
import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { stagedDiff, stagedNames, repoKey } from '../../../skills/orch/scripts/lib/private-words.ts'
import { MemoryGit } from '../../testkit/git-memory.ts'
import { tempDir } from '../../testkit/temp.ts'
import { boardRoot, defaultBoardPath } from '../../work-board/path.ts'
import { gitExec, withGitExec } from '../git-exec.ts'

function fakeRepo(): { git: MemoryGit; repo: string } {
  const git = new MemoryGit()
  const repo = join(realpathSync(tempDir('git-exec-')), 'repo')
  git.run(['init', '-q', repo])
  return { git, repo }
}

describe('git 실행 자리', () => {
  test('넣은 git 이 인자와 작업 폴더를 받고, 넣지 않은 흐름에는 새지 않는다', () => {
    const seen: Array<{ args: string[]; cwd?: string }> = []
    const done = withGitExec((args, opts) => { seen.push({ args, cwd: opts.cwd }); return { code: 0, stdout: 'x\n', stderr: '' } }, () => gitExec(['status'], { cwd: '/tmp' }))
    assert.deepEqual(done, { code: 0, stdout: 'x\n', stderr: '' })
    assert.deepEqual(seen, [{ args: ['status'], cwd: '/tmp' }])
  })

  test('보드 위치 찾기는 넣은 git 으로 작업 트리의 최상위를 읽는다', () => {
    const { git, repo } = fakeRepo()
    mkdirSync(join(repo, 'sub'))
    withGitExec(git.exec, () => {
      assert.equal(boardRoot(join(repo, 'sub')), repo)
      assert.equal(defaultBoardPath(join(repo, 'sub')), join(repo, '.orch/board.json'))
      mkdirSync(join(repo, '.omc'))
      writeFileSync(join(repo, '.omc/board.json'), '{}')
      assert.equal(defaultBoardPath(repo), join(repo, '.orch/board.json'), '옛 보드가 있어도 새 위치를 고른다')
    })
  })

  test('비공개 낱말 검사는 넣은 git 으로 스테이징한 이름과 diff, 저장소 열쇠를 읽는다', () => {
    const { git, repo } = fakeRepo()
    writeFileSync(join(repo, 'a.txt'), '더한 줄\n')
    git.run(['add', '-A'], { cwd: repo })
    withGitExec(git.exec, () => {
      assert.deepEqual(stagedNames(repo), ['a.txt'])
      assert.match(stagedDiff(repo) ?? '', /^\+더한 줄$/m)
      assert.equal(repoKey(repo), join(repo, '.git'))
    })
  })
})
