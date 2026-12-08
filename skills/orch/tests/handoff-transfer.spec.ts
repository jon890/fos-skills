// 맥 사이 인계(board/board-handoff.ts)를 두 임시 저장소, 대역 gh, 가짜 orca CLI 로 끝까지 본다.
// 두 저장소의 origin 은 git@github.com:jon890/fos-skills.git 이고, 가짜 ssh 가 같은 임시 bare 저장소로 이어 준다.

import { recordLaunch } from '../scripts/lib/launched.ts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { judgeClaims, parseMarker } from '../scripts/lib/claims.ts'
import { formatAddress, formatMessage, formatReturnFailed, parseAddress, parseMessage, parseReturnFailed, readRecords, remoteSender, summaryProblem } from '../scripts/lib/handoff-records.ts'
import { claimMarker, fakeGhState, git, ISSUE, KEY } from './claims-fake-gh.ts'
import { POLICY } from './fixtures/multi-mac.ts'

const FAKE_GH = fileURLToPath(new URL('./claims-fake-gh.ts', import.meta.url))
const FAKE_ORCA = fileURLToPath(new URL('./handoff-fake-orca.ts', import.meta.url))
const SCRIPT = fileURLToPath(new URL('../scripts/board/board-handoff.ts', import.meta.url))
const ADDRESS_DRIVER = fileURLToPath(new URL('./address-notice-driver.ts', import.meta.url))
const BOARD = fileURLToPath(new URL('../../../extensions/work-board/bin/board.ts', import.meta.url))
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
      // 이 PC 의 실제 머신 설정을 읽지 않게 한다. 사람 없는 인스턴스 테스트만 이 파일을 쓴다
      ORCH_MACHINE_CONFIG: join(root, `${name}-machine-config.json`),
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

// 두 맥이 서로를 환경과 장치 이름으로 알아보게 머신 정책을 바꾼다(match: "environment")
function byEnvironment(w: World): void {
  const policy = (self: typeof A, peer: typeof A) => ({
    version: 1, role: 'personal', owner: 'jon890', self: { id: self.id, name: self.name },
    peers: [{ id: peer.id, names: [peer.environment], addresses: [], devices: [peer.device] }],
    repos: [{ repo: 'jon890/fos-skills', peer: peer.id, match: 'environment' }],
  })
  writeFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, JSON.stringify(policy(A, B)))
  writeFileSync(w.b.env.ORCH_MULTI_MAC_POLICY!, JSON.stringify(policy(B, A)))
}

const rawBox = (w: World) => JSON.parse(readFileSync(w.box, 'utf8')) as { next: number; messages: Array<{ id: string; to: string; target?: string; subject: string; body: string }>; workers?: unknown[]; closed?: string[] }
const peerConfig = (mac: Mac) => JSON.parse(readFileSync(join(mac.repo, '.orch', 'peer-boundary.json'), 'utf8')) as { peers?: Array<{ id: string; coordinator: string }>; peer?: { coordinator: string } }
const orcaSend = (mac: Mac, on: string, to: string, text: { subject: string; body: string }, extra: NodeJS.ProcessEnv = {}) =>
  spawnSync(mac.env.ORCA!, ['orchestration', 'send', '--on', on, '--to', to, '--subject', text.subject, '--body', text.body, '--json'], { env: { ...mac.env, ...extra }, encoding: 'utf8' })
const notifyAddress = (mac: Mac, terminal: string, extra: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ADDRESS_DRIVER, mac.repo, terminal], { cwd: mac.repo, env: { ...mac.env, ...extra }, encoding: 'utf8' })

