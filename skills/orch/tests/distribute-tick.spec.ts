// 상주 루프의 분배(lib/distribute.ts 의 distributeTick)를 두 임시 저장소, 대역 gh, 가짜 orca CLI 로 끝까지 본다. 시각은 틱마다 넣는다.
// 스펙: docs/features/instance-distribution/spec.md 의 REQ1~REQ8, REQ18. 다른 맥에 실제로 접속하지 않는다.
// 틱은 맥마다 환경 변수가 달라 자식 프로세스(distribute-driver.ts)로 돌린다.

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readRecords } from '../scripts/lib/handoff-records.ts'
import { claimMarker, fakeGhState, git, ISSUE, KEY } from './claims-fake-gh.ts'

const FAKE_GH = fileURLToPath(new URL('./claims-fake-gh.ts', import.meta.url))
const FAKE_ORCA = fileURLToPath(new URL('./handoff-fake-orca.ts', import.meta.url))
const DRIVER = fileURLToPath(new URL('./distribute-driver.ts', import.meta.url))
const HANDOFF = fileURLToPath(new URL('../scripts/board/board-handoff.ts', import.meta.url))
const STATUS = fileURLToPath(new URL('../scripts/distribute/distribute-status.ts', import.meta.url))
const DOCTOR = new URL('../scripts/doctor/orch-doctor.ts', import.meta.url).href
const SLUG = 'jon890/fos-skills'
const A = { id: 'env-a', name: '개인 맥', environment: 'mac-a', coordinator: 'term_aaaa', device: 'DEVICE-A' }
const B = { id: 'env-b', name: '회사 맥', environment: 'mac-b', coordinator: 'term_bbbb', device: 'DEVICE-B' }
const MIN = 60_000
// 인계 기록의 시각은 실제 시계로 적힌다. 틱에 넣는 시각을 지금 기준으로 둬 둘이 어긋나지 않게 한다
const T0 = Date.now()
const FOLDER = 'docs/features/a'

const roots: string[] = []
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

type Mac = { repo: string; board: string; env: NodeJS.ProcessEnv; machine: string; machineConfig: string }
type World = { root: string; a: Mac; b: Mac; gh: string; box: string }
type Wait = Record<string, unknown> & { id: string; item?: string; distributeNote?: string }
type Tick = { notices: Array<{ kind: string; text: string }>; log: string[] }

function exe(file: string, text: string): string {
  writeFileSync(file, text)
  chmodSync(file, 0o755)
  return file
}

// 맥 A 는 분배를 켰고 맥 B(상한 2)를 후보로 둔다. 맥 B 는 받기만 한다. 보드 항목 feat-a 는 이슈 7 을 맥 A 가 맡았고 브랜치가 없다
function world(): World {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'distribute-')))
  roots.push(root)
  const bare = join(root, 'origin.git')
  git(root, 'init', '-q', '--bare', bare)
  const ssh = exe(join(root, 'ssh'), `#!/bin/sh\nfor last; do :; done\nexec sh -c "$(printf '%s' "$last" | sed "s#'jon890/fos-skills.git'#'${bare}'#")"\n`)
  const gh = join(root, 'gh-state.json')
  writeFileSync(gh, JSON.stringify(fakeGhState(
    { [KEY]: { title: '두 맥 인계', state: 'open', comments: [{ id: 1, ...claimMarker('jon890', A) }] } },
    { repos: { [SLUG]: { visibility: 'public', owner: 'jon890', default_branch: 'main' } }, files: {} },
  )))
  const box = join(root, 'box.json')
  writeFileSync(box, JSON.stringify({ next: 1, messages: [] }))
  const ghBin = exe(join(root, 'gh'), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${FAKE_GH}" "$@"\n`)
  const orcaBin = exe(join(root, 'orca'), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${FAKE_ORCA}" "$@"\n`)
  writeFileSync(join(root, 'words.txt'), 'secretword\n')
  const mac = (self: typeof A, peer: typeof A, name: string): Mac => {
    const repo = join(root, name)
    git(root, 'init', '-q', repo)
    git(repo, 'remote', 'add', 'origin', 'git@github.com:jon890/fos-skills.git')
    mkdirSync(join(repo, '.orch'))
    writeFileSync(join(repo, '.orch', 'peer-boundary.json'), JSON.stringify({ version: 1, peers: [{ id: peer.id, environment: peer.environment, coordinator: peer.coordinator }] }))
    const policy = join(root, `${name}-policy.json`)
    writeFileSync(policy, JSON.stringify({
      version: 1, role: 'personal', owner: 'jon890', self: { id: self.id, name: self.name },
      peers: [{ id: peer.id, names: [peer.environment], addresses: ['100.64.0.9'] }],
      repos: [{ repo: SLUG, peer: peer.id, coordinators: [peer.coordinator] }],
    }))
    const board = join(repo, '.orch', 'board.json')
    writeFileSync(board, JSON.stringify({ items: [] }))
    const machine = join(root, `${name}-machine`)
    const machineConfig = join(root, `${name}-machine.json`)
    const env: NodeJS.ProcessEnv = {
      ...process.env, GH: ghBin, ORCA: orcaBin, FAKE_GH_STATE: gh, FAKE_ORCA_BOX: box, FAKE_ORCA_ENV: self.environment, FAKE_ORCA_SELF: self.coordinator, FAKE_ORCA_DEVICE: self.device,
      ORCH_MULTI_MAC_POLICY: policy, ORCH_OUTPUT: 'short', ORCH_PRIVATE_WORDS: join(root, 'words.txt'), GIT_SSH_COMMAND: ssh, ORCH_GH_CACHE: '0',
      ORCH_MACHINE_DIR: machine, ORCH_MACHINE_CONFIG: machineConfig, CLAUDECODE: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    }
    for (const key of ['ORCA_TERMINAL_HANDLE', 'BOARD_BIN', 'ORCH_DIR', 'FAKE_GH_LOGIN', 'FAKE_ORCA_FAIL', 'GIT_DIR', 'ORCH_SESSION_CWD']) delete env[key]
    return { repo, board, env, machine, machineConfig }
  }
  const a = mac(A, B, 'mac-a')
  const b = mac(B, A, 'mac-b')
  gitA({ root, a, b, gh, box }, a.repo, 'commit', '-q', '--allow-empty', '-m', 'init')
  gitA({ root, a, b, gh, box }, a.repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
  writeFileSync(join(a.repo, '.orch', 'config.json'), JSON.stringify({ distribute: { enabled: true } }))
  writeFileSync(a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id }] } }))
  writeFileSync(a.board, JSON.stringify({ items: [{ id: 'feat-a', title: '두 맥 인계', status: 'wait', issue: ISSUE, claim: '맡음: jon890 / 개인 맥' }] }))
  return { root, a, b, gh, box }
}

