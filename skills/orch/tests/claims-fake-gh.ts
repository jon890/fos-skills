#!/usr/bin/env node
// 맡음과 인계 테스트(claims*.spec.ts, handoff*.spec.ts)의 대역 gh. 이슈 댓글, 협업자 권한, 담당자, 이슈 제목만 흉내 낸다.
// 상태는 FAKE_GH_STATE 의 JSON 파일이고, 로그인 계정은 FAKE_GH_LOGIN(없으면 상태의 login)이다. 두 맥이 같은 파일을 함께 쓴다.
// 상태: { login, nextId, permissions: {계정: 권한}, fail: [인자에 든 글], inject: [{ login, body }], issues: { "o/r#1": { title, comments, assignees } }, calls: [] }
//   fail 의 글이 인자에 있으면 종료 코드 1 이다. inject 는 다음 댓글 달기 바로 앞에 끼워 넣는 댓글이다(거의 동시의 맡음).

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { claimBody, type Marker } from '../scripts/lib/claims.ts'
import { POLICY } from './fixtures/multi-mac.ts'

type Comment = { id: number; login: string; body: string }
type Issue = { title: string; comments: Comment[]; assignees: string[] }
type State = { login: string; nextId: number; permissions: Record<string, string>; fail?: string[]; inject?: Array<{ login: string; body: string }>; issues: Record<string, Issue>; calls?: string[] }

export function fakeGhState(issues: Record<string, Partial<Issue>>, extra: Partial<State> = {}): State {
  const full: Record<string, Issue> = {}
  for (const [key, issue] of Object.entries(issues)) full[key] = { title: '기능 제목', comments: [], assignees: [], ...issue }
  return { login: 'jon890', nextId: 100, permissions: { jon890: 'admin' }, issues: full, calls: [], ...extra }
}

export const ISSUE = 'https://github.com/jon890/fos-skills/issues/7'
export const KEY = 'jon890/fos-skills#7'
export const ME = { id: 'env-me-1', name: '개인 맥' }
export const PEER = { id: 'env-peer-1', name: '회사 맥' }
const SELF_FILE = fileURLToPath(import.meta.url)

export function claimMarker(login: string, mac: { id: string; name: string }, extra: Partial<Marker> = {}): { login: string; body: string } {
  return { login, body: claimBody({ kind: 'claim', mac: mac.id, name: mac.name, ...extra }, login) }
}

export function git(cwd: string, ...args: string[]): string {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(done.status, 0, done.stderr)
  return done.stdout.trim()
}

// 저장소 하나, 보드 항목 feat-a(이슈 연결), 대역 gh, self 가 있는 머신 정책. state 를 주면 그 gh 상태 파일을 함께 쓴다
export type ClaimFixture = { root: string; repo: string; board: string; state: string; env: NodeJS.ProcessEnv }
export function claimFixture(comments: Array<{ id?: number; login: string; body: string }> = [], extra: Partial<State> = {}, item: Record<string, unknown> | null = {}, opts: { self?: { id: string; name: string }; state?: string } = {}): ClaimFixture {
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
    writeFileSync(state, JSON.stringify(fakeGhState({ [KEY]: { comments: comments.map((c) => ({ id: c.id ?? id++, login: c.login, body: c.body })) } }, extra)))
  }
  const policy = join(root, 'peer-boundary.json')
  writeFileSync(policy, JSON.stringify({ ...POLICY, self: opts.self ?? ME }))
  const ghBin = join(root, 'gh')
  writeFileSync(ghBin, `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${SELF_FILE}" "$@"\n`)
  chmodSync(ghBin, 0o755)
  const env: NodeJS.ProcessEnv = { ...process.env, GH: ghBin, FAKE_GH_STATE: state, ORCH_MULTI_MAC_POLICY: policy, ORCH_OUTPUT: 'short', ORCH_PRIVATE_WORDS: join(root, 'no-words.txt') }
  for (const key of ['ORCA_TERMINAL_HANDLE', 'BOARD_BIN', 'ORCH_DIR', 'FAKE_GH_LOGIN']) delete env[key]
  return { root, repo, board, state, env }
}

function main(argv: string[]): number {
  const file = process.env.FAKE_GH_STATE!
  const state = JSON.parse(readFileSync(file, 'utf8')) as State
  const save = () => writeFileSync(file, JSON.stringify(state, null, 1))
  const login = process.env.FAKE_GH_LOGIN || state.login
  state.calls = [...(state.calls ?? []), `${login}: ${argv.join(' ')}`]
  save()
  if (argv[0] !== 'api') return fail('대역 gh 는 api 만 안다')
  if ((state.fail ?? []).some((text) => argv.join(' ').includes(text))) return fail('대역 gh 실패')
  const rest = argv.slice(1)
  let method = 'GET'
  const fields: Record<string, string> = {}
  const words: string[] = []
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '-X') method = rest[++i]
    else if (rest[i] === '-f') {
      const [k, ...v] = rest[++i].split('=')
      fields[k] = v.join('=')
      if (method === 'GET') method = 'POST'
    } else if (rest[i] === '--jq') i++
    else if (rest[i] !== '--paginate') words.push(rest[i])
  }
  const path = words[0]
  const out = (text: string) => { process.stdout.write(text + '\n'); return 0 }
  if (path === 'user') return out(login)
  let m = /^repos\/([^/]+\/[^/]+)\/collaborators\/([^/]+)\/permission$/.exec(path)
  if (m) return state.permissions[m[2]] ? out(state.permissions[m[2]]) : fail('gh: Not Found (HTTP 404)')
  m = /^repos\/([^/]+\/[^/]+)\/issues\/comments\/(\d+)$/.exec(path)
  if (m && method === 'PATCH') {
    const comment = Object.values(state.issues).flatMap((issue) => issue.comments).find((c) => c.id === Number(m![2]))
    if (!comment) return fail('댓글 없음')
    comment.body = fields.body
    save()
    return out(String(comment.id))
  }
  m = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)(\/comments|\/assignees)?$/.exec(path)
  if (!m) return fail(`모르는 경로: ${path}`)
  const issue = state.issues[`${m[1]}#${m[2]}`]
  if (!issue) return fail('이슈 없음')
  if (!m[3]) return out(issue.title)
  if (m[3] === '/assignees') {
    const who = fields['assignees[]']
    issue.assignees = method === 'DELETE' ? issue.assignees.filter((a) => a !== who) : [...new Set([...issue.assignees, who])]
    save()
    return out(m[2])
  }
  if (method === 'POST') {
    for (const extra of state.inject ?? []) issue.comments.push({ id: state.nextId++, ...extra })
    state.inject = []
    const id = state.nextId++
    issue.comments.push({ id, login, body: fields.body })
    save()
    return out(String(id))
  }
  return out(issue.comments.map((c) => JSON.stringify(c)).join('\n'))
}

function fail(message: string): number {
  process.stderr.write(message + '\n')
  return 1
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
