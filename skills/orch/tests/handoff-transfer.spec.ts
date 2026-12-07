// 맥 사이 인계(board/board-handoff.ts)를 두 임시 저장소, 대역 gh, 가짜 orca CLI 로 끝까지 본다.
// 두 저장소의 origin 은 git@github.com:jon890/fos-skills.git 이고, 가짜 ssh 가 같은 임시 bare 저장소로 이어 준다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { judgeClaims, parseMarker } from '../scripts/lib/claims.ts'
import { formatMessage, parseMessage, readRecords, remoteSender, summaryProblem } from '../scripts/lib/handoff-records.ts'
import { claimMarker, fakeGhState, git, ISSUE, KEY } from './claims-fake-gh.ts'
import { POLICY } from './fixtures/multi-mac.ts'

const FAKE_GH = fileURLToPath(new URL('./claims-fake-gh.ts', import.meta.url))
const FAKE_ORCA = fileURLToPath(new URL('./handoff-fake-orca.ts', import.meta.url))
const SCRIPT = fileURLToPath(new URL('../scripts/board/board-handoff.ts', import.meta.url))
// coordinator 는 실제처럼 터미널 handle, device 는 Orca 가 다른 맥 메시지의 보낸 쪽 뒤에 붙이는 장치 이름이다
const A = { id: 'env-a', name: '개인 맥', environment: 'mac-a', coordinator: 'term_aaaa', device: 'DEVICE-A' }
const B = { id: 'env-b', name: '회사 맥', environment: 'mac-b', coordinator: 'term_bbbb', device: 'DEVICE-B' }
const SUMMARY = '맡음 판정과 보드 표시를 끝냈다. 다음은 인계 명령의 실패 처리다.'

const roots: string[] = []
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

type Mac = { repo: string; board: string; env: NodeJS.ProcessEnv }
type World = { root: string; a: Mac; b: Mac; gh: string; box: string; worktree: string }

function exe(file: string, text: string): string {
  writeFileSync(file, text)
  chmodSync(file, 0o755)
  return file
}