function gitA(w: World, cwd: string, ...args: string[]): string {
  const done = spawnSync('git', args, { cwd, env: w.a.env, encoding: 'utf8' })
  assert.equal(done.status, 0, done.stderr)
  return done.stdout.trim()
}

const node = (mac: Mac, script: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], { cwd: mac.repo, env: { ...mac.env, ...extra }, encoding: 'utf8' })

function tick(mac: Mac, minutes: number, extra: NodeJS.ProcessEnv = {}): Tick {
  const done = node(mac, DRIVER, ['tick', mac.repo, 'run_main', String(T0 + minutes * MIN)], extra)
  assert.equal(done.status, 0, done.stdout + done.stderr)
  return JSON.parse(done.stdout.trim().split('\n').at(-1)!)
}

const waitFile = (mac: Mac) => join(mac.repo, '.orch', 'queue', 'launch-wait.json')
const waits = (mac: Mac): Wait[] => existsSync(waitFile(mac)) ? JSON.parse(readFileSync(waitFile(mac), 'utf8')) : []
// 대기 목록에 새 띄우기를 minutes 분에 등록한 것처럼 넣는다
function enqueue(mac: Mac, id: string, item: string | undefined, minutes = 0, extra: Record<string, unknown> = {}): void {
  mkdirSync(join(mac.repo, '.orch', 'queue'), { recursive: true })
  const row = { id, command: 'launch', spec: join(mac.repo, `${id}.md`), args: ['--spec', `${id}.md`], cwd: mac.repo, registeredAt: T0 + minutes * MIN, notifiedAt: null, ...(item ? { item } : {}), ...extra }
  writeFileSync(waitFile(mac), JSON.stringify([...waits(mac), row]))
}
const items = (mac: Mac) => JSON.parse(readFileSync(mac.board, 'utf8')).items as Array<Record<string, unknown>>
const setItems = (mac: Mac, rows: Array<Record<string, unknown>>) => writeFileSync(mac.board, JSON.stringify({ items: rows }))
const box = (w: World) => JSON.parse(readFileSync(w.box, 'utf8')).messages as Array<{ id: string; to: string; subject: string; body: string }>
const ghState = (w: World) => JSON.parse(readFileSync(w.gh, 'utf8')) as { issues: Record<string, { title: string; state?: string; body?: string; comments: Array<{ body: string }> }>; calls: string[] }
const patchGh = (w: World, edit: (state: ReturnType<typeof ghState>) => void) => { const state = ghState(w); edit(state); writeFileSync(w.gh, JSON.stringify(state)) }
const ledger = (mac: Mac) => {
  try {
    return JSON.parse(readFileSync(join(mac.machine, 'distribute', 'ledger.json'), 'utf8')).rows as Array<Record<string, unknown>>
  } catch {
    return []
  }
}
const kinds = (t: Tick) => t.notices.map((n) => n.kind)
const syncB = (w: World) => node(w.b, HANDOFF, ['--sync', '--run', 'run_b', '--repo', w.b.repo, '--board', w.b.board])

