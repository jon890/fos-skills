// 맡음과 인계 테스트(claims*.spec.ts, handoff*.spec.ts)와 이슈 추적 테스트(issues*.spec.ts, launch-issue.spec.ts)의 준비 도구다.
// GitHub 는 상태 파일의 메모리 모델(tests/fixtures/issues-github.ts)이다. 상태 꼴은 그 파일 머리 주석이 소유한다.
// 스크립트는 tests/fixtures/memory-main.ts 로 띄우고, 같은 프로세스에서 lib 를 부를 때는 withIssuesGitHub 로 감싼다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { claimBody, type Marker } from '../../scripts/lib/distribution/claims.ts'
import { POLICY } from '../fixtures/multi-mac.ts'
import type { IssuesState } from '../fixtures/issues-github.ts'

type State = IssuesState
type Issue = IssuesState['issues'][string]

export function issuesState(issues: Record<string, Partial<Issue>>, extra: Partial<State> = {}): State {
  const full: Record<string, Issue> = {}
  for (const [key, issue] of Object.entries(issues)) full[key] = { title: '기능 제목', comments: [], assignees: [], ...issue }
  return { login: 'jon890', nextId: 100, permissions: { jon890: 'admin' }, issues: full, calls: [], ...extra }
}

export const ISSUE = 'https://github.com/jon890/fos-skills/issues/7'
export const KEY = 'jon890/fos-skills#7'
export const ME = { id: 'env-me-1', name: '개인 맥' }
export const PEER = { id: 'env-peer-1', name: '회사 맥' }

export function claimMarker(login: string, mac: { id: string; name: string }, extra: Partial<Marker> = {}): { login: string; body: string } {
  return { login, body: claimBody({ kind: 'claim', mac: mac.id, name: mac.name, ...extra }, login) }
}

export function git(cwd: string, ...args: string[]): string {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(done.status, 0, done.stderr)
  return done.stdout.trim()
}

// 저장소 하나, 보드 항목 feat-a(이슈 연결), GitHub 메모리 모델의 상태 파일, self 가 있는 머신 정책. state 를 주면 그 상태 파일을 함께 쓴다.
// env 의 GH 는 없는 경로라 포트를 거치지 않은 gh 호출은 실패한다
export type ClaimFixture = { root: string; repo: string; board: string; state: string; env: NodeJS.ProcessEnv }
export function claimFixture(
  comments: Array<{ id?: number; login: string; body: string }> = [],
  extra: Partial<State> = {},
  item: Record<string, unknown> | null = {},
  opts: { self?: { id: string; name: string }; state?: string } = {},
): ClaimFixture {
  const root = mkdtempSync(join(tmpdir(), 'claims-'))
  const repo = join(root, 'repo')
  mkdirSync(join(repo, '.orch'), { recursive: true })
  git(repo, 'init', '-q')
  git(repo, 'remote', 'add', 'origin', 'git@github.com:jon890/fos-skills.git')
  const board = join(repo, '.orch', 'board.json')
  writeFileSync(board, JSON.stringify({ items: item === null ? [] : [{ id: 'feat-a', title: '기능 A', status: 'wait', issue: ISSUE, ...item }] }))
  const state = opts.state ?? join(root, 'gh-state.json')
  if (!opts.state) {
    let id = 1
    writeFileSync(state, JSON.stringify(issuesState({ [KEY]: { comments: comments.map((c) => ({ id: c.id ?? id++, login: c.login, body: c.body })) } }, extra)))
  }
  const policy = join(root, 'peer-boundary.json')
  writeFileSync(policy, JSON.stringify({ ...POLICY, self: opts.self ?? ME }))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GH: join(root, 'no-gh'),
    GITHUB_ISSUES_STATE: state,
    ORCH_MULTI_MAC_POLICY: policy,
    ORCH_OUTPUT: 'short',
    ORCH_PRIVATE_WORDS: join(root, 'no-words.txt'),
  }
  for (const key of ['ORCA_TERMINAL_HANDLE', 'ORCH_DIR', 'GITHUB_ISSUES_LOGIN']) delete env[key]
  return { root, repo, board, state, env }
}

// 스크립트를 메모리 모델 실행기로 띄우는 argv 머리. 상태 파일은 env 의 GITHUB_ISSUES_STATE 다
export const MEMORY_MAIN = fileURLToPath(new URL('../fixtures/memory-main.ts', import.meta.url))
export const viaMemory = (script: string, ...args: string[]): string[] => ['--disable-warning=ExperimentalWarning', MEMORY_MAIN, script, ...args]