describe('환경으로 알아보는 상대와 주소 변경', () => {
  test('세션이 다시 떠 터미널이 바뀐 상대의 인계와 회신을 장치 이름으로 알아보고 받는다', () => {
    const w = world()
    byEnvironment(w)
    ok(send(w, { FAKE_ORCA_SELF: 'term_a_new' }))
    const received = syncB(w, { FAKE_ORCA_SELF: 'term_b_new' })
    ok(received)
    assert.match(String(received.stdout), /^HANDOFF-RECEIVED issue-7 /m, '등록한 주소와 다른 터미널에서 온 요청도 장치가 맞으면 받는다')
    // 걸린 기능 없이 다시 뜬 상대는 주소 변경을 보내지 않는다. 받은 메시지의 보낸 터미널로 주소를 맞춰 회신이 새 터미널로 간다
    assert.match(String(received.stdout), /^HANDOFF-ADDRESS env-a term_aaaa term_a_new$/m)
    assert.equal(peerConfig(w.b).peers?.[0].coordinator, 'term_a_new')
    assert.equal(rawBox(w).messages.at(-1)!.target, 'term_a_new', '회신은 요청을 보낸 새 터미널로 간다')
    const done = syncA(w)
    assert.match(String(done.stdout), /^HANDOFF-DONE feat-a /m, '기록에 적힌 주소와 다른 터미널의 회신도 받는다')
    assert.match(String(done.stdout), /^HANDOFF-ADDRESS env-b term_bbbb term_b_new$/m, '회신을 보낸 새 터미널로 상대 주소를 맞춘다')
  })

  test('다음 동기화로 미뤄진 옛 터미널의 요청이 그 뒤에 받은 새 주소를 되돌리지 않는다', () => {
    const w = world()
    byEnvironment(w)
    ok(send(w, { FAKE_ORCA_SELF: 'term_a_old' }))
    // 요청을 보낸 뒤 GitHub 브랜치가 앞으로 가 받는 쪽이 요청을 다음 동기화로 미룬다
    for (const args of [['commit', '-q', '--allow-empty', '-m', 'more'], ['push', '-q', 'origin', 'feat/x']]) {
      const done = spawnSync('git', args, { cwd: w.worktree, env: w.a.env, encoding: 'utf8' })
      assert.equal(done.status, 0, done.stderr)
    }
    ok(orcaSend(w.a, B.environment, B.coordinator, formatAddress({ from: A.id, to: B.id, coordinator: 'term_a_new' }), { FAKE_ORCA_SELF: 'term_a_new' }))
    const first = syncB(w)
    assert.match(String(first.stdout), /^HANDOFF-WAIT /m)
    assert.equal(peerConfig(w.b).peers?.[0].coordinator, 'term_a_new')
    const second = syncB(w)
    assert.doesNotMatch(String(second.stdout), /HANDOFF-ADDRESS/)
    assert.equal(peerConfig(w.b).peers?.[0].coordinator, 'term_a_new', '옛 요청을 다시 처리해도 새 주소가 남는다')
  })

  test('터미널 주소로 등록한 상대는 다른 터미널에서 보낸 메시지로 주소를 바꾸지 않는다', () => {
    const w = world()
    ok(send(w, { FAKE_ORCA_SELF: 'term_a_new' }))
    const skipped = syncB(w)
    assert.match(String(skipped.stdout), /^HANDOFF-SKIP msg_1 /m)
    assert.equal(peerConfig(w.b).peer?.coordinator, A.coordinator)
  })

  test('장치 이름이 머신 정책의 devices 에 없는 메시지는 처리하지 않는다', () => {
    const w = world()
    byEnvironment(w)
    ok(send(w, { FAKE_ORCA_DEVICE: 'OTHER-DEVICE' }))
    const skipped = syncB(w)
    ok(skipped)
    assert.match(String(skipped.stdout), /^HANDOFF-SKIP msg_1 보낸 쪽\(term_aaaa on OTHER-DEVICE\)이 이 저장소에 등록한 상대 코디네이터가 아니다$/m)
    assert.equal(items(w.b).length, 0)
  })

  test('doctor 는 환경으로 알아보는 상대가 있는 저장소의 받은편지함에서 등록되지 않은 장치 이름을 알린다', () => {
    const doctor = fileURLToPath(new URL('../scripts/doctor/orch-doctor.ts', import.meta.url))
    const lines = (mac: Mac) => {
      const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e',
        `import { peerDeviceLines } from ${JSON.stringify(doctor)}\nfor (const line of peerDeviceLines(${JSON.stringify(mac.repo)}, 'run_b')) console.log(line)`], { cwd: mac.repo, env: mac.env, encoding: 'utf8' })
      assert.equal(done.status, 0, done.stderr)
      return done.stdout.trim().split('\n').filter(Boolean)
    }
    const w = world()
    ok(send(w, { FAKE_ORCA_DEVICE: 'OTHER-DEVICE' }))
    assert.deepEqual(lines(w.b), [], '터미널 주소로만 대조하는 저장소는 받은편지함을 보지 않는다')
    byEnvironment(w)
    assert.equal(lines(w.b)[0], 'PEER-DEVICE-UNKNOWN OTHER-DEVICE')
    const known = world()
    byEnvironment(known)
    ok(send(known))
    assert.deepEqual(lines(known.b), [], '등록한 장치의 메시지는 알리지 않는다')
    // 한 저장소에 환경으로 알아보는 상대와 터미널 주소로 대조하는 상대가 함께 있다. 주소로 대조하는 상대는 devices 가 없다
    const mixed = world()
    const policy = JSON.parse(readFileSync(mixed.b.env.ORCH_MULTI_MAC_POLICY!, 'utf8'))
    writeFileSync(mixed.b.env.ORCH_MULTI_MAC_POLICY!, JSON.stringify({
      ...policy,
      peers: [...policy.peers, { id: 'env-h', names: ['home'], addresses: [], devices: ['DEVICE-H'] }],
      repos: [...policy.repos, { repo: 'jon890/fos-skills', peer: 'env-h', match: 'environment' }],
    }))
    ok(send(mixed))
    assert.deepEqual(lines(mixed.b), [], '터미널 주소로 대조하는 상대가 그 주소에서 보낸 메시지는 알리지 않는다')
  })

  test('주소 변경 메시지는 저장소 경계 설정과 끝나지 않은 인계 기록의 주소만 바꾸고 머신 정책은 그대로 둔다', () => {
    const w = world()
    byEnvironment(w)
    ok(send(w))
    const policyBefore = readFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, 'utf8')
    // 받는 쪽(B) 코디네이터가 다시 떠 새 터미널을 알린다
    ok(orcaSend(w.b, A.environment, A.coordinator, formatAddress({ from: B.id, to: A.id, coordinator: 'term_b_new' }), { FAKE_ORCA_SELF: 'term_b_new' }))
    const changed = syncA(w)
    ok(changed)
    assert.match(String(changed.stdout), /^HANDOFF-ADDRESS env-b term_bbbb term_b_new$/m)
    assert.equal(peerConfig(w.a).peers?.[0].coordinator, 'term_b_new', '저장소 경계 설정의 주소가 바뀐다')
    assert.equal(readFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, 'utf8'), policyBefore, '머신 정책은 바뀌지 않는다')
    assert.equal(readRecords(w.a.repo)[0].peer.coordinator, 'term_b_new', '끝나지 않은 인계 기록의 주소도 바뀐다')
    // 회신이 없어 같은 인계를 다시 보내면 새 주소로 간다
    ok(send(w))
    assert.equal(rawBox(w).messages.at(-1)!.target, 'term_b_new')
    ok(syncB(w, { FAKE_ORCA_SELF: 'term_b_new' }))
    assert.match(String(syncA(w).stdout), /^HANDOFF-DONE feat-a /m, '새 주소의 상대가 보낸 회신으로 인계가 끝난다')
    // 같은 주소 변경을 다시 받아도 바뀌는 것이 없다
    ok(orcaSend(w.b, A.environment, A.coordinator, formatAddress({ from: B.id, to: A.id, coordinator: 'term_b_new' }), { FAKE_ORCA_SELF: 'term_b_new' }))
    assert.doesNotMatch(String(syncA(w).stdout), /HANDOFF-ADDRESS/)
  })

  test('터미널 주소로 등록한 상대(coordinators 규칙)의 주소 변경 메시지는 받지 않는다', () => {
    const w = world()
    ok(orcaSend(w.b, A.environment, A.coordinator, formatAddress({ from: B.id, to: A.id, coordinator: 'term_b_new' })))
    const skipped = syncA(w)
    ok(skipped)
    assert.match(String(skipped.stdout), /^HANDOFF-SKIP msg_1 .*환경으로 알아보는 상대.*가 아니라 주소를 바꾸지 않는다$/m)
    assert.equal(peerConfig(w.a).peer?.coordinator, B.coordinator)
  })

  test('코디네이터 터미널이 바뀌면 넘긴 쪽과 받은 쪽 모두 진행 중인 기능의 상대에게 한 번만 알린다', () => {
    const w = world()
    byEnvironment(w)
    ok(send(w))
    ok(syncB(w))
    // 받은 쪽(홈서버 자리)이 다시 떴다. 받은 기능의 이슈가 열려 있어 넘긴 맥에 알린다
    const fromB = notifyAddress(w.b, 'term_b_new', { FAKE_ORCA_SELF: 'term_b_new' })
    ok(fromB)
    assert.equal(String(fromB.stdout).trim(), 'ADDRESS-NOTICE env-a term_b_new')
    assert.equal(String(notifyAddress(w.b, 'term_b_new').stdout), '', '같은 터미널로는 다시 보내지 않는다')
    // 넘긴 쪽도 넘김 장부에 끝나지 않은 줄이 있어 받은 쪽에 알린다
    const fromA = notifyAddress(w.a, 'term_a_new', { FAKE_ORCA_SELF: 'term_a_new' })
    assert.equal(String(fromA.stdout).trim(), 'ADDRESS-NOTICE env-b term_a_new')
    const subjects = rawBox(w).messages.map((m) => m.subject)
    assert.deepEqual(subjects.filter((x) => x.startsWith('[orch 주소 변경]')), ['[orch 주소 변경] env-b', '[orch 주소 변경] env-a'])
    ok(syncA(w))
    ok(syncB(w))
    assert.equal(peerConfig(w.a).peers?.[0].coordinator, 'term_b_new')
    assert.equal(peerConfig(w.b).peers?.[0].coordinator, 'term_a_new')
  })

  test('주소 변경을 보내지 못한 상대는 기억해 두고 다음에 다시 보내며, 진행 중인 기능이 없으면 보내지 않는다', () => {
    const w = world()
    byEnvironment(w)
    assert.equal(String(notifyAddress(w.b, 'term_b_new').stdout), '', '받은 기능이 없으면 알릴 상대가 없다')
    ok(send(w))
    ok(syncB(w))
    const failed = notifyAddress(w.b, 'term_b_2', { FAKE_ORCA_FAIL: '1' })
    assert.match(String(failed.stdout), /^ADDRESS-NOTICE-FAIL env-a /m)
    const retried = notifyAddress(w.b, 'term_b_2')
    assert.equal(String(retried.stdout).trim(), 'ADDRESS-NOTICE env-a term_b_2')
    assert.equal(String(notifyAddress(w.b, 'term_b_2').stdout), '', '알린 뒤에는 같은 터미널로 다시 보내지 않는다')
    const closed = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ADDRESS_DRIVER, w.b.repo, 'term_b_3', 'closed'], { cwd: w.b.repo, env: w.b.env, encoding: 'utf8' })
    assert.equal(String(closed.stdout), '', '받은 기능의 이슈가 닫혔으면 알리지 않는다')
  })

  test('걸린 기능 없이 다시 뜬 뒤에 기능을 넘겨받으면 같은 터미널이어도 그때 새 주소를 알린다', () => {
    const w = world()
    byEnvironment(w)
    assert.equal(String(notifyAddress(w.b, 'term_b_new').stdout), '', '다시 뜬 때에는 걸린 기능이 없어 보내지 않는다')
    ok(send(w))
    ok(syncB(w))
    const later = notifyAddress(w.b, 'term_b_new', { FAKE_ORCA_SELF: 'term_b_new' })
    assert.equal(String(later.stdout).trim(), 'ADDRESS-NOTICE env-a term_b_new', '터미널은 그대로지만 이 상대에게는 아직 알리지 않았다')
    assert.equal(String(notifyAddress(w.b, 'term_b_new').stdout), '')
    assert.match(String(syncA(w).stdout), /^HANDOFF-ADDRESS env-b term_bbbb term_b_new$/m)
  })
})