describe('기다린 기능을 다른 인스턴스로 넘긴다', () => {
  test('대기 10분이 되기 전에는 넘기지 않고, 10분이 되면 인계를 보내고 대기 항목을 지우고 코디네이터에게 알린다', () => {
    const w = world()
    enqueue(w.a, 'w1', 'feat-a', 0, { stage: 'implementation 1/2' })
    const early = tick(w.a, 9)
    assert.deepEqual(early.notices, [])
    assert.equal(box(w).length, 0)
    assert.equal(waits(w.a).length, 1)

    const due = tick(w.a, 10)
    assert.deepEqual(kinds(due), ['DISTRIBUTED'])
    const [record] = readRecords(w.a.repo)
    assert.equal(due.notices[0].text, `feat-a ${B.id} ${record.id}`, '어느 기능을 어느 인스턴스로 넘겼는지 알린다')
    assert.equal(record.auto, true)
    assert.equal(record.state, 'sent')
    assert.deepEqual([record.branch, record.commit], ['', ''], '브랜치가 없는 기능은 브랜치 없이 넘긴다')
    const [mail] = box(w)
    assert.equal(mail.to, B.environment)
    assert.match(mail.body, /\n---\n자동 인계: 이 맥 대기 10분\. 다음 단계 implementation 1\/2\.$/)
    assert.deepEqual(waits(w.a), [], '넘긴 기능의 대기 항목을 지운다')
    assert.deepEqual(ledger(w.a).map((row) => [row.instance, row.item, row.handoff]), [[B.id, 'feat-a', record.id]])

    // 받는 인스턴스는 두 맥 인계 절차로 보드에 올리고 맡는다. 이 맥은 회신을 받으면 원본을 내린다
    const received = syncB(w)
    assert.match(received.stdout, /^HANDOFF-RECEIVED issue-7 /m)
    const done = tick(w.a, 11)
    assert.deepEqual(kinds(done), ['HANDOFF-DONE'])
    assert.equal(items(w.a).length, 0)
    assert.equal(ledger(w.a)[0].endedAt, undefined, '이슈가 닫히기 전에는 넘겨 둔 기능으로 센다')
  })

  test('분배를 켜지 않은 저장소는 아무리 기다려도 넘기지 않고 상대에게 아무것도 보내지 않는다', () => {
    const w = world()
    rmSync(join(w.a.repo, '.orch', 'config.json'))
    enqueue(w.a, 'w1', 'feat-a')
    const done = tick(w.a, 120)
    assert.deepEqual(done.notices, [])
    assert.equal(box(w).length, 0)
    assert.equal(waits(w.a).length, 1)
    assert.equal(ghState(w).calls.length, 0, 'GitHub 도 부르지 않는다')
  })

  test('이슈가 없는 기능은 보드 항목 제목으로 이슈를 만들어 맡은 뒤 넘긴다', () => {
    const w = world()
    setItems(w.a, [{ id: 'feat-b', title: '이슈 없는 기능', status: 'wait' }])
    enqueue(w.a, 'w1', 'feat-b')
    const done = tick(w.a, 10)
    assert.deepEqual(kinds(done), ['DISTRIBUTED'])
    const created = ghState(w).issues[`${SLUG}#8`]
    assert.equal(created.title, '이슈 없는 기능')
    assert.equal(items(w.a)[0].issue, `https://github.com/${SLUG}/issues/8`)
    assert.match(box(w)[0].body, new RegExp(`^issue: https://github.com/${SLUG}/issues/8$`, 'm'))
    assert.equal(ledger(w.a)[0].issue, `https://github.com/${SLUG}/issues/8`)
  })

  test('제목이 비공개 낱말에 걸리면 이슈를 만들지 않고 넘기지 않으며 한 번만 알린다', () => {
    const w = world()
    setItems(w.a, [{ id: 'feat-b', title: 'SecretWord 연동', status: 'wait' }])
    enqueue(w.a, 'w1', 'feat-b')
    const held = tick(w.a, 10)
    assert.deepEqual(kinds(held), ['DISTRIBUTE-HELD'])
    assert.match(held.notices[0].text, /^feat-b issue ISSUE-LEAK feat-b: 제목$/)
    assert.equal(box(w).length, 0)
    assert.equal(waits(w.a).length, 1, '이 맥 대기 목록에서 계속 기다린다')
    assert.deepEqual(ledger(w.a), [], '예약을 지운다')
    assert.deepEqual(tick(w.a, 11).notices, [], '같은 이유는 다시 알리지 않는다')
  })

  test('인스턴스가 상한에 차면 넘기지 않고 기다리다가, 넘긴 기능의 이슈가 닫히면 다음 기능을 넘긴다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, max: 1 }] } }))
    setItems(w.a, [...items(w.a), { id: 'feat-b', title: '둘째 기능', status: 'wait' }])
    enqueue(w.a, 'w1', 'feat-a', 0)
    enqueue(w.a, 'w2', 'feat-b', 1)
    assert.match(tick(w.a, 20).notices[0].text, /^feat-a env-b /, '한 틱에 한 기능만, 먼저 등록한 기능부터 넘긴다')
    assert.equal(waits(w.a).length, 1)
    const full = tick(w.a, 21)
    assert.deepEqual(kinds(full), ['DISTRIBUTE-HELD'])
    assert.match(full.notices[0].text, /^feat-b full .*env-b 1\/1/)
    assert.equal(waits(w.a)[0].distributeNote?.split(' ')[0], 'full')
    assert.deepEqual(tick(w.a, 22).notices, [], '상한에 찬 동안 같은 이유를 다시 알리지 않는다')
    assert.equal(box(w).length, 1)

    patchGh(w, (state) => { state.issues[KEY].state = 'closed' })
    const next = tick(w.a, 30)
    assert.deepEqual(kinds(next), ['DISTRIBUTED'])
    assert.match(next.notices[0].text, /^feat-b env-b /)
    assert.equal(ledger(w.a).find((row) => row.item === 'feat-a')?.endReason, 'issue-closed')
    assert.equal(ledger(w.a).filter((row) => !row.endedAt).length, 1)
  })

  test('두 저장소의 루프가 같은 인스턴스를 동시에 골라도 상한을 넘겨 예약하지 않는다', async () => {
    const w = world()
    const picks = await Promise.all(['repo-1', 'repo-2', 'repo-3', 'repo-4', 'repo-5', 'repo-6'].map((key) => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', DRIVER, 'reserve', key, 'feat-a', '2'], { env: w.a.env })
      let out = ''
      child.stdout.on('data', (chunk) => { out += String(chunk) })
      child.on('error', reject)
      child.on('close', () => resolve(out.trim()))
    })))
    assert.deepEqual(picks.sort(), ['env-b', 'env-b', 'full', 'full', 'full', 'full'])
    assert.equal(ledger(w.a).length, 2)
  })

  test('다른 저장소가 넘긴 기능의 장부 줄은 이 저장소의 인계 기록에 없어도 끝내지 않는다', () => {
    const w = world()
    mkdirSync(join(w.a.machine, 'distribute'), { recursive: true })
    const at = new Date(T0 - 60 * MIN).toISOString()
    writeFileSync(join(w.a.machine, 'distribute', 'ledger.json'), JSON.stringify({ id: 'g1', rows: [
      { instance: B.id, repo: w.b.repo, item: 'other-a', handoff: 'ho-other', recordedAt: at },
      { instance: B.id, repo: w.b.repo, item: 'other-b', recordedAt: at },
    ] }))
    tick(w.a, 15)
    assert.deepEqual(ledger(w.a).map((row) => [row.item, row.endedAt ?? null]), [['other-a', null], ['other-b', null]])
  })

  test('죽은 프로세스가 오래전에 남긴 장부 잠금은 회수하고 예약한다', () => {
    const w = world()
    const dir = join(String(w.a.env.ORCH_MACHINE_DIR), 'distribute')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'lock'), JSON.stringify({ pid: 999_999, identity: 'gone', token: 't' }))
    const old = (Date.now() - 60_000) / 1000
    utimesSync(join(dir, 'lock'), old, old)
    const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', DRIVER, 'reserve', 'repo-1', 'feat-a', '2'], { env: w.a.env, encoding: 'utf8' })
    assert.equal(done.stdout.trim(), 'env-b', done.stderr)
    assert.equal(ledger(w.a).length, 1)
  })

  const refusals: Array<[string, (w: World) => void, RegExp]> = [
    ['이 맥에서 일하는 worker 가 있는 기능', (w) => setItems(w.a, [{ ...items(w.a)[0], workers: [{ worktree: join(w.root, 'none'), role: 'impl', status: 'working' }] }]), /^feat-a working /],
    ['push 하지 않은 로컬 브랜치가 있는 기능', (w) => { gitA(w, w.a.repo, 'branch', 'feat/local'); setItems(w.a, [{ ...items(w.a)[0], branch: 'feat/local' }]) }, /^feat-a unpushed GitHub 에 feat\/local 브랜치가 없다/],
    ['다른 인스턴스가 이슈를 맡은 기능', (w) => patchGh(w, (state) => { state.issues[KEY].comments = [{ id: 1, ...claimMarker('jon890', B) }] as never }), /^feat-a not-ours /],
    ['이어 띄우는 요청', (w) => { writeFileSync(waitFile(w.a), JSON.stringify(waits(w.a).map((row) => ({ ...row, command: 'resume', resumeDispatch: 'ctx_1' })))) }, /^feat-a not-new /],
    ['보드 항목을 찾지 못한 띄우기', (w) => { writeFileSync(waitFile(w.a), JSON.stringify(waits(w.a).map(({ item: _item, ...row }) => row))) }, /^w1 no-item /],
    ['인계 준비 표시가 있는 기능', (w) => { assert.equal(node(w.a, HANDOFF, ['feat-a', '--on', B.environment, '--prepare', '--repo', w.a.repo, '--board', w.a.board]).status, 0) }, /^feat-a handoff /],
    ['기능 폴더가 다른 저장소에 있는 기능', (w) => setItems(w.a, [{ ...items(w.a)[0], 'feature-repo': w.b.repo }]), /^feat-a other-repo /],
  ]
  for (const [name, arrange, expected] of refusals) {
    test(`넘길 수 없는 기능은 넘기지 않고 이유를 한 번 알린다: ${name}`, () => {
      const w = world()
      enqueue(w.a, 'w1', 'feat-a')
      arrange(w)
      const held = tick(w.a, 15)
      assert.deepEqual(kinds(held), ['DISTRIBUTE-HELD'])
      assert.match(held.notices[0].text, expected)
      assert.equal(box(w).length, 0)
      assert.equal(waits(w.a).length, 1)
      assert.deepEqual(tick(w.a, 16).notices, [])
    })
  }

  test('커밋하지 않은 변경이 있는 기능 워크트리가 있으면 넘기지 않는다', () => {
    const w = world()
    const worktree = join(w.root, 'wt-a')
    gitA(w, w.a.repo, 'worktree', 'add', '-q', '-b', 'feat/a', worktree)
    writeFileSync(join(worktree, 'dirty.txt'), 'x')
    enqueue(w.a, 'w1', 'feat-a', 0, { worktree })
    assert.match(tick(w.a, 15).notices[0].text, /^feat-a dirty /)
  })

  test('끝난 worker 가 다른 브랜치의 워크트리에 커밋하지 않은 변경을 남겼으면 넘기지 않는다. 보드는 워크트리를 폴더 이름으로만 적는다', () => {
    const w = world()
    const worktree = join(w.root, 'wt-old')
    gitA(w, w.a.repo, 'worktree', 'add', '-q', '-b', 'feat/old', worktree)
    writeFileSync(join(worktree, 'dirty.txt'), 'x')
    setItems(w.a, [{ ...items(w.a)[0], workers: [{ worktree: 'wt-old', branch: 'feat/old', role: 'impl', status: 'done' }] }])
    enqueue(w.a, 'w1', 'feat-a')
    const held = tick(w.a, 15)
    assert.deepEqual(kinds(held), ['DISTRIBUTE-HELD'])
    assert.match(held.notices[0].text, /^feat-a dirty /)
    assert.equal(box(w).length, 0)
  })
})

