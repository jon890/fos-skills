// git 메모리 가짜(git-memory.ts)가 실제 git 과 같은 결과를 내는지 본다. 실제 git 은 띄우지 않는다.
// 기대값은 scripts/test-runner/record-git-contract.ts 가 실제 git 에서 한 번 기록한 git-memory-contract.json 이다.
// 이 테스트가 깨지면 가짜를 고치거나, git 이 바뀐 것이면 기록을 다시 만든다(그 스크립트의 머리 주석).
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { expandArgs, normalizer, type Recorded } from '../../../scripts/test-runner/record-git-contract.ts'
import { MemoryGit, SUPPORTED_COMMANDS } from '../git-memory.ts'
import { tempDir } from '../temp.ts'

const CONTRACT = JSON.parse(readFileSync(new URL('./git-memory-contract.json', import.meta.url), 'utf8')) as { git: string; steps: Recorded[] }

describe('git 메모리 가짜의 계약', () => {
  test('실제 git 에서 기록한 단계를 차례로 돌리면 종료 코드와 출력이 같다', () => {
    const root = realpathSync(tempDir('git-memory-contract-'))
    const fake = new MemoryGit()
    const norm = normalizer(root)
    for (const [i, step] of CONTRACT.steps.entries()) {
      if ('write' in step) {
        mkdirSync(dirname(join(root, step.write)), { recursive: true })
        writeFileSync(join(root, step.write), step.text)
        continue
      }
      if ('rm' in step) {
        rmSync(join(root, step.rm), { recursive: true })
        continue
      }
      const done = fake.run(expandArgs(step.git, root), { cwd: join(root, step.cwd), env: step.env, input: step.input })
      const got = { code: done.code, stdout: norm(done.stdout), ...(step.stderr ? { stderr: norm(done.stderr) } : {}) }
      assert.deepEqual(got, step.expect, `${i}단계 ${step.note}: git ${step.git.join(' ')}`)
    }
  })

  test('계약 기록은 가짜가 지원하는 명령을 모두 한 번 이상 부른다', () => {
    const called = new Set(CONTRACT.steps.flatMap((step) => ('git' in step ? [step.git[0] === '-c' || step.git[0] === '-C' ? step.git[2] : step.git[0]] : [])))
    assert.deepEqual(
      SUPPORTED_COMMANDS.filter((name) => !called.has(name)),
      [],
    )
  })

  test('지원하지 않는 명령과 옵션은 조용히 넘기지 않고 129 로 끝낸다', () => {
    const fake = new MemoryGit()
    const root = realpathSync(tempDir('git-memory-unsupported-'))
    fake.run(['init', '-q', root])
    for (const args of [
      ['rebase', 'main'],
      ['status', '--short'],
      ['commit', '--amend', '-m', 'x'],
    ]) {
      const done = fake.run(args, { cwd: root })
      assert.equal(done.code, 129, args.join(' '))
      assert.match(done.stderr, /git-memory: 지원하지 않는다/)
    }
  })

  test('route 로 이은 원격 주소는 그 bare 저장소로 push 하고 받는다', () => {
    const fake = new MemoryGit()
    const root = realpathSync(tempDir('git-memory-route-'))
    const url = 'git@github.com:acme/repo.git'
    fake.run(['init', '-q', '--bare', join(root, 'origin.git')])
    fake.route(url, join(root, 'origin.git'))
    for (const name of ['a', 'b']) {
      fake.run(['init', '-q', join(root, name)])
      fake.run(['remote', 'add', 'origin', url], { cwd: join(root, name) })
    }
    fake.run(['commit', '-q', '--allow-empty', '-m', 'one'], { cwd: join(root, 'a') })
    assert.equal(fake.run(['push', '-q', 'origin', 'HEAD:refs/heads/main'], { cwd: join(root, 'a') }).code, 0)
    assert.equal(fake.run(['fetch', '-q', 'origin', 'main'], { cwd: join(root, 'b') }).code, 0)
    assert.equal(fake.run(['log', '-1', '--format=%s', 'FETCH_HEAD'], { cwd: join(root, 'b') }).stdout, 'one\n')
  })
})
