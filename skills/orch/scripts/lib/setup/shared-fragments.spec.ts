import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { git, gitEnv } from '../../../../../modules/testkit/git.ts'
import { tempDir } from '../../../../../modules/testkit/temp.ts'
import { inspectFragments, updatedText } from './shared-fragments.ts'

const entry = fileURLToPath(new URL('../../../bin/orch.ts', import.meta.url))
const scripts = fileURLToPath(new URL('../..', import.meta.url))
const review = readFileSync(new URL('../../../fragments/code-review.md', import.meta.url), 'utf8')
const begin = (name: string) => `<!-- orch-fragment: ${name} begin -->`
const end = (name: string) => `<!-- orch-fragment: ${name} end -->`
const block = (name: string, body: string) => `${begin(name)}\n${body}${end(name)}\n`

function run(cwd: string, args: string[], home = cwd) {
  const out = spawnSync(process.execPath, [entry, ...args], {
    cwd,
    env: gitEnv({
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      CLAUDE_CONFIG_DIR: home,
      ORCH_SCRIPTS_DIR: scripts,
    }),
    encoding: 'utf8',
    timeout: 20_000,
  })
  if (out.error) throw out.error
  return out
}

test('여러 조각을 비교하고 코드 예시와 표지 밖 바이트를 보존한다', (t) => {
  const root = tempDir('fragments-', t)
  const file = join(root, 'AGENTS.md')
  const local = '### 특히 볼 것\r\n저장소 규칙  \r\n'
  const fenced = `\uFEFF\`\`\`\`md\n\`\`\`\n${block('example', '')}\`\`\`\`\n`
  const nested = `- 예시\n    \`\`\`md\n    ${begin('example')}\n    ${end('example')}\n    \`\`\`\n`
  const list = `- \`\`\`md\n  ${begin('example')}\n  ${end('example')}\n  \`\`\`\n`
  const example = fenced + nested + list
  const before = example + block('alpha', '옛 내용\n').replaceAll('\n', '\r\n') + local + block('beta', '') + '끝'
  writeFileSync(file, before)
  writeFileSync(join(root, 'alpha.md'), '새 문단\n\n- 목록\n')
  writeFileSync(join(root, 'beta.md'), '마지막 줄바꿈 없는 원본')

  const { text, edits } = inspectFragments(file, root)
  assert.equal(text, before)
  assert.deepEqual(
    edits.map((edit) => edit.name),
    ['alpha', 'beta'],
  )
  assert.equal(updatedText(before, edits), example + block('alpha', '새 문단\n\n- 목록\n').replaceAll('\n', '\r\n') + local + block('beta', '마지막 줄바꿈 없는 원본\n') + '끝')
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('워크트리에서만 미리보고 적용하며 doctor 는 같은 워크트리의 상태를 읽는다', (t) => {
  const root = tempDir('fragments-', t)
  const repo = join(root, 'main')
  const worktree = join(root, 'review checkout')
  const home = join(root, 'home')
  git(root, ['init', '-q', '-b', 'main', repo])
  mkdirSync(home)
  const original = `## Code Review Rules\n\n${block('code-review', '옛 규칙\n')}\n### 특히 볼 것\n\n저장소 규칙\n`
  writeFileSync(join(repo, 'AGENTS.md'), original)
  git(repo, ['add', 'AGENTS.md'])
  git(repo, ['commit', '-qm', 'fixture'])
  git(repo, ['worktree', 'add', '-qb', 'review', worktree])
  const file = join(worktree, 'AGENTS.md')
  chmodSync(file, 0o640)
  const cwd = join(worktree, 'docs')
  mkdirSync(cwd)
  const invoke = (...args: string[]) => run(cwd, args, home)

  const preview = invoke('fragments', 'sync')
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stdout, /FRAGMENT-PREVIEW code-review .*AGENTS\.md:3\n-옛 규칙\n\+/)
  assert.equal(readFileSync(file, 'utf8'), original)
  const stale = invoke('doctor', '--skip-version', '--skip-questions')
  assert.equal(stale.status, 0, stale.stderr)
  assert.ok(stale.stdout.includes(`FRAGMENT-STALE code-review ${file}:3\n`), stale.stdout)
  assert.match(stale.stdout, /fragments sync --repo/)
  assert.equal(readFileSync(file, 'utf8'), original)

  const applied = invoke('fragments', 'sync', '--apply')
  assert.equal(applied.status, 0, applied.stderr)
  assert.match(applied.stdout, /FRAGMENT-APPLIED code-review/)
  assert.equal(readFileSync(file, 'utf8'), original.replace('옛 규칙\n', review))
  assert.equal(statSync(file).mode & 0o777, 0o640)
  const inode = statSync(file).ino
  assert.match(invoke('fragments', 'sync', '--apply').stdout, /FRAGMENT-OK code-review/)
  assert.equal(statSync(file).ino, inode)
  const checked = invoke('doctor', '--skip-version', '--skip-questions')
  assert.equal(checked.status, 0, checked.stderr)
  assert.ok(checked.stdout.includes(`FRAGMENT-OK code-review ${file}:3\n`), checked.stdout)
  assert.equal(statSync(file).ino, inode)
  assert.equal(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), original)
})

test('미등록 문서는 그대로 두고 잘못된 조각이 있으면 적용을 전부 중단한다', (t) => {
  const root = tempDir('fragments-', t)
  git(root, ['init', '-q'])
  const file = join(root, 'AGENTS.md')
  const apply = () => run(root, ['fragments', 'sync', '--apply'])
  assert.match(apply().stdout, /FRAGMENT-SKIP/)

  const valid = block('code-review', '')
  for (const invalid of [
    `${begin('open')}\n`,
    `${end('orphan')}\n`,
    block('missing-source', ''),
    valid,
    `${begin('outer')}\n${block('inner', '')}${end('outer')}\n`,
    '<!-- orch-fragment: ../outside begin -->\n',
  ]) {
    writeFileSync(file, valid + invalid)
    const failed = apply()
    assert.equal(failed.status, 2)
    assert.match(failed.stderr, /FRAGMENT-INVALID/)
    assert.equal(readFileSync(file, 'utf8'), valid + invalid)
  }
  const invalidUtf8 = Buffer.concat([Buffer.from(valid), Buffer.from([0xff])])
  writeFileSync(file, invalidUtf8)
  assert.equal(apply().status, 2)
  assert.deepEqual(readFileSync(file), invalidUtf8)
})

test('심볼릭 링크를 통해 다른 파일을 반영하지 않는다', (t) => {
  const root = tempDir('fragments-', t)
  const repo = join(root, 'repo')
  git(root, ['init', '-q', repo])
  const file = join(repo, 'AGENTS.md')
  const outside = join(root, 'outside.md')
  const original = block('code-review', '')
  writeFileSync(outside, original)
  symlinkSync(outside, file)
  const failed = run(repo, ['fragments', 'sync', '--apply'], root)
  assert.equal(failed.status, 2)
  assert.match(failed.stderr, /FRAGMENT-INVALID.*일반 파일/)
  assert.equal(readFileSync(outside, 'utf8'), original)
  assert.ok(lstatSync(file).isSymbolicLink())
})