describe('분배 설정과 경계', () => {
  test('머신 정책이 이 저장소에 허용하지 않았거나 등록하지 않은 인스턴스는 후보에서 빼고 인계를 부르지 않는다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: 'env-z' }] } }))
    enqueue(w.a, 'w1', 'feat-a')
    const done = tick(w.a, 15)
    assert.deepEqual(kinds(done), ['DISTRIBUTE-CONFIG', 'DISTRIBUTE-HELD'])
    assert.match(done.notices[0].text, /env-z: 머신 정책이 이 저장소에 허용한 상대가 아니다/)
    assert.match(done.notices[1].text, /^feat-a no-candidate /)
    assert.equal(box(w).length, 0)
    assert.deepEqual(tick(w.a, 16).notices, [], '같은 설정 문제는 한 번만 알린다')
  })

  test('doctor 는 분배를 켠 저장소의 후보에서 빠진 인스턴스를 알리고, 분배를 끈 저장소에서는 아무것도 내지 않는다', () => {
    const w = world()
    const lines = (mac: Mac) => {
      const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e',
        `import { distributeLines } from ${JSON.stringify(DOCTOR)}\nfor (const line of distributeLines(${JSON.stringify(mac.repo)})) console.log(line)`], { cwd: mac.repo, env: mac.env, encoding: 'utf8' })
      assert.equal(done.status, 0, done.stderr)
      return done.stdout.trim().split('\n').filter(Boolean)
    }
    assert.deepEqual(lines(w.a), [])
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id }, { id: 'env-z' }] } }))
    assert.deepEqual(lines(w.a), ['DISTRIBUTE-INSTANCE-SKIPPED env-z 머신 정책이 이 저장소에 허용한 상대가 아니다'])
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { wait_min: 0 } }))
    assert.match(lines(w.a)[0], /^DISTRIBUTE-CONFIG 머신 설정의 distribute 절이 틀려/)
    assert.deepEqual(lines(w.b), [], '분배를 켜지 않은 저장소')
  })

  test('저장소가 고른 인스턴스가 머신 설정에 없으면 후보에서 뺀다', () => {
    const w = world()
    writeFileSync(join(w.a.repo, '.orch', 'config.json'), JSON.stringify({ distribute: { enabled: true, instances: ['env-none'] } }))
    enqueue(w.a, 'w1', 'feat-a')
    const done = tick(w.a, 15)
    assert.match(done.notices[0].text, /env-none: 머신 설정 distribute\.instances 에 없다/)
    assert.equal(box(w).length, 0)
  })

  test('머신 설정의 분배 절이 틀리면 분배만 하지 않고 이유를 한 번 알린다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ capacity: { worker_max: 4 }, distribute: { instances: 'env-b' } }))
    enqueue(w.a, 'w1', 'feat-a')
    const done = tick(w.a, 15)
    assert.deepEqual(kinds(done), ['DISTRIBUTE-CONFIG'])
    assert.match(done.notices[0].text, /머신 설정의 distribute 절이 틀려 분배하지 않는다.*distribute\.instances: 배열이어야 한다/)
    assert.deepEqual(tick(w.a, 16).notices, [])
    assert.equal(waits(w.a).length, 1)
  })

  test('검증한 에이전트 세션이 띄우지 않은 루프는 상대에게 보내지 못하고 이유를 알린다', () => {
    const w = world()
    enqueue(w.a, 'w1', 'feat-a')
    const env = { ...w.a.env }
    delete env.CLAUDECODE
    const done = tick({ ...w.a, env }, 15)
    assert.equal(done.notices[0].kind, 'DISTRIBUTE-CONFIG')
    assert.match(done.notices[0].text, /정식 경계를 확인한 에이전트/)
    assert.equal(box(w).length, 0)
    assert.equal(waits(w.a).length, 1)
  })
})