function world(): World {
  const root = mkdtempSync(join(tmpdir(), 'handoff-'))
  roots.push(root)
  const bare = join(root, 'origin.git')
  git(root, 'init', '-q', '--bare', bare)
  // git 이 부르는 ssh: 마지막 인자(git-upload-pack 'jon890/fos-skills.git')의 저장소 자리를 bare 경로로 바꿔 실행한다
  const ssh = exe(join(root, 'ssh'), `#!/bin/sh\nfor last; do :; done\nexec sh -c "$(printf '%s' "$last" | sed "s#'jon890/fos-skills.git'#'${bare}'#")"\n`)
  const gh = join(root, 'gh-state.json')
  writeFileSync(gh, JSON.stringify(fakeGhState({ [KEY]: { title: '두 맥 인계', comments: [{ id: 1, ...claimMarker('jon890', A) }] } })))
  const box = join(root, 'box.json')
  writeFileSync(box, JSON.stringify({ next: 1, messages: [] }))
  const ghBin = exe(join(root, 'gh'), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${FAKE_GH}" "$@"\n`)
  const orcaBin = exe(join(root, 'orca'), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${FAKE_ORCA}" "$@"\n`)
  const mac = (self: typeof A, peer: typeof A, name: string): Mac => {
    const repo = join(root, name)
    git(root, 'init', '-q', repo)
    git(repo, 'remote', 'add', 'origin', 'git@github.com:jon890/fos-skills.git')
    mkdirSync(join(repo, '.orch'))
    writeFileSync(join(repo, '.orch', 'peer-boundary.json'), JSON.stringify({ version: 1, peer: { id: peer.id, environment: peer.environment, coordinator: peer.coordinator } }))
    const policy = join(root, `${name}-policy.json`)
    writeFileSync(policy, JSON.stringify({ ...POLICY, self: { id: self.id, name: self.name } }))
    const board = join(repo, '.orch', 'board.json')
    writeFileSync(board, JSON.stringify({ items: [] }))
    const env: NodeJS.ProcessEnv = {
      ...process.env, GH: ghBin, ORCA: orcaBin, FAKE_GH_STATE: gh, FAKE_ORCA_BOX: box, FAKE_ORCA_ENV: self.environment, FAKE_ORCA_SELF: self.coordinator, FAKE_ORCA_DEVICE: self.device,
      ORCH_MULTI_MAC_POLICY: policy, ORCH_OUTPUT: 'short', ORCH_PRIVATE_WORDS: join(root, 'words.txt'), GIT_SSH_COMMAND: ssh,
      // 넘김 장부는 머신 폴더에 쓴다. 맥마다 따로 둔다
      ORCH_MACHINE_DIR: join(root, `${name}-machine`),
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    }
    for (const key of ['ORCA_TERMINAL_HANDLE', 'BOARD_BIN', 'ORCH_DIR', 'FAKE_GH_LOGIN', 'FAKE_ORCA_FAIL', 'GIT_DIR']) delete env[key]
    return { repo, board, env }
  }
  writeFileSync(join(root, 'words.txt'), 'secretword\n')
  const a = mac(A, B, 'mac-a')
  const b = mac(B, A, 'mac-b')
  // 보내는 맥: 브랜치 feat/x 의 워크트리에서 커밋해 push 한다
  const worktree = join(root, 'wt-x')
  const run = (cwd: string, ...args: string[]) => {
    const done = spawnSync('git', args, { cwd, env: a.env, encoding: 'utf8' })
    assert.equal(done.status, 0, done.stderr)
  }
  run(a.repo, 'commit', '-q', '--allow-empty', '-m', 'init')
  run(a.repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
  run(a.repo, 'worktree', 'add', '-q', '-b', 'feat/x', worktree)
  run(worktree, 'commit', '-q', '--allow-empty', '-m', 'work')
  run(worktree, 'push', '-q', 'origin', 'feat/x')
  writeFileSync(a.board, JSON.stringify({ items: [{ id: 'feat-a', title: '두 맥 인계', status: 'wait', issue: ISSUE, branch: 'feat/x', claim: '맡음: jon890 / 개인 맥' }] }))
  return { root, a, b, gh, box, worktree }
}

const handoff = (mac: Mac, ...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, ...args, '--repo', mac.repo, '--board', mac.board], { cwd: mac.repo, env: mac.env, encoding: 'utf8' })
const send = (w: World, extra: NodeJS.ProcessEnv = {}, summary = SUMMARY) => handoff({ ...w.a, env: { ...w.a.env, ...extra } }, 'feat-a', '--on', B.environment, '--summary', summary)
const syncB = (w: World, extra: NodeJS.ProcessEnv = {}) => handoff({ ...w.b, env: { ...w.b.env, ...extra } }, '--sync', '--run', 'run_b')
const syncA = (w: World) => handoff(w.a, '--sync', '--run', 'run_a')
const items = (mac: Mac) => JSON.parse(readFileSync(mac.board, 'utf8')).items as Array<Record<string, unknown>>
const issue = (w: World) => JSON.parse(readFileSync(w.gh, 'utf8')).issues[KEY] as { comments: Array<{ id: number; login: string; body: string }>; assignees: string[] }
const box = (w: World) => JSON.parse(readFileSync(w.box, 'utf8')).messages as Array<{ id: string; to: string; subject: string; body: string }>
const ok = (done: ReturnType<typeof spawnSync>) => assert.equal(done.status, 0, `${done.stdout}${done.stderr}`)
const holder = (w: World) => judgeClaims(issue(w).comments, () => true)

describe('맥 사이 인계', () => {
  test('보내기, 받기, 회신, 원본 정리가 이어지고 다시 돌려도 바뀌지 않는다', () => {
    const w = world()
    const sent = send(w)
    ok(sent)
    assert.match(String(sent.stdout), /^HANDOFF-SENT feat-a ho-\S+ mac-b$/m)
    const id = /HANDOFF-SENT feat-a (\S+)/.exec(String(sent.stdout))![1]
    assert.equal(items(w.a)[0].handoff, id, '송신 보드에 원본과 인계 대기가 보인다')
    assert.equal(holder(w).pending?.to, B.id, '이슈에 받는 맥을 적은 넘김 댓글이 있다')
    assert.equal(box(w).length, 1)

    const received = syncB(w)
    ok(received)
    assert.match(String(received.stdout), /^HANDOFF-RECEIVED issue-7 /m)
    const got = items(w.b).find((row) => row.id === 'issue-7')!
    assert.equal(got.issue, ISSUE)
    assert.equal(got.title, '두 맥 인계')
    assert.equal(got.status, 'wait')
    assert.equal(got.claim, '맡음: jon890 / 회사 맥')
    assert.equal(got.handoff, undefined, '회신 뒤 수신 대기를 푼다')
    assert.equal(holder(w).holder?.mac, B.id)
    assert.equal(items(w.a).length, 1, '회신을 처리하기 전에는 원본이 남는다')

    const done = syncA(w)
    ok(done)
    assert.match(String(done.stdout), /^HANDOFF-DONE feat-a \S+ 원본 항목을 내렸다$/m)
    assert.equal(items(w.a).length, 0)

    // 재시작 뒤 같은 확인을 반복해도 항목과 댓글이 늘지 않는다
    const comments = issue(w).comments.length
    ok(syncB(w))
    ok(syncA(w))
    assert.equal(items(w.b).length, 1)
    assert.equal(issue(w).comments.length, comments)
  })

  test('미커밋 변경, push 하지 않은 커밋, GitHub 에 없는 브랜치는 보내지 않는다', () => {
    const w = world()
    writeFileSync(join(w.worktree, 'dirty.txt'), 'x')
    let done = send(w)
    assert.equal(done.status, 1)
    assert.match(String(done.stdout), /커밋하지 않은 변경/)
    rmSync(join(w.worktree, 'dirty.txt'))
    spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'local'], { cwd: w.worktree, env: w.a.env })
    done = send(w)
    assert.equal(done.status, 1)
    assert.match(String(done.stdout), /로컬 끝\(\w+\)이 GitHub 브랜치 끝/)
    // GitHub 에 없는데 로컬 브랜치만 있으면 push 하지 않은 일이다. 로컬에도 없으면 브랜치 없는 인계다(아래 테스트)
    spawnSync('git', ['branch', 'feat/none'], { cwd: w.a.repo, env: w.a.env })
    writeFileSync(w.a.board, JSON.stringify({ items: [{ ...items(w.a)[0], branch: 'feat/none' }] }))
    done = send(w)
    assert.match(String(done.stdout), /GitHub 에 feat\/none 브랜치가 없다/)
    assert.equal(box(w).length, 0)
    assert.equal(issue(w).comments.length, 1, '거절하면 넘김 댓글도 달지 않는다')
    assert.equal(readRecords(w.a.repo).length, 0)
  })

  test('워크트리를 지운 브랜치에 push 하지 않은 로컬 커밋이 남았으면 보내지 않는다', () => {
    const w = world()
    const run = (cwd: string, ...args: string[]) => assert.equal(spawnSync('git', args, { cwd, env: w.a.env }).status, 0)
    run(w.worktree, 'commit', '-q', '--allow-empty', '-m', 'local only')
    run(w.a.repo, 'worktree', 'remove', '--force', w.worktree)
    const done = send(w)
    assert.equal(done.status, 1)
    assert.match(String(done.stdout), /로컬 끝\(\w+\)이 GitHub 브랜치 끝/)
  })

  test('받는 맥이 이슈 제목을 읽지 못해도 이슈 번호로 항목을 올리고 인계를 이어 간다', () => {
    const w = world()
    ok(send(w))
    writeFileSync(w.gh, JSON.stringify({ ...JSON.parse(readFileSync(w.gh, 'utf8')), fail: ['--jq .title'] }))
    const done = syncB(w)
    ok(done)
    assert.match(String(done.stdout), /HANDOFF-RECEIVED issue-7/)
    assert.equal(items(w.b)[0].title, '이슈 #7')
  })

  test('이 맥이 맡지 않았거나 일하는 worker 가 있거나 등록하지 않은 상대면 보내지 않는다', () => {
    const w = world()
    writeFileSync(w.a.board, JSON.stringify({ items: [{ ...items(w.a)[0], workers: [{ worktree: 'wt-x', role: 'impl', status: 'working' }] }] }))
    assert.match(String(send(w).stdout), /일하는 worker\(wt-x\)/)
    writeFileSync(w.a.board, JSON.stringify({ items: [{ ...items(w.a)[0], workers: [] }] }))
    const state = JSON.parse(readFileSync(w.gh, 'utf8'))
    state.issues[KEY].comments = [{ id: 1, ...claimMarker('jon890', B) }]
    writeFileSync(w.gh, JSON.stringify(state))
    assert.match(String(send(w).stdout), /이 맥이 맡은 이슈가 아니다/)
    assert.match(String(handoff(w.a, 'feat-a', '--on', 'mac-z', '--summary', SUMMARY).stdout), /등록한 상대\(mac-b\)가 아니다/)
  })

  test('전송이 실패하면 원본과 기록을 남기고 같은 명령으로 같은 인계를 다시 보낸다', () => {
    const w = world()
    const failed = send(w, { FAKE_ORCA_FAIL: '1' })
    assert.equal(failed.status, 1)
    assert.match(String(failed.stdout), /보내지 못했다.*원본과 기록은 남았다/)
    const [record] = readRecords(w.a.repo)
    assert.equal(record.state, 'recorded')
    assert.equal(items(w.a)[0].handoff, record.id)
    const retried = send(w, {}, '다른 요약')
    ok(retried)
    assert.match(String(retried.stdout), new RegExp(`HANDOFF-SENT feat-a ${record.id} `))
    assert.equal(issue(w).comments.filter((c) => parseMarker(c.body)?.kind === 'handoff').length, 1, '넘김 댓글을 다시 달지 않는다')
    assert.equal(parseMessage(box(w)[0].subject, box(w)[0].body)?.summary, SUMMARY, '재시도는 같은 본문을 쓴다')
  })

  test('같은 인계가 다시 오면 항목을 더하지 않고 회신을 다시 보낸다', () => {
    const w = world()
    ok(send(w))
    ok(syncB(w))
    ok(send(w))
    const again = syncB(w)
    ok(again)
    assert.match(String(again.stdout), /HANDOFF-RECEIVED issue-7/)
    assert.equal(items(w.b).length, 1)
    assert.equal(box(w).filter((m) => m.to === A.environment).length, 2)
    assert.equal(issue(w).comments.filter((c) => parseMarker(c.body)?.kind === 'claim').length, 2, '받는 맥의 맡음은 한 번만 단다')
  })

  test('받는 맥이 맡지 못하면 수신 항목을 작업 대기로 두고 다음 sync 에서 이어 간다', () => {
    const w = world()
    ok(send(w))
    const ghState = JSON.parse(readFileSync(w.gh, 'utf8'))
    ghState.fail = ['-f body=<!-- orch-claim v1 {"kind":"claim"']
    writeFileSync(w.gh, JSON.stringify(ghState))
    const waiting = syncB(w)
    ok(waiting)
    assert.match(String(waiting.stdout), /HANDOFF-WAIT issue-7 /)
    assert.equal(items(w.b)[0].status, 'wait')
    assert.equal(items(w.b)[0].handoff, readRecords(w.a.repo)[0].id, '맡기 전에는 받는 중으로 남는다')
    assert.equal(items(w.a).length, 1, '송신 원본도 남는다')
    writeFileSync(w.gh, JSON.stringify({ ...JSON.parse(readFileSync(w.gh, 'utf8')), fail: [] }))
    const resumed = syncB(w)
    ok(resumed)
    assert.match(String(resumed.stdout), /HANDOFF-RECEIVED issue-7/)
    ok(syncA(w))
    assert.equal(items(w.a).length, 0)
  })

  test('회신이 와도 받는 맥의 맡음이 보이지 않으면 원본을 내리지 않는다', () => {
    const w = world()
    ok(send(w))
    const [record] = readRecords(w.a.repo)
    // 받는 맥이 맡음 없이 회신만 보낸 것처럼 우편함에 회신을 넣는다
    const { subject, body } = formatMessage({ kind: 'reply', id: record.id, issue: ISSUE, branch: 'feat/x', commit: record.commit, from: B.id, to: A.id, summary: '' })
    const mail = JSON.parse(readFileSync(w.box, 'utf8'))
    mail.messages.push({ id: 'msg_x', to: A.environment, from_handle: `${B.coordinator} on ${B.device}`, subject, body, sequence: 99 })
    writeFileSync(w.box, JSON.stringify(mail))
    const done = syncA(w)
    ok(done)
    assert.match(String(done.stdout), /HANDOFF-WAIT feat-a 회신은 왔지만/)
    assert.equal(items(w.a).length, 1)
  })

  test('늦은 회신 사이 원본 항목이 바뀌었으면 지우지 않는다', () => {
    const w = world()
    ok(send(w))
    ok(syncB(w))
    writeFileSync(w.a.board, JSON.stringify({ items: [{ ...items(w.a)[0], handoff: 'ho-20990101000000-zzzz' }] }))
    const done = syncA(w)
    ok(done)
    assert.match(String(done.stdout), /HANDOFF-DONE feat-a \S+ 원본 항목이 바뀌어 남겼다/)
    assert.equal(items(w.a).length, 1)
  })

  test('등록하지 않은 코디네이터가 보낸 인계는 처리하지 않는다', () => {
    const w = world()
    ok(send(w))
    const mail = JSON.parse(readFileSync(w.box, 'utf8'))
    mail.messages[0].from_handle = `term_stranger on ${A.device}`
    writeFileSync(w.box, JSON.stringify(mail))
    const done = syncB(w)
    ok(done)
    assert.match(String(done.stdout), /HANDOFF-SKIP msg_1 보낸 쪽\(term_stranger on DEVICE-A\)이 이 저장소에 등록한 상대 코디네이터가 아니다/)
    assert.equal(items(w.b).length, 0)
  })

  test('보낸 쪽이 등록한 코디네이터 handle 과 같아도 다른 맥 표시가 없으면 로컬 메시지로 보고 처리하지 않는다', () => {
    const w = world()
    ok(send(w))
    const mail = JSON.parse(readFileSync(w.box, 'utf8'))
    mail.messages[0].from_handle = A.coordinator
    writeFileSync(w.box, JSON.stringify(mail))
    const done = syncB(w)
    ok(done)
    assert.match(String(done.stdout), /HANDOFF-SKIP msg_1 보낸 쪽\(term_aaaa\)이 다른 맥에서 온 메시지가 아니다/)
    assert.equal(items(w.b).length, 0)
  })
})

