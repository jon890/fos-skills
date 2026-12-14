// 상주 루프의 분배 테스트(distribute-tick*.spec.ts)가 함께 쓰는 준비 도구다. 두 임시 저장소, GitHub 메모리 모델의 상태 파일, 가짜 orca CLI 를 만들고 틱을 자식 프로세스(distribute-driver.ts)로 돌린다.
// 스펙: docs/features/instance-distribution/spec.md 의 REQ1~REQ8, REQ18. 다른 맥에 실제로 접속하지 않는다. 시각은 틱마다 넣는다.
// 테스트가 늘어 한 파일이 1분을 넘자, 실행기가 묶음을 동시에 돌리도록 파일을 나누며 이 파일로 뺐다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { claimMarker, issuesState, git, ISSUE, KEY, viaMemory } from './claims-fixture.ts'

export const FAKE_ORCA = fileURLToPath(new URL('./handoff-fake-orca.ts', import.meta.url))
export const DRIVER = fileURLToPath(new URL('./distribute-driver.ts', import.meta.url))
const HANDOFF = fileURLToPath(new URL('../../scripts/board/board-handoff.ts', import.meta.url))
export const DOCTOR = new URL('../../scripts/doctor/orch-doctor.ts', import.meta.url).href
export const SLUG = 'jon890/fos-skills'
export const A = { id: 'env-a', name: '개인 맥', environment: 'mac-a', coordinator: 'term_aaaa', device: 'DEVICE-A' }
export const B = { id: 'env-b', name: '회사 맥', environment: 'mac-b', coordinator: 'term_bbbb', device: 'DEVICE-B' }
export const MIN = 60_000
// 인계 기록의 시각은 실제 시계로 적힌다. 틱에 넣는 시각을 지금 기준으로 둬 둘이 어긋나지 않게 한다
export const T0 = Date.now()
export const FOLDER = 'docs/features/a'

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

export type Mac = { repo: string; board: string; env: NodeJS.ProcessEnv; machine: string; machineConfig: string }
export type World = { root: string; a: Mac; b: Mac; gh: string; box: string }
export type Wait = Record<string, unknown> & { id: string; item?: string; distributeNote?: string }
export type Tick = { notices: Array<{ kind: string; text: string }>; log: string[] }

export function exe(file: string, text: string): string {
  writeFileSync(file, text)
  chmodSync(file, 0o755)
  return file
}

