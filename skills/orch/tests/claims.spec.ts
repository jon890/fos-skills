// 이슈의 맡음 댓글 판정(lib/claims.ts)과 orch board claim, unclaim(board/board-claim.ts)을 대역 gh 로 본다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { claimBody, claimText, judgeClaims, parseIssueUrl, parseMarker, type IssueComment, type Marker } from '../scripts/lib/claims.ts'
import { claimChip } from '../../../extensions/work-board/hooks/register.js'
import { fakeGhState } from './claims-fake-gh.ts'
import { POLICY } from './fixtures/multi-mac.ts'

const FAKE_GH = fileURLToPath(new URL('./claims-fake-gh.ts', import.meta.url))
const SCRIPT = fileURLToPath(new URL('../scripts/board/board-claim.ts', import.meta.url))
const ISSUE = 'https://github.com/jon890/fos-skills/issues/7'
const KEY = 'jon890/fos-skills#7'
const ME = { id: 'env-me-1', name: '개인 맥' }
const PEER = { id: 'env-peer-1', name: '회사 맥' }

let seq = 1
const comment = (login: string, marker: Marker): IssueComment => ({ id: seq++, login, body: claimBody(marker, login) })
const claim = (login: string, mac: { id: string; name: string }, extra: Partial<Marker> = {}) => comment(login, { kind: 'claim', mac: mac.id, name: mac.name, ...extra })
const writers = (login: string) => login !== 'outsider'

describe('맡음 판정', () => {
  test('맡음 댓글이 없으면 맡은 쪽 없음이다', () => {
    const state = judgeClaims([{ id: 1, login: 'jon890', body: '그냥 댓글' }], writers)
    assert.equal(state.holder, null)
    assert.equal(claimText(state), '맡은 쪽 없음')
  })

  test('처음 맡음이 맡은 쪽이고 거의 동시의 두 번째 맡음은 진다', () => {
    const first = claim('jon890', PEER)
    const second = claim('jon890', ME)
    // 차례는 댓글 id 로 정한다. 배열 순서가 뒤바뀌어도 같은 답이다
    const state = judgeClaims([second, first], writers)
    assert.equal(state.holder?.mac, PEER.id)
    assert.deepEqual(state.lost.map((l) => l.comment), [second.id])
    assert.equal(claimText(state), '맡음: jon890 / 회사 맥')
  })

  test('쓰기 권한이 없는 작성자의 맡음은 세지 않는다', () => {
    const state = judgeClaims([claim('outsider', PEER), claim('jon890', ME)], writers)
    assert.equal(state.holder?.mac, ME.id)
  })

  test('놓음 뒤에는 맡은 쪽이 없고 다음 맡음이 맡은 쪽이 된다', () => {
    const comments = [claim('jon890', PEER), comment('jon890', { kind: 'release', mac: PEER.id, name: PEER.name })]
    assert.equal(judgeClaims(comments, writers).holder, null)
    const again = judgeClaims([...comments, claim('jon890', ME)], writers)
    assert.equal(again.holder?.mac, ME.id)
  })

  test('맡지 않은 쪽의 놓음과 넘김은 무시한다', () => {
    const state = judgeClaims([claim('jon890', PEER), comment('jon890', { kind: 'release', mac: ME.id }), comment('jon890', { kind: 'handoff', mac: ME.id, to: ME.id, handoff: 'h1' })], writers)
    assert.equal(state.holder?.mac, PEER.id)
    assert.equal(state.pending, null)
  })

  test('넘기는 중에는 받는 맥의 맡음만 유효하고 다른 맡음은 진다', () => {
    const base = [claim('jon890', PEER), comment('jon890', { kind: 'handoff', mac: PEER.id, name: PEER.name, to: ME.id, toName: ME.name, handoff: 'h1' })]
    const pending = judgeClaims([...base, claim('jon890', PEER)], writers)
    assert.equal(claimText(pending), '넘기는 중: 회사 맥 → 개인 맥')
    assert.equal(pending.lost.length, 1, '넘긴 쪽이 다시 맡아도 진다')
    const wrongId = judgeClaims([...base, claim('jon890', ME, { handoff: 'h0' })], writers)
    assert.ok(wrongId.pending, '다른 인계 번호의 맡음은 넘김을 끝내지 않는다')
    const done = judgeClaims([...base, claim('jon890', ME, { handoff: 'h1' })], writers)
    assert.equal(done.pending, null)
    assert.equal(done.holder?.mac, ME.id)
  })

  test('양보 표시가 있는 맡음은 판정에서 빠진다', () => {
    const state = judgeClaims([claim('jon890', ME, { yield: true }), claim('jon890', PEER)], writers)
    assert.equal(state.holder?.mac, PEER.id)
  })

  test('댓글 꼴과 이슈 주소를 읽는다', () => {
    assert.equal(parseMarker('<!-- orch-claim v1 {"kind":"steal","mac":"x"} -->'), null, '모르는 kind 는 무시한다')
    assert.equal(parseMarker('<!-- orch-claim v1 {"kind":"handoff","mac":"x"} -->'), null, '넘김은 받는 맥과 인계 번호가 필요하다')
    assert.equal(parseMarker('앞글\n<!-- orch-claim v1 {"kind":"claim","mac":"x"} -->'), null, '표시는 첫 줄이어야 한다')
    assert.deepEqual(parseIssueUrl(ISSUE), { repo: 'jon890/fos-skills', number: 7, url: ISSUE })
    assert.equal(parseIssueUrl('https://github.com/jon890/fos-skills/pull/7'), null)
  })

  test('창의 칩은 이슈가 있는 항목에만 맡은 쪽을 그린다', () => {
    assert.equal(claimChip({ id: 'a' }), null)
    assert.deepEqual(claimChip({ id: 'a', issue: ISSUE }), { tag: '이슈 #7', label: '맡은 쪽 확인 전', href: ISSUE })
    assert.equal(claimChip({ id: 'a', issue: ISSUE, claim: '맡은 쪽 없음' })?.label, '맡은 쪽 없음')
  })
})