describe('분배에 쓰는 인계 확장', () => {
  const ledger = (w: World, mac: 'mac-a' | 'mac-b' = 'mac-a') => {
    try {
      return JSON.parse(readFileSync(join(w.root, `${mac}-machine`, 'distribute', 'ledger.json'), 'utf8')).rows as Array<Record<string, unknown>>
    } catch {
      return []
    }
  }

  test('브랜치가 GitHub 에도 로컬에도 없는 기능은 브랜치 없이 넘기고 받는 쪽은 항목만 올린다', () => {
    const w = world()
    writeFileSync(w.a.board, JSON.stringify({ items: [{ id: 'feat-a', title: '두 맥 인계', status: 'wait', issue: ISSUE, branch: 'feat/not-yet', claim: '맡음: jon890 / 개인 맥' }] }))
    const sent = send(w)
    ok(sent)
    const [mail] = box(w)
    assert.match(mail.body, /^branch: -$/m)
    assert.match(mail.body, /^commit: -$/m)
    assert.deepEqual([readRecords(w.a.repo)[0].branch, readRecords(w.a.repo)[0].commit], ['', ''])
    const received = syncB(w)
    ok(received)
    assert.match(String(received.stdout), /^HANDOFF-RECEIVED issue-7 /m)
    const got = items(w.b).find((row) => row.id === 'issue-7')!
    assert.equal(got.issue, ISSUE)
    assert.ok(!got.branch, '브랜치는 받는 쪽이 만든다')
    ok(syncA(w))
    assert.equal(items(w.a).length, 0)
  })

  test('브랜치 칸이 없는 항목도 브랜치 없이 넘긴다', () => {
    const w = world()
    writeFileSync(w.a.board, JSON.stringify({ items: [{ id: 'feat-a', title: '두 맥 인계', status: 'wait', issue: ISSUE }] }))
    ok(send(w))
    assert.match(box(w)[0].body, /^branch: -$/m)
  })

  test('인계 준비 표시는 댓글과 메시지 없이 기록만 남기고, 요약을 붙인 같은 명령이 같은 번호로 이어 보낸다', () => {
    const w = world()
    const prepared = handoff(w.a, 'feat-a', '--on', B.environment, '--prepare')
    ok(prepared)
    const id = /^HANDOFF-PREPARED feat-a (\S+) mac-b$/m.exec(String(prepared.stdout))?.[1]
    assert.ok(id, String(prepared.stdout))
    assert.equal(readRecords(w.a.repo)[0].state, 'preparing')
    assert.equal(items(w.a)[0].handoff, id, '보드에 인계 번호가 보인다')
    assert.equal(box(w).length, 0)
    assert.equal(issue(w).comments.length, 1, '넘김 댓글을 달지 않는다')
    assert.deepEqual(ledger(w), [], '아직 보내지 않은 표시는 넘긴 수에 세지 않는다')
    const again = handoff(w.a, 'feat-a', '--on', B.environment, '--prepare')
    assert.match(String(again.stdout), new RegExp(`HANDOFF-PREPARED feat-a ${id} `), '다시 불러도 같은 표시다')
    const sent = send(w)
    ok(sent)
    assert.match(String(sent.stdout), new RegExp(`^HANDOFF-SENT feat-a ${id} mac-b$`, 'm'))
    assert.equal(readRecords(w.a.repo).length, 1)
    assert.equal(readRecords(w.a.repo)[0].state, 'sent')
    const cancel = handoff(w.a, 'feat-a', '--prepare', '--cancel')
    assert.equal(cancel.status, 1)
    assert.match(String(cancel.stdout), /지울 인계 준비 표시가 없다.*전송한 뒤라 자동으로 풀지 않는다/)
  })

  test('인계 준비 표시를 거두면 기록과 보드 표시가 사라지고 이슈 없는 항목에도 표시를 달 수 있다', () => {
    const w = world()
    writeFileSync(w.a.board, JSON.stringify({ items: [{ id: 'feat-a', title: '두 맥 인계', status: 'wait', branch: 'feat/x' }] }))
    ok(handoff(w.a, 'feat-a', '--on', B.environment, '--prepare'))
    assert.equal(readRecords(w.a.repo)[0].state, 'preparing')
    const cancelled = handoff(w.a, 'feat-a', '--prepare', '--cancel')
    ok(cancelled)
    assert.match(String(cancelled.stdout), /^HANDOFF-PREPARE-CANCELLED feat-a ho-\S+$/m)
    assert.equal(readRecords(w.a.repo).length, 0)
    assert.ok(!items(w.a)[0].handoff)
  })

  test('사람이 넘긴 기능도 넘김 장부에 적고, 그 기능이 되돌아오면 장부의 줄을 끝낸다', () => {
    const w = world()
    ok(send(w))
    const [record] = readRecords(w.a.repo)
    const [row] = ledger(w)
    assert.deepEqual([row.instance, row.item, row.issue, row.handoff, row.endedAt], [B.id, 'feat-a', ISSUE, record.id, undefined])
    ok(syncB(w))
    ok(syncA(w))
    assert.equal(ledger(w)[0].endedAt, undefined, '회신을 받아도 이슈가 닫히거나 되돌아오기 전에는 넘겨 둔 기능이다')
    // 받는 맥이 같은 기능을 다시 넘긴다(되돌림)
    const back = handoff(w.b, 'issue-7', '--on', A.environment, '--summary', '질문이 생겨 되돌린다.')
    ok(back)
    const returned = syncA(w)
    ok(returned)
    assert.match(String(returned.stdout), /^HANDOFF-RECEIVED issue-7 /m)
    assert.equal(readRecords(w.a.repo).find((r) => r.role === 'receive')?.returned, true)
    assert.equal(ledger(w)[0].endReason, 'returned')
    assert.equal(ledger(w, 'mac-b')[0].instance, A.id, '받는 맥의 장부에는 자기가 넘긴 줄이 따로 있다')
  })

  test('받는 맥은 맡은 이슈를 이슈 기록에 연결 상태로 적어 항목이 끝나면 닫을 수 있게 한다', () => {
    const w = world()
    // 이슈 기록은 공개 저장소이거나 소유자 저장소일 때만 닫기 대상으로 삼는다
    writeFileSync(w.gh, JSON.stringify({ ...JSON.parse(readFileSync(w.gh, 'utf8')), repos: { 'jon890/fos-skills': { visibility: 'public', owner: 'jon890', default_branch: 'main' } } }))
    ok(send(w))
    ok(syncB(w))
    const records = JSON.parse(readFileSync(join(w.b.repo, '.orch', 'state', 'issues.json'), 'utf8')).items as Record<string, { state: string; issue: string }>
    assert.equal(records['issue-7']?.state, 'linked')
    assert.equal(records['issue-7']?.issue, ISSUE)
  })

  test('상대를 여럿 등록한 저장소는 --on 으로 고른 상대에게 보내고, 그 상대의 회신만 그 인계를 끝낸다', () => {
    const w = world()
    const C = { id: 'env-c', environment: 'mac-c', coordinator: 'term_cccc' }
    writeFileSync(join(w.a.repo, '.orch', 'peer-boundary.json'), JSON.stringify({ version: 1, peers: [C, { id: B.id, environment: B.environment, coordinator: B.coordinator }] }))
    const sent = send(w)
    ok(sent)
    assert.match(String(sent.stdout), /^HANDOFF-SENT feat-a \S+ mac-b$/m)
    assert.equal(box(w)[0].to, B.environment)
    assert.equal(readRecords(w.a.repo)[0].peer.id, B.id)
    assert.match(String(handoff(w.a, 'feat-a', '--on', 'mac-c', '--summary', SUMMARY).stdout), /다른 상대\(mac-b\)로 진행 중이다/)
    ok(syncB(w))
    const done = syncA(w)
    ok(done)
    assert.match(String(done.stdout), /^HANDOFF-DONE feat-a /m)
  })
})