describe('회신이 없는 인계와 넘긴 수', () => {
  test('보낸 뒤 30분 동안 회신이 없으면 같은 인계를 한 번 다시 보내고, 다시 30분 뒤 한 번 알린다', () => {
    const w = world()
    enqueue(w.a, 'w1', 'feat-a')
    assert.deepEqual(kinds(tick(w.a, 10)), ['DISTRIBUTED'])
    const sentAt = (Date.parse(readRecords(w.a.repo)[0].recordedAt!) - T0) / MIN
    assert.deepEqual(tick(w.a, sentAt + 29).notices, [])
    const again = tick(w.a, sentAt + 30)
    assert.deepEqual(kinds(again), ['DISTRIBUTE-RESENT'])
    assert.equal(box(w).length, 2)
    assert.equal(box(w)[1].subject, box(w)[0].subject, '같은 번호로 다시 보낸다')
    assert.equal(box(w)[1].body, box(w)[0].body, '같은 본문으로 다시 보낸다')
    assert.deepEqual(tick(w.a, sentAt + 59).notices, [])
    const silent = tick(w.a, sentAt + 60)
    assert.deepEqual(kinds(silent), ['DISTRIBUTE-NO-REPLY'])
    assert.match(silent.notices[0].text, /^feat-a ho-\S+ mac-b /)
    assert.deepEqual(tick(w.a, sentAt + 200).notices, [], '다시 보내기도 알림도 한 번뿐이다')
    assert.equal(box(w).length, 2)
    assert.equal(readRecords(w.a.repo)[0].state, 'sent', '자동으로 인계를 거두지 않는다')
    assert.equal(items(w.a)[0].handoff, readRecords(w.a.repo)[0].id)
  })

  test('사람이 직접 보낸 인계는 루프가 다시 보내지 않지만 넘긴 수에는 센다', () => {
    const w = world()
    const sent = node(w.a, HANDOFF, ['feat-a', '--on', B.environment, '--summary', '사람이 직접 넘긴다.', '--repo', w.a.repo, '--board', w.a.board])
    assert.equal(sent.status, 0, sent.stdout + sent.stderr)
    const sentAt = (Date.parse(readRecords(w.a.repo)[0].recordedAt!) - T0) / MIN
    assert.deepEqual(tick(w.a, sentAt + 90).notices, [])
    assert.equal(box(w).length, 1)
    const status = node(w.a, STATUS, [])
    assert.match(status.stdout, /^DISTRIBUTE env-b 1\/2$/m)
  })

  test('전송에 실패한 인계는 기록을 남기고 대기 항목을 지운 뒤, 30분 뒤 같은 번호로 이어 보낸다', () => {
    const w = world()
    enqueue(w.a, 'w1', 'feat-a')
    const failed = tick(w.a, 10, { FAKE_ORCA_FAIL: '1' })
    assert.deepEqual(kinds(failed), ['DISTRIBUTED'])
    assert.match(failed.notices[0].text, /보내지 못해 30분 뒤 다시 보낸다/)
    const [record] = readRecords(w.a.repo)
    assert.equal(record.state, 'recorded')
    assert.deepEqual(waits(w.a), [], '기록이 남은 기능은 이 맥에서 띄우지 않는다')
    assert.equal(ledger(w.a)[0].handoff, record.id)
    const sentAt = (Date.parse(record.recordedAt!) - T0) / MIN
    const retried = tick(w.a, sentAt + 30)
    assert.deepEqual(kinds(retried), ['DISTRIBUTE-RESENT'])
    assert.equal(readRecords(w.a.repo)[0].state, 'sent')
    assert.equal(box(w).length, 1)
    assert.match(box(w)[0].subject, new RegExp(record.id))
  })

  test('상태 명령은 인스턴스마다 넘겨 둔 기능 수와 상한, 기능마다 회신 여부를 보여 준다', () => {
    const w = world()
    assert.match(node(w.a, STATUS, []).stdout, /^DISTRIBUTE env-b 0\/2$/m)
    enqueue(w.a, 'w1', 'feat-a')
    tick(w.a, 10)
    const before = node(w.a, STATUS, [])
    assert.equal(before.status, 0, before.stderr)
    assert.match(before.stdout, /^DISTRIBUTE env-b 1\/2$/m)
    assert.match(before.stdout, new RegExp(`^  ${w.a.repo} feat-a ${ISSUE} \\S+ 회신 없음$`, 'm'))
    syncB(w)
    tick(w.a, 11)
    assert.match(node(w.a, STATUS, []).stdout, / 회신함$/m)
    const json = JSON.parse(node(w.a, STATUS, ['--json']).stdout)
    assert.deepEqual([json.instances[0].id, json.instances[0].open, json.instances[0].max], [B.id, 1, 2])
  })

  test('넘김 장부를 잃으면 끝나지 않은 보낸 기록으로 줄을 다시 만든다', () => {
    const w = world()
    enqueue(w.a, 'w1', 'feat-a')
    tick(w.a, 10)
    const [record] = readRecords(w.a.repo)
    rmSync(join(w.a.machine, 'distribute'), { recursive: true })
    tick(w.a, 12)
    assert.deepEqual(ledger(w.a).map((row) => [row.instance, row.item, row.handoff, row.recordedAt]), [[B.id, 'feat-a', record.id, record.recordedAt]])
  })

  test('루프가 죽어 남은 예약은 10분 뒤 인계 기록이 없으면 지운다', () => {
    const w = world()
    assert.equal(node(w.a, DRIVER, ['reserve', w.a.repo, 'feat-a', '2']).stdout.trim(), 'env-b')
    const reservedAt = (Date.parse(String(ledger(w.a)[0].recordedAt)) - T0) / MIN
    tick(w.a, reservedAt + 5)
    assert.equal(ledger(w.a).length, 1)
    tick(w.a, reservedAt + 11)
    assert.deepEqual(ledger(w.a), [])
  })
})

