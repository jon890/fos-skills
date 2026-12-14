// 맥 사이 인계 테스트(handoff-*.spec.ts)가 함께 쓰는 준비 도구다. 두 임시 저장소, 대역 gh, 가짜 orca CLI 를 만들고 board-handoff.ts 를 띄운다.
// 두 저장소의 origin 은 git@github.com:jon890/fos-skills.git 이고, 가짜 ssh 가 같은 임시 bare 저장소로 이어 준다.
// 테스트가 46개로 늘어 한 파일이 4분 가까이 걸리자, 실행기가 묶음을 동시에 돌리도록 파일을 나누며 이 파일로 뺐다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { judgeClaims } from '../../scripts/lib/distribution/claims.ts'
import { readRecords, writeRecord } from '../../scripts/lib/distribution/handoff-records.ts'
import { claimMarker, fakeGhState, git, ISSUE, KEY } from './claims-fake-gh.ts'
import { POLICY } from '../fixtures/multi-mac.ts'

const FAKE_GH = fileURLToPath(new URL('./claims-fake-gh.ts', import.meta.url))
const FAKE_ORCA = fileURLToPath(new URL('./handoff-fake-orca.ts', import.meta.url))
const SCRIPT = fileURLToPath(new URL('../../scripts/board/board-handoff.ts', import.meta.url))
export const ADDRESS_DRIVER = fileURLToPath(new URL('./address-notice-driver.ts', import.meta.url))
export const BOARD = fileURLToPath(new URL('../../../../extensions/work-board/bin/board.ts', import.meta.url))
// coordinator 는 실제처럼 터미널 handle, device 는 Orca 가 다른 맥 메시지의 보낸 쪽 뒤에 붙이는 장치 이름이다
export const A = { id: 'env-a', name: '개인 맥', environment: 'mac-a', coordinator: 'term_aaaa', device: 'DEVICE-A' }
export const B = { id: 'env-b', name: '회사 맥', environment: 'mac-b', coordinator: 'term_bbbb', device: 'DEVICE-B' }
export const SUMMARY = '맡음 판정과 보드 표시를 끝냈다. 다음은 인계 명령의 실패 처리다.'

const roots: string[] = []
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

export type Mac = { repo: string; board: string; env: NodeJS.ProcessEnv }
export type World = { root: string; a: Mac; b: Mac; gh: string; box: string; worktree: string }

function exe(file: string, text: string): string {
  writeFileSync(file, text)
  chmodSync(file, 0o755)
  return file
}

export function world(): World {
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
    for (const key of ['ORCA_TERMINAL_HANDLE', 'ORCH_DIR', 'FAKE_GH_LOGIN', 'FAKE_ORCA_FAIL', 'GIT_DIR']) delete env[key]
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

export const handoff = (mac: Mac, ...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, ...args, '--repo', mac.repo, '--board', mac.board], { cwd: mac.repo, env: mac.env, encoding: 'utf8' })
export const send = (w: World, extra: NodeJS.ProcessEnv = {}, summary = SUMMARY) => handoff({ ...w.a, env: { ...w.a.env, ...extra } }, 'feat-a', '--on', B.environment, '--summary', summary)
export const syncB = (w: World, extra: NodeJS.ProcessEnv = {}) => handoff({ ...w.b, env: { ...w.b.env, ...extra } }, '--sync', '--run', 'run_b')
export const syncA = (w: World) => handoff(w.a, '--sync', '--run', 'run_a')
export const items = (mac: Mac) => JSON.parse(readFileSync(mac.board, 'utf8')).items as Array<Record<string, unknown>>
export const issue = (w: World) => JSON.parse(readFileSync(w.gh, 'utf8')).issues[KEY] as { comments: Array<{ id: number; login: string; body: string }>; assignees: string[] }
export const box = (w: World) => JSON.parse(readFileSync(w.box, 'utf8')).messages as Array<{ id: string; to: string; subject: string; body: string }>
export const ok = (done: ReturnType<typeof spawnSync>) => assert.equal(done.status, 0, `${done.stdout}${done.stderr}`)
export const holder = (w: World) => judgeClaims(issue(w).comments, () => true)


// 두 맥이 서로를 환경과 장치 이름으로 알아보게 머신 정책을 바꾼다(match: "environment")
export function byEnvironment(w: World): void {
  const policy = (self: typeof A, peer: typeof A) => ({
    version: 1, role: 'personal', owner: 'jon890', self: { id: self.id, name: self.name },
    peers: [{ id: peer.id, names: [peer.environment], addresses: [], devices: [peer.device] }],
    repos: [{ repo: 'jon890/fos-skills', peer: peer.id, match: 'environment' }],
  })
  writeFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, JSON.stringify(policy(A, B)))
  writeFileSync(w.b.env.ORCH_MULTI_MAC_POLICY!, JSON.stringify(policy(B, A)))
}

export const rawBox = (w: World) => JSON.parse(readFileSync(w.box, 'utf8')) as { next: number; messages: Array<{ id: string; to: string; target?: string; subject: string; body: string }>; workers?: unknown[]; closed?: string[] }
export const peerConfig = (mac: Mac) => JSON.parse(readFileSync(join(mac.repo, '.orch', 'peer-boundary.json'), 'utf8')) as { peers?: Array<{ id: string; coordinator: string }>; peer?: { coordinator: string } }
export const orcaSend = (mac: Mac, on: string, to: string, text: { subject: string; body: string }, extra: NodeJS.ProcessEnv = {}) =>
  spawnSync(mac.env.ORCA!, ['orchestration', 'send', '--on', on, '--to', to, '--subject', text.subject, '--body', text.body, '--json'], { env: { ...mac.env, ...extra }, encoding: 'utf8' })
export const notifyAddress = (mac: Mac, terminal: string, extra: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ADDRESS_DRIVER, mac.repo, terminal], { cwd: mac.repo, env: { ...mac.env, ...extra }, encoding: 'utf8' })

// A 가 B 로 넘기고 양쪽이 받기를 마친 뒤, B 에 그 브랜치의 워크트리와 일하는 worker 를 둔다. B 는 사람 없는 인스턴스다
export function handedOver(): World & { wtB: string } {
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
// B 의 받은 기록에 맥의 가져오기 요청을 받았다고 적는다. --return 은 그 요청이 있을 때만 돈다
export function pullAsked(w: World): void {
  for (const record of readRecords(w.b.repo)) {
    if (record.role !== 'receive' || record.pullRequestedAt) continue
    writeRecord(w.b.repo, { ...record, pullRequestedAt: new Date().toISOString() })
  }
}
export const giveBack = (w: World, ...args: string[]) => (pullAsked(w), handoff(w.b, 'issue-7', '--return', ...args))
export const remoteLog = (w: World) => spawnSync('git', ['log', '-1', '--format=%s', 'FETCH_HEAD'], { cwd: (spawnSync('git', ['fetch', '-q', 'origin', 'feat/x'], { cwd: w.a.repo, env: w.a.env }), w.a.repo), env: w.a.env, encoding: 'utf8' }).stdout.trim()
export const ledger = (mac: Mac) => JSON.parse(readFileSync(join(mac.env.ORCH_MACHINE_DIR!, 'distribute', 'ledger.json'), 'utf8')).rows as Array<{ endReason?: string }>