describe('인계 메시지와 요약', () => {
  test('메시지 꼴을 쓰고 다시 읽는다', () => {
    const m = { kind: 'request' as const, id: 'ho-20261206000000-abcd', issue: ISSUE, branch: 'feat/x', commit: 'a'.repeat(40), from: A.id, to: B.id, summary: SUMMARY }
    const { subject, body } = formatMessage(m)
    assert.equal(subject, '[orch 인계] ho-20261206000000-abcd')
    assert.deepEqual(parseMessage(subject, body), m)
    assert.equal(parseMessage('[orch 인계 회신] ho-20261206000000-abcd', body), null, '제목과 본문의 종류가 다르면 버린다')
  })

  test('다른 맥 메시지의 보낸 쪽을 터미널과 장치 이름으로 나누고, 접미어가 없거나 꼴이 틀리면 로컬로 본다', () => {
    assert.deepEqual(remoteSender('term_615 on work-mac-01'), { terminal: 'term_615', device: 'work-mac-01' })
    assert.deepEqual(remoteSender("term_x on Kim's MacBook Pro"), { terminal: 'term_x', device: "Kim's MacBook Pro" }, '장치 이름의 공백은 장치 이름에 남긴다')
    assert.deepEqual(remoteSender('term_x on a on b'), { terminal: 'term_x', device: 'a on b' })
    for (const local of ['term_x', '', undefined, ' term_x on A', 'term_x  on A', 'term_x on ']) assert.equal(remoteSender(local), null, `로컬 꼴: ${JSON.stringify(local)}`)
  })

  test('요약은 한 문단 500자 이하이고 코드, 경로, 비공개 낱말을 넣지 않는다', () => {
    const words = [{ word: 'secretword', line: 1 }]
    assert.equal(summaryProblem(SUMMARY, words), null)
    assert.match(summaryProblem('가'.repeat(501), words) ?? '', /500자 이하/)
    assert.match(summaryProblem('첫 문단\n\n둘째 문단', words) ?? '', /한 문단/)
    assert.match(summaryProblem('`npm test` 를 고쳤다', words) ?? '', /코드/)
    assert.match(summaryProblem('설정은 /Users/me/x 에 있다', words) ?? '', /파일 경로/)
    assert.match(summaryProblem('SecretWord 를 고쳤다', words) ?? '', /비공개 낱말/)
  })
})