describe('넘겨받은 기능을 원래 맥으로 되돌린다', () => {
  // A 가 B 로 넘기고 양쪽이 받기를 마친 뒤, B 에 그 브랜치의 워크트리와 일하는 worker 를 둔다. B 는 사람 없는 인스턴스다
  function handedOver(): World & { wtB: string } {
    const w = world()
    ok(send(w))
    ok(syncB(w))
    ok(syncA(w))
    const wtB = join(w.root, 'wt-b')
    const run = (cwd: string, ...args: string[]) => {
      const done = spawnSync('git', args, { cwd, env: w.b.env, encoding: 'utf8' })
      assert.equal(done.status, 0, done.stderr)
    }
    run(w.b.repo, 'fetch', '-q', 'origin', 'feat/x')
    run(w.b.repo, 'worktree', 'add', '-q', '-b', 'feat/x', wtB, 'FETCH_HEAD')
    const added = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', BOARD, 'worker-add', 'issue-7', 'impl', '--worktree', 'wt-b', '--branch', 'feat/x', '--dispatch', 'ctx_1', '--file', w.b.board], { env: w.b.env, encoding: 'utf8' })
    assert.equal(added.status, 0, added.stderr)
    const raw = rawBox(w)
    writeFileSync(w.box, JSON.stringify({ ...raw, workers: [{ dispatchId: 'ctx_1', dispatchStatus: 'running', agentTerminalHandle: 'term_worker' }] }))
    writeFileSync(w.b.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ machine: { unattended: true } }))
    return { ...w, wtB }
  }
  const giveBack = (w: World, ...args: string[]) => handoff(w.b, 'issue-7', '--return', ...args)
  const remoteLog = (w: World) => spawnSync('git', ['log', '-1', '--format=%s', 'FETCH_HEAD'], { cwd: (spawnSync('git', ['fetch', '-q', 'origin', 'feat/x'], { cwd: w.a.repo, env: w.a.env }), w.a.repo), env: w.a.env, encoding: 'utf8' }).stdout.trim()
  const ledger = (mac: Mac) => JSON.parse(readFileSync(join(mac.env.ORCH_MACHINE_DIR!, 'distribute', 'ledger.json'), 'utf8')).rows as Array<{ endReason?: string }>

  test('worker 를 멈추고 하던 변경을 진행 중 커밋으로 push 한 뒤 넘긴 맥으로 보내고, 넘긴 맥은 되돌아온 기능으로 적는다', () => {
    const w = handedOver()
    writeFileSync(join(w.wtB, 'half.txt'), '하던 일\n')
    const back = giveBack(w, '--question', '캐시 만료 시간을 얼마로 둘지 정해야 한다')
    ok(back)
    const out = String(back.stdout)
    assert.match(out, /^HANDOFF-STOPPED issue-7 wt-b$/m)
    assert.match(out, /^HANDOFF-WIP issue-7 [0-9a-f]+$/m)
    assert.match(out, /^HANDOFF-SENT issue-7 ho-\S+ mac-a$/m)
    assert.deepEqual(rawBox(w).closed, ['term_worker'], 'worker 터미널을 닫는다')
    const row = (items(w.b)[0].workers as Array<{ status: string }>)[0]
    assert.equal(row.status, 'done', '보드 worker 줄을 끝난 상태로 바꾼다')
    assert.equal(remoteLog(w), 'wip: issue-7 원래 맥으로 되돌림', '진행 중 커밋이 GitHub 브랜치에 있다')
    const request = rawBox(w).messages.at(-1)!
    assert.equal(request.to, A.environment)
    assert.match(request.body, /---\n사용자 결정이 필요해 되돌린다\. 캐시 만료 시간을 얼마로 둘지 정해야 한다$/)

    const received = syncA(w)
    ok(received)
    assert.match(String(received.stdout), /^HANDOFF-RECEIVED issue-7 /m)
    assert.equal(readRecords(w.a.repo).find((r) => r.role === 'receive')?.returned, true, '넘긴 맥의 받은 기록에 되돌아왔다고 적는다')
    assert.equal(ledger(w.a)[0].endReason, 'returned', '넘김 장부의 줄을 끝내 상한에서 뺀다')
    assert.match(String(syncB(w).stdout), /^HANDOFF-DONE issue-7 /m)
  })

  test('질문 요지가 요약 검사에 걸리면 고정 문장으로 바꿔 보낸다', () => {
    const w = handedOver()
    ok(giveBack(w, '--question', 'secretword 계정을 어느 것으로 쓸지 정해야 한다'))
    assert.match(rawBox(w).messages.at(-1)!.body, /---\n사용자 결정이 필요해 되돌린다\. 질문은 홈서버 세션에서 본다\.$/)
  })

  test('항목에 브랜치가 다른 worker 가 함께 있으면 그 브랜치의 변경도 push 하고 요약에 브랜치 이름을 적는다', () => {
    const w = handedOver()
    const wtFollow = join(w.root, 'wt-follow')
    const made = spawnSync('git', ['worktree', 'add', '-q', '-b', 'feat/x-follow', wtFollow, 'feat/x'], { cwd: w.b.repo, env: w.b.env, encoding: 'utf8' })
    assert.equal(made.status, 0, made.stderr)
    const added = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', BOARD, 'worker-add', 'issue-7', 'follow', '--worktree', 'wt-follow', '--branch', 'feat/x-follow', '--file', w.b.board], { env: w.b.env, encoding: 'utf8' })
    assert.equal(added.status, 0, added.stderr)
    writeFileSync(join(w.wtB, 'unfinished.txt'), '구현 worker 가 하던 일\n')
    writeFileSync(join(wtFollow, 'follow.txt'), '후속 worker 가 하던 일\n')
    const back = giveBack(w)
    ok(back)
    assert.equal(String(back.stdout).split('\n').filter((line) => line.startsWith('HANDOFF-WIP ')).length, 2, String(back.stdout))
    assert.equal(remoteLog(w), 'wip: issue-7 원래 맥으로 되돌림')
    const follow = spawnSync('git', ['ls-remote', 'origin', 'refs/heads/feat/x-follow'], { cwd: w.a.repo, env: w.a.env, encoding: 'utf8' })
    assert.match(follow.stdout, /refs\/heads\/feat\/x-follow/, '다른 브랜치도 GitHub 에 있다')
    assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: wtFollow, env: w.b.env, encoding: 'utf8' }).stdout, '', '커밋하지 않은 변경이 남지 않는다')
    // 보드는 나중에 더한 worker 의 브랜치를 항목의 대표 브랜치로 둔다. 인계 메시지는 대표 브랜치를 전하고 나머지는 요약에 적는다
    const request = rawBox(w).messages.at(-1)!.body
    assert.match(request, /^branch: feat\/x-follow$/m)
    assert.match(request, /사용자 결정이 필요해 되돌린다\. 함께 push 한 브랜치: feat\/x\.$/)
  })

  test('worker 를 띄운 Run 이 지금 Run 과 달라도 띄우기 기록의 Run 에서 찾아 터미널을 닫는다', () => {
    const w = handedOver()
    recordLaunch(w.b.repo, { dispatch: 'ctx_1', terminal: null, worktree: w.wtB, run: 'run_old' })
    writeFileSync(w.box, JSON.stringify({ ...rawBox(w), workers: [{ run: 'run_old', dispatchId: 'ctx_1', dispatchStatus: 'running', agentTerminalHandle: 'term_worker' }] }))
    const back = giveBack(w, '--run', 'run_new')
    ok(back)
    assert.deepEqual(rawBox(w).closed, ['term_worker'], '다른 Run 의 worker 터미널도 닫는다')
    assert.match(String(back.stdout), /^HANDOFF-SENT issue-7 /m)
  })

  test('살아 있는 dispatch 에 닫을 터미널이 아직 없으면 멈춘 것으로 보지 않고 되돌림을 멈춘다', () => {
    const w = handedOver()
    writeFileSync(w.box, JSON.stringify({ ...rawBox(w), workers: [{ dispatchId: 'ctx_1', dispatchStatus: 'dispatched', agentTerminalHandle: null }] }))
    const back = giveBack(w)
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-REFUSED .*worker\(wt-b\)를 멈추지 못했다: dispatch ctx_1 가 살아 있는데\(dispatched\) 닫을 터미널이 없다/m)
    assert.doesNotMatch(String(back.stdout), /HANDOFF-STOPPED|HANDOFF-SENT/)
    assert.equal((items(w.b)[0].workers as Array<{ status: string }>)[0].status, 'working', '보드 worker 줄은 그대로다')
    assert.equal(readRecords(w.b.repo).find((r) => r.role === 'send')?.state, 'preparing', '준비 표시는 남는다')
  })

  test('워크트리는 깨끗하고 push 하지 않은 커밋만 있으면 진행 중 커밋 없이 그 커밋을 push 하고 되돌린다', () => {
    const w = handedOver()
    const done = spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'home work'], { cwd: w.wtB, env: w.b.env, encoding: 'utf8' })
    assert.equal(done.status, 0, done.stderr)
    const back = giveBack(w)
    ok(back)
    assert.doesNotMatch(String(back.stdout), /HANDOFF-WIP/)
    assert.match(String(back.stdout), /^HANDOFF-SENT issue-7 ho-\S+ mac-a$/m)
    assert.equal(remoteLog(w), 'home work')
  })

  test('worker 가 이미 커밋해 둔 push 전 커밋도 비공개 낱말 검사에 걸리면 push 하지 않는다', () => {
    const w = handedOver()
    writeFileSync(join(w.wtB, 'config.txt'), 'secretword 설정\n')
    for (const args of [['add', '-A'], ['commit', '-q', '--no-verify', '-m', 'worker commit']]) {
      const done = spawnSync('git', args, { cwd: w.wtB, env: w.b.env, encoding: 'utf8' })
      assert.equal(done.status, 0, done.stderr)
    }
    const back = giveBack(w)
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ 진행 중 변경이 비공개 낱말 검사에 걸려 push 하지 않았다: /m)
    assert.equal(remoteLog(w), 'work', '워크트리가 깨끗해도 걸린 커밋은 GitHub 에 올리지 않는다')
    assert.match(rawBox(w).messages.at(-1)!.body, /^reason: private-words$/m)
    assert.doesNotMatch(rawBox(w).messages.at(-1)!.body, /secretword|config\.txt/)
  })

  test('push 가 거절되면 되돌리지 않고 넘긴 맥에 push 실패를 알리며, 준비 표시는 남긴다', () => {
    const w = handedOver()
    // 그 사이 GitHub 브랜치에 다른 커밋이 올라가 이 워크트리의 push 가 거절된다
    for (const args of [['commit', '-q', '--allow-empty', '-m', 'other'], ['push', '-q', 'origin', 'feat/x']]) {
      const done = spawnSync('git', args, { cwd: w.worktree, env: w.a.env, encoding: 'utf8' })
      assert.equal(done.status, 0, done.stderr)
    }
    writeFileSync(join(w.wtB, 'half.txt'), '하던 일\n')
    const back = giveBack(w)
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ /m)
    assert.equal(remoteLog(w), 'other', 'GitHub 브랜치는 그대로다')
    const notice = rawBox(w).messages.at(-1)!
    assert.match(notice.subject, /^\[orch 되돌림 실패\] ho-/)
    assert.match(notice.body, /^reason: push$/m)
    assert.equal(readRecords(w.b.repo).find((r) => r.role === 'send')?.state, 'preparing')
  })

  test('진행 중 변경이 비공개 낱말 검사에 걸리면 push 하지 않고 넘긴 맥에 걸렸다는 사실만 알린다', () => {
    const w = handedOver()
    writeFileSync(join(w.wtB, 'half.txt'), 'secretword 설정\n')
    const back = giveBack(w)
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ 진행 중 변경이 비공개 낱말 검사에 걸려 push 하지 않았다: /m)
    assert.equal(remoteLog(w), 'work', 'GitHub 브랜치는 그대로다')
    assert.equal(readFileSync(join(w.wtB, 'half.txt'), 'utf8'), 'secretword 설정\n', '워크트리의 변경은 그대로 둔다')
    const notice = rawBox(w).messages.at(-1)!
    assert.match(notice.subject, /^\[orch 되돌림 실패\] ho-/)
    assert.doesNotMatch(notice.body, /secretword|half\.txt/, '걸린 글과 파일 이름은 보내지 않는다')
    assert.equal(readRecords(w.b.repo).find((r) => r.role === 'send')?.state, 'preparing', '준비 표시가 남아 루프가 멈춘 worker 를 되살리지 않는다')
    const told = syncA(w)
    assert.match(String(told.stdout), /^HANDOFF-RETURN-FAILED feat-a ho-\S+ mac-b 가 되돌리지 못했다: 진행 중 변경이 비공개 낱말 검사에 걸려 push 하지 않았다/m)
    // 걸린 글을 고친 뒤 같은 명령을 다시 부르면 이어 간다
    writeFileSync(join(w.wtB, 'half.txt'), '고친 설정\n')
    const again = giveBack(w)
    ok(again)
    assert.match(String(again.stdout), /^HANDOFF-SENT issue-7 /m)
  })

  test('사람 없는 인스턴스에 비공개 낱말 목록이 없으면 worker 를 멈추지 않고 push 와 인계도 하지 않는다', () => {
    const w = handedOver()
    writeFileSync(join(w.wtB, 'half.txt'), '하던 일\n')
    const back = handoff({ ...w.b, env: { ...w.b.env, ORCH_PRIVATE_WORDS: join(w.root, 'no-words.txt') } }, 'issue-7', '--return')
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ 비공개 낱말 목록이 없어 push 하지 않았다$/m)
    assert.equal(rawBox(w).closed, undefined)
    assert.equal(remoteLog(w), 'work')
    assert.match(rawBox(w).messages.at(-1)!.subject, /^\[orch 되돌림 실패\] /)
  })

  test('넘겨받은 기능이 아니면 되돌리지 않는다', () => {
    const w = world()
    const refused = handoff(w.a, 'feat-a', '--return')
    assert.equal(refused.status, 1)
    assert.match(String(refused.stdout), /^HANDOFF-REFUSED feat-a 는 넘겨받은 기능이 아니다/m)
  })

  test('일하는 worker 의 터미널을 닫지 못하면 보드를 고치지 않고 멈추고, 다시 부르면 이어 간다', () => {
    const w = handedOver()
    const stuck = handoff({ ...w.b, env: { ...w.b.env, FAKE_ORCA_CLOSE_FAIL: '1' } }, 'issue-7', '--return')
    assert.equal(stuck.status, 1)
    assert.match(String(stuck.stdout), /^HANDOFF-REFUSED issue-7 의 worker\(wt-b\)를 멈추지 못했다: /m)
    assert.equal((items(w.b)[0].workers as Array<{ status: string }>)[0].status, 'working', '일하는 worker 를 끝났다고 적지 않는다')
    assert.equal(rawBox(w).messages.some((m) => m.to === A.environment && m.subject.startsWith('[orch 인계]')), false, '되돌림 요청을 보내지 않는다')
    const again = giveBack(w)
    ok(again)
    assert.match(String(again.stdout), /^HANDOFF-SENT issue-7 /m)
  })

  test('worker 목록에 그 dispatch 가 없으면 보드 줄만 끝내고 이어 간다', () => {
    const w = handedOver()
    writeFileSync(w.box, JSON.stringify({ ...rawBox(w), workers: [] }))
    const back = giveBack(w)
    ok(back)
    assert.match(String(back.stdout), /^HANDOFF-STOPPED issue-7 wt-b$/m)
    assert.equal(rawBox(w).closed, undefined)
  })
})

describe('인계 메시지와 요약', () => {
  test('주소 변경과 되돌림 실패 메시지 꼴을 쓰고 다시 읽으며, 틀린 꼴은 버린다', () => {
    const address = { from: 'env-b', to: 'env-a', coordinator: 'term_new-1' }
    const a = formatAddress(address)
    assert.equal(a.subject, '[orch 주소 변경] env-b')
    assert.deepEqual(parseAddress(a.subject, a.body), address)
    assert.equal(parseAddress(a.subject, a.body.replace('term_new-1', 'run:abc')), null, '터미널 handle 이 아닌 주소는 받지 않는다')
    assert.equal(parseAddress('[orch 주소 변경] env-c', a.body), null, '제목과 본문의 보낸 맥이 다르면 버린다')
    const failed = { id: 'ho-20261206000000-abcd', from: 'env-b', to: 'env-a', reason: 'private-words' as const }
    const f = formatReturnFailed(failed)
    assert.deepEqual(parseReturnFailed(f.subject, f.body), failed)
    assert.equal(parseReturnFailed(f.subject, f.body.replace('private-words', '아무 글')), null, '정해 둔 이유 낱말만 받는다')
  })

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