describe('받은 기능과 사람 없는 인스턴스', () => {
  // 맥 B 도 분배를 켜고 맥 A 를 후보로 둔다
  const enableB = (w: World) => {
    writeFileSync(join(w.b.repo, '.orch', 'config.json'), JSON.stringify({ distribute: { enabled: true } }))
    writeFileSync(w.b.machineConfig, JSON.stringify({ distribute: { instances: [{ id: A.id }] } }))
  }

  test('받는 인스턴스의 루프는 받은 기능을 보드에 올리고 알리며, 넘겨받은 기능을 다시 넘기지 않는다', () => {
    const w = world()
    enableB(w)
    enqueue(w.a, 'w1', 'feat-a')
    tick(w.a, 10)
    const received = tick(w.b, 11)
    assert.deepEqual(kinds(received), ['HANDOFF-RECEIVED'])
    assert.match(received.notices[0].text, /^issue-7 ho-/)
    assert.equal(items(w.b)[0].id, 'issue-7')
    // 받은 기능을 이 인스턴스가 자기 대기 목록에서 오래 기다려도 원래 맥으로 되넘기지 않는다
    enqueue(w.b, 'b1', 'issue-7', 12)
    const held = tick(w.b, 40)
    assert.deepEqual(kinds(held), ['DISTRIBUTE-HELD'])
    assert.match(held.notices[0].text, /^issue-7 received /)
    assert.equal(box(w).filter((m) => m.to === A.environment && m.subject.startsWith('[orch 인계] ')).length, 0)
  })

  test('넘길 인스턴스를 적지 않은 받기 전용 인스턴스도 받은 기능을 보드에 올리고, 자기 대기 기능은 넘기지 않는다', () => {
    const w = world()
    writeFileSync(join(w.b.repo, '.orch', 'config.json'), JSON.stringify({ distribute: { enabled: true } }))
    writeFileSync(w.b.machineConfig, JSON.stringify({}))
    enqueue(w.a, 'w1', 'feat-a')
    tick(w.a, 10)
    const received = tick(w.b, 11)
    assert.deepEqual(kinds(received), ['HANDOFF-RECEIVED'])
    assert.equal(items(w.b)[0].id, 'issue-7')
    enqueue(w.b, 'b1', 'issue-7', 12)
    assert.deepEqual(tick(w.b, 40).notices, [])
  })

  test('되돌아온 기능은 되돌아온 뒤 새로 등록한 띄우기부터 다시 넘긴다', () => {
    const w = world()
    enqueue(w.a, 'w1', 'feat-a')
    tick(w.a, 10)
    syncB(w)
    tick(w.a, 11)
    // 받는 맥이 질문이 생겨 같은 기능을 되돌린다
    const back = node(w.b, HANDOFF, ['issue-7', '--on', A.environment, '--summary', '질문이 생겨 되돌린다.', '--repo', w.b.repo, '--board', w.b.board])
    assert.equal(back.status, 0, back.stdout + back.stderr)
    const returned = tick(w.a, 12)
    assert.deepEqual(kinds(returned), ['HANDOFF-RECEIVED'])
    assert.equal(ledger(w.a)[0].endReason, 'returned', '되돌아온 기능은 넘긴 수에서 뺀다')
    const returnedAt = (Date.parse(readRecords(w.a.repo).find((r) => r.role === 'receive')!.recordedAt!) - T0) / MIN
    // 되돌아오기 전에 등록해 둔 띄우기는 다시 넘기지 않는다
    enqueue(w.a, 'old', 'issue-7', returnedAt - 1)
    assert.match(tick(w.a, returnedAt + 20).notices[0].text, /^issue-7 received 되돌아오기 전에 등록한 띄우기/)
    // 코디네이터가 답을 받은 뒤 새로 띄우면 그 등록부터 다시 넘긴다
    writeFileSync(waitFile(w.a), '[]')
    syncB(w)
    enqueue(w.a, 'new', 'issue-7', returnedAt + 1)
    const again = tick(w.a, returnedAt + 30)
    assert.deepEqual(kinds(again), ['DISTRIBUTED'], JSON.stringify(again))
  })

  test('사람 없는 인스턴스에는 확인한 스펙과 기술 설계가 기준 브랜치에 있고 다음 단계가 구현이나 검증인 기능만 넘긴다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    setItems(w.a, [{ ...items(w.a)[0], feature: FOLDER }])
    const commit = (files: Record<string, string>, message: string) => {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(w.a.repo, FOLDER), { recursive: true })
        writeFileSync(join(w.a.repo, FOLDER, name), text)
      }
      gitA(w, w.a.repo, 'add', FOLDER)
      gitA(w, w.a.repo, 'commit', '-q', '-m', message)
      gitA(w, w.a.repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
    }
    // 스펙을 아직 확인하지 않았다
    commit({ 'spec.md': '# 기능 A\n\n## 목표\n\n목표 첫 문장이다. 둘째 문장이다.\n' }, 'spec')
    enqueue(w.a, 'w1', 'feat-a', 0, { stage: 'implementation 1/1' })
    const undecided = tick(w.a, 10)
    assert.deepEqual(kinds(undecided), ['DISTRIBUTE-HELD'])
    assert.match(undecided.notices[0].text, /^feat-a needs-decision /)
    // 날짜 없는 확인 줄과 설계만 있으면 확인한 스펙이 아니다
    commit({ 'spec.md': '# 기능 A\n\n확인:\n\n## 목표\n\n목표 첫 문장이다. 둘째 문장이다.\n', 'design.md': '# 기술 설계\n' }, 'empty confirm')
    assert.deepEqual(tick(w.a, 10.5).notices, [], '이유가 같으면 다시 알리지 않는다')
    assert.equal(box(w).length, 0)
    gitA(w, w.a.repo, 'rm', '-q', join(FOLDER, 'design.md'))
    // 확인한 스펙만 있고 기술 설계가 없다
    commit({ 'spec.md': '# 기능 A\n\n확인: 2026-12-07\n\n## 목표\n\n목표 첫 문장이다. 둘째 문장이다.\n' }, 'confirm')
    assert.deepEqual(tick(w.a, 11).notices, [], '이유가 같으면 다시 알리지 않는다')
    assert.equal(box(w).length, 0)
    // 기술 설계까지 기준 브랜치에 올라오면 넘긴다
    commit({ 'design.md': '# 기술 설계\n' }, 'design')
    const sent = tick(w.a, 12)
    assert.deepEqual(kinds(sent), ['DISTRIBUTED'])
    assert.match(box(w)[0].body, /다음 단계 implementation 1\/1\. 목표 첫 문장이다\. 둘째 문장이다\.$/, '요약에 스펙 목표의 앞 두 문장을 붙인다')
  })

  test('사람 없는 인스턴스는 다음 단계가 스펙이나 기술 설계인 기능을 받지 않는다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    enqueue(w.a, 'w1', 'feat-a', 0, { stage: 'technical-design' })
    assert.match(tick(w.a, 10).notices[0].text, /^feat-a needs-decision /)
    assert.equal(box(w).length, 0)
  })
})