// ---- 명령 ----

type Env = { root: string; repo: string; board: string; state: string; env: NodeJS.ProcessEnv }
const roots: string[] = []
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

function git(cwd: string, ...args: string[]): void {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(done.status, 0, done.stderr)
}

function setup(comments: IssueComment[] = [], extra: Parameters<typeof fakeGhState>[1] = {}, item: Record<string, unknown> = {}): Env {
  const root = mkdtempSync(join(tmpdir(), 'claims-'))
  roots.push(root)
  const repo = join(root, 'repo')
  mkdirSync(join(repo, '.orch'), { recursive: true })
  git(repo, 'init', '-q')
  git(repo, 'remote', 'add', 'origin', 'git@github.com:jon890/fos-skills.git')
  const board = join(repo, '.orch', 'board.json')
  writeFileSync(board, JSON.stringify({ items: [{ id: 'feat-a', title: '기능 A', status: 'wait', issue: ISSUE, ...item }] }))
  const state = join(root, 'gh-state.json')
  writeFileSync(state, JSON.stringify(fakeGhState({ [KEY]: { comments } }, extra)))
  const policy = join(root, 'multi-mac.json')
  writeFileSync(policy, JSON.stringify({ ...POLICY, self: ME }))
  const ghBin = join(root, 'gh')
  writeFileSync(ghBin, `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${FAKE_GH}" "$@"\n`)
  chmodSync(ghBin, 0o755)
  const env: NodeJS.ProcessEnv = { ...process.env, GH: ghBin, FAKE_GH_STATE: state, ORCH_MULTI_MAC_POLICY: policy, ORCH_OUTPUT: 'short' }
  for (const key of ['ORCA_TERMINAL_HANDLE', 'BOARD_BIN', 'ORCH_DIR', 'FAKE_GH_LOGIN']) delete env[key]
  return { root, repo, board, state, env }
}

const runClaim = (e: Env, ...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, ...args, '--repo', e.repo, '--board', e.board], { cwd: e.repo, env: e.env, encoding: 'utf8' })
const ghState = (e: Env) => JSON.parse(readFileSync(e.state, 'utf8'))
const boardItem = (e: Env) => JSON.parse(readFileSync(e.board, 'utf8')).items[0]

