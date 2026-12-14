// 두 맥 경계 테스트의 합성 머신 정책, 저장소 설정과 임시 git 저장소다. 실제 맥 이름과 주소는 쓰지 않는다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MachinePolicy, RepoConfig } from '../../scripts/lib/distribution/multi-mac-policy.ts'

export const POLICY: MachinePolicy = {
  version: 1,
  role: 'personal',
  owner: 'jon890',
  peers: [{ id: 'env-peer-1', names: ['peer-mac', '🟥 상대맥'], addresses: ['100.64.0.9', 'peer-host'] }],
  repos: [{ repo: 'jon890/fos-skills', peer: 'env-peer-1', coordinators: ['term_peer'] }],
}
export const REPO_CONFIG: RepoConfig = { version: 1, peers: [{ id: 'env-peer-1', environment: 'peer-mac', coordinator: 'term_peer' }] }

export type Fixture = { root: string; repo: string; outside: string; policy: string; words: string; env: NodeJS.ProcessEnv }

function git(cwd: string, ...args: string[]): void {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
  assert.equal(done.status, 0, done.stderr)
}

export function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'multi-mac-'))
  const repo = join(root, 'repo')
  const outside = join(root, 'outside')
  for (const [dir, remote] of [[repo, 'git@github.com:jon890/fos-skills.git'], [outside, 'git@github.com:acme-corp/internal.git']]) {
    mkdirSync(dir)
    git(dir, 'init', '-q')
    git(dir, 'remote', 'add', 'origin', remote)
    mkdirSync(join(dir, '.orch'))
    writeFileSync(join(dir, '.orch', 'peer-boundary.json'), JSON.stringify(REPO_CONFIG))
  }
  const policy = join(root, 'peer-boundary.json')
  writeFileSync(policy, JSON.stringify(POLICY))
  const words = join(root, 'private-words.txt')
  writeFileSync(words, 'secretword\n')
  // 사용자 git 설정의 insteadOf 가 원격 주소를 바꾸지 않게 전역 설정을 끈다
  // 저장소 공개 여부 캐시가 실제 ~/.cache/orch 에 쌓이지 않게 머신 폴더도 임시 폴더로 둔다
  const env: NodeJS.ProcessEnv = { ...process.env, ORCH_MULTI_MAC_POLICY: policy, ORCH_PRIVATE_WORDS: words, ORCH_MACHINE_DIR: join(root, 'machine'), CLAUDE_CONFIG_DIR: join(root, 'claude-config'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  // 테스트를 돌린 세션의 변수를 물려받지 않는다. 래퍼는 ORCH_SESSION_CWD 를 먼저 보고, CLAUDECODE 로 에이전트를 판별하며,
  // 세션 hook 은 CLAUDE_ENV_FILE 에 쓴다. 이 값이 필요한 테스트는 그 테스트 안에서 넣는다.
  for (const key of ['ORCH_DIR', 'ORCA_ENVIRONMENT', 'ORCH_SESSION_CWD', 'CLAUDECODE', 'CLAUDE_ENV_FILE']) delete env[key]
  return { root, repo, outside, policy, words, env }
}

