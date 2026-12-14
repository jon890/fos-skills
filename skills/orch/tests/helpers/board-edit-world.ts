// orch board 편집 테스트(board-edit*.spec.ts)가 함께 쓰는 준비 도구다. 테스트마다 임시 git 저장소를 만들고 실제 orch 진입점과 board.ts 를 띄운다.
// 테스트가 늘어 한 파일이 1분을 넘자, 실행기가 묶음을 동시에 돌리도록 파일을 나누며 이 파일로 뺐다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach } from 'node:test'
import { fileURLToPath } from 'node:url'

export const SCRIPTS = fileURLToPath(new URL('../../scripts', import.meta.url))
export let repo: string
export let file: string
beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'board-edit-')))
  file = join(repo, '.orch/board.json')
  git('init', '-q', '-b', 'main')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

export function save(items: unknown[], target = file) {
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify({ items }, null, 1))
}
export function item(extra: Record<string, unknown> = {}) {
  return {
    id: 'x',
    status: 'doing',
    title: '작업',
    details: [
      { text: '1. 구현', done: true },
      { text: '9) 리뷰', done: false },
      { text: '참고', done: false },
    ],
    ...extra,
  }
}
export function git(...args: string[]) {
  const done = spawnSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' })
  assert.equal(done.status, 0, done.stderr)
}
export function config(board: unknown) {
  mkdirSync(join(repo, '.orch'), { recursive: true })
  writeFileSync(join(repo, '.orch/config.json'), JSON.stringify({ finish: { board } }))
}
// orch 진입점을 띄울 환경이다. 실제 Orca 와 Claude 설정, 사용자의 orch 환경 변수가 테스트에 섞이지 않게 한다
export function orchEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ORCH_SCRIPTS_DIR: SCRIPTS, ORCA: join(repo, 'no-orca'), CLAUDE_CONFIG_DIR: join(repo, 'no-profile') }
  for (const key of ['ORCH_DIR', 'ORCH_CONTEXT', 'ORCH_OUTPUT', 'ORCH_ENTRY_HOP']) delete env[key]
  return env
}