// 맥 A 는 분배를 켰고 맥 B(상한 2)를 후보로 둔다. 맥 B 는 받기만 한다. 보드 항목 feat-a 는 이슈 7 을 맥 A 가 맡았고 브랜치가 없다
export function world(): World {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'distribute-')))
  roots.push(root)
  const bare = join(root, 'origin.git')
  git(root, 'init', '-q', '--bare', bare)
  const ssh = exe(join(root, 'ssh'), `#!/bin/sh\nfor last; do :; done\nexec sh -c "$(printf '%s' "$last" | sed "s#'jon890/fos-skills.git'#'${bare}'#")"\n`)
  const gh = join(root, 'gh-state.json')
  writeFileSync(
    gh,
    JSON.stringify(
      issuesState(
        { [KEY]: { title: '두 맥 인계', state: 'open', comments: [{ id: 1, ...claimMarker('jon890', A) }] } },
        { repos: { [SLUG]: { visibility: 'public', owner: 'jon890', default_branch: 'main' } }, files: {} },
      ),
    ),
  )
  const box = join(root, 'box.json')
  writeFileSync(box, JSON.stringify({ next: 1, messages: [] }))
  const orcaBin = exe(join(root, 'orca'), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${FAKE_ORCA}" "$@"\n`)
  writeFileSync(join(root, 'words.txt'), 'secretword\n')
  const mac = (self: typeof A, peer: typeof A, name: string): Mac => {
    const repo = join(root, name)
    git(root, 'init', '-q', repo)
    git(repo, 'remote', 'add', 'origin', 'git@github.com:jon890/fos-skills.git')
    mkdirSync(join(repo, '.orch'))
    writeFileSync(join(repo, '.orch', 'peer-boundary.json'), JSON.stringify({ version: 1, peers: [{ id: peer.id, environment: peer.environment, coordinator: peer.coordinator }] }))
    const policy = join(root, `${name}-policy.json`)
    writeFileSync(
      policy,
      JSON.stringify({
        version: 1,
        role: 'personal',
        owner: 'jon890',
        self: { id: self.id, name: self.name },
        peers: [{ id: peer.id, names: [peer.environment], addresses: ['100.64.0.9'] }],
        repos: [{ repo: SLUG, peer: peer.id, coordinators: [peer.coordinator] }],
      }),
    )
    const board = join(repo, '.orch', 'board.json')
    writeFileSync(board, JSON.stringify({ items: [] }))
    const machine = join(root, `${name}-machine`)
    const machineConfig = join(root, `${name}-machine.json`)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GH: join(root, 'no-gh'),
      ORCA: orcaBin,
      GITHUB_ISSUES_STATE: gh,
      FAKE_ORCA_BOX: box,
      FAKE_ORCA_ENV: self.environment,
      FAKE_ORCA_SELF: self.coordinator,
      FAKE_ORCA_DEVICE: self.device,
      ORCH_MULTI_MAC_POLICY: policy,
      ORCH_OUTPUT: 'short',
      ORCH_PRIVATE_WORDS: join(root, 'words.txt'),
      GIT_SSH_COMMAND: ssh,
      ORCH_GH_CACHE: '0',
      ORCH_MACHINE_DIR: machine,
      ORCH_MACHINE_CONFIG: machineConfig,
      CLAUDECODE: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    }
    for (const key of ['ORCA_TERMINAL_HANDLE', 'ORCH_DIR', 'GITHUB_ISSUES_LOGIN', 'FAKE_ORCA_FAIL', 'GIT_DIR', 'ORCH_SESSION_CWD']) delete env[key]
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

export function gitA(w: World, cwd: string, ...args: string[]): string {
  const done = spawnSync('git', args, { cwd, env: w.a.env, encoding: 'utf8' })
  assert.equal(done.status, 0, done.stderr)
  return done.stdout.trim()
}

const node = (mac: Mac, script: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, script === DRIVER ? ['--disable-warning=ExperimentalWarning', script, ...args] : viaMemory(script, ...args), {
    cwd: mac.repo,
    env: { ...mac.env, ...extra },
    encoding: 'utf8',
  })

export function tick(mac: Mac, minutes: number, extra: NodeJS.ProcessEnv = {}): Tick {
  const done = node(mac, DRIVER, ['tick', mac.repo, 'run_main', String(T0 + minutes * MIN)], extra)
  assert.equal(done.status, 0, done.stdout + done.stderr)
  return JSON.parse(done.stdout.trim().split('\n').at(-1)!)
}

export const waitFile = (mac: Mac) => join(mac.repo, '.orch', 'queue', 'launch-wait.json')
export const waits = (mac: Mac): Wait[] => (existsSync(waitFile(mac)) ? JSON.parse(readFileSync(waitFile(mac), 'utf8')) : [])
// 대기 목록에 새 띄우기를 minutes 분에 등록한 것처럼 넣는다
export function enqueue(mac: Mac, id: string, item: string | undefined, minutes = 0, extra: Record<string, unknown> = {}): void {
  mkdirSync(join(mac.repo, '.orch', 'queue'), { recursive: true })
  const row = {
    id,
    command: 'launch',
    spec: join(mac.repo, `${id}.md`),
    args: ['--spec', `${id}.md`],
    cwd: mac.repo,
    registeredAt: T0 + minutes * MIN,
    notifiedAt: null,
    ...(item ? { item } : {}),
    ...extra,
  }
  writeFileSync(waitFile(mac), JSON.stringify([...waits(mac), row]))
}
export const items = (mac: Mac) => JSON.parse(readFileSync(mac.board, 'utf8')).items as Array<Record<string, unknown>>
export const setItems = (mac: Mac, rows: Array<Record<string, unknown>>) => writeFileSync(mac.board, JSON.stringify({ items: rows }))
export const box = (w: World) => JSON.parse(readFileSync(w.box, 'utf8')).messages as Array<{ id: string; to: string; subject: string; body: string }>
export const ghState = (w: World) =>
  JSON.parse(readFileSync(w.gh, 'utf8')) as { issues: Record<string, { title: string; state?: string; body?: string; comments: Array<{ body: string }> }>; calls: string[] }
export const patchGh = (w: World, edit: (state: ReturnType<typeof ghState>) => void) => {
  const state = ghState(w)
  edit(state)
  writeFileSync(w.gh, JSON.stringify(state))
}
export const ledger = (mac: Mac) => {
  try {
    return JSON.parse(readFileSync(join(mac.machine, 'distribute', 'ledger.json'), 'utf8')).rows as Array<Record<string, unknown>>
  } catch {
    return []
  }
}
export const kinds = (t: Tick) => t.notices.map((n) => n.kind)
export const syncB = (w: World) => node(w.b, HANDOFF, ['--sync', '--run', 'run_b', '--repo', w.b.repo, '--board', w.b.board])