describe('orch board claim, unclaim', () => {
  test('맡은 쪽이 없으면 맡음 댓글과 담당자를 달고 보드에 맡은 쪽을 보인다', () => {
    const e = setup()
    const done = runClaim(e, 'claim', 'feat-a')
    assert.equal(done.status, 0, done.stdout + done.stderr)
    assert.match(done.stdout, /^CLAIM feat-a 맡음: jon890 \/ 개인 맥$/m)
    const issue = ghState(e).issues[KEY]
    assert.equal(issue.comments.length, 1)
    assert.equal(parseMarker(issue.comments[0].body)?.mac, ME.id)
    assert.deepEqual(issue.assignees, ['jon890'])
    assert.equal(boardItem(e).claim, '맡음: jon890 / 개인 맥')
  })

  test('이미 맡은 쪽이 다시 맡으면 댓글 없이 성공한다', () => {
    const e = setup([claim('jon890', ME)])
    const done = runClaim(e, 'claim', 'feat-a')
    assert.equal(done.status, 0, done.stdout + done.stderr)
    assert.match(done.stdout, /이미 맡았다/)
    assert.equal(ghState(e).issues[KEY].comments.length, 1)
  })

  test('다른 쪽이 맡은 이슈면 실패하고 지금 맡은 쪽을 알린다', () => {
    const e = setup([claim('jon890', PEER)])
    const done = runClaim(e, 'claim', 'feat-a')
    assert.equal(done.status, 1)
    assert.match(done.stdout, /^CLAIM-REFUSED feat-a .*회사 맥/m)
    assert.equal(ghState(e).issues[KEY].comments.length, 1, '댓글을 달지 않는다')
    assert.equal(boardItem(e).claim, '맡음: jon890 / 회사 맥')
  })

  test('거의 동시에 맡아 지면 자기 댓글에 양보를 적고 실패한다', () => {
    // 내 댓글보다 먼저 상대의 맡음이 달린다
    const racer = claimBody({ kind: 'claim', mac: PEER.id, name: PEER.name }, 'jon890')
    const e = setup([], { inject: [{ login: 'jon890', body: racer }] })
    const done = runClaim(e, 'claim', 'feat-a')
    assert.equal(done.status, 1, done.stdout)
    assert.match(done.stdout, /양보했다/)
    const comments = ghState(e).issues[KEY].comments
    assert.equal(parseMarker(comments[1].body)?.yield, true)
    assert.match(comments[1].body, /양보한다/)
    assert.deepEqual(ghState(e).issues[KEY].assignees, [], '진 쪽은 담당자를 더하지 않는다')
    assert.equal(judgeClaims(comments, () => true).holder?.mac, PEER.id, '양쪽이 같은 쪽을 맡은 쪽으로 본다')
  })

  test('보드 표시가 이슈와 다르면 이슈 값으로 고치고 차이를 알린다', () => {
    const e = setup([claim('jon890', PEER)], {}, { claim: '맡음: jon890 / 개인 맥' })
    const done = runClaim(e, 'claim', 'feat-a', '--check')
    assert.equal(done.status, 0, done.stderr)
    assert.match(done.stdout, /^CLAIM-DIFF feat-a 보드 "맡음: jon890 \/ 개인 맥" → 이슈 "맡음: jon890 \/ 회사 맥"$/m)
    assert.equal(boardItem(e).claim, '맡음: jon890 / 회사 맥')
    assert.equal(ghState(e).issues[KEY].comments.length, 1, '--check 는 댓글을 달지 않는다')
  })

  test('놓으면 놓음 댓글을 달고 담당자에서 빠지며 보드에 맡은 쪽 없음이 보인다', () => {
    const e = setup([claim('jon890', ME)])
    const done = runClaim(e, 'unclaim', 'feat-a')
    assert.equal(done.status, 0, done.stdout + done.stderr)
    assert.equal(boardItem(e).claim, '맡은 쪽 없음')
    const issue = ghState(e).issues[KEY]
    assert.equal(parseMarker(issue.comments.at(-1).body)?.kind, 'release')
  })

  test('맡지 않은 이슈는 놓지 못한다', () => {
    const e = setup([claim('jon890', PEER)])
    assert.equal(runClaim(e, 'unclaim', 'feat-a').status, 1)
  })

  test('이슈 조회가 실패하면 판정하지 않고 실패한다', () => {
    const e = setup([], { fail: ['/comments'] })
    const done = runClaim(e, 'claim', 'feat-a')
    assert.equal(done.status, 1)
    assert.match(done.stdout, /CLAIM-REFUSED feat-a gh api/)
  })

  test('머신 정책에 self 가 없으면 설정 안내를 낸다', () => {
    const e = setup()
    writeFileSync(e.env.ORCH_MULTI_MAC_POLICY!, JSON.stringify(POLICY))
    const done = runClaim(e, 'claim', 'feat-a')
    assert.equal(done.status, 1)
    assert.match(done.stdout, /self 칸/)
  })
})
