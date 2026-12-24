// 두 맥 경계 테스트의 합성 머신 정책, 저장소 설정과 임시 저장소 폴더다. 실제 맥 이름과 주소는 쓰지 않는다.
// 프로세스를 띄우지 않는다(사용자 결정 2026-12-14). 저장소 폴더는 git 저장소가 아니고, 판정이 묻는 외부 명령은 가짜가 답한다.
//   git remote get-url origin  fx.remotes 의 폴더별 주소
//   ssh -G                     -F 설정 파일의 Host/HostName, -o HostName, -J 를 읽는 흉내. 이 맥의 ~/.ssh/config 는 읽지 않는다
//   gh repo view               fx.visibility(기본 조회 실패)
//   orca orchestration inbox   fx.inbox(null 이면 조회 실패)
// 판정 코드는 이 맥의 환경 변수와 작업 폴더를 읽으므로 inFixture 로 fx.env 와 cwd, 가짜를 함께 바꿔 끼운 채 부른다.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MachinePolicy } from '../../scripts/lib/distribution/machine-policy.schema.ts'
import { withProbe, type Probe } from '../../scripts/lib/distribution/multi-mac-policy.ts'
import type { RepoConfig } from '../../scripts/lib/distribution/repo-peers.schema.ts'
import { withRun } from '../../scripts/lib/proc.ts'

export const POLICY: MachinePolicy = {
  version: 1,
  role: 'personal',
  owner: 'jon890',
  peers: [{ id: 'env-peer-1', names: ['peer-mac', '🟥 상대맥'], addresses: ['100.64.0.9', 'peer-host'] }],
  repos: [{ repo: 'jon890/fos-skills', peer: 'env-peer-1', coordinators: ['term_peer'] }],
}
export const REPO_CONFIG: RepoConfig = { version: 1, peers: [{ id: 'env-peer-1', environment: 'peer-mac', coordinator: 'term_peer' }] }

export type InboxMessage = { id: string; from?: string; from_handle?: string }
export type Fixture = {
  root: string
  repo: string
  outside: string
  policy: string
  words: string
  env: NodeJS.ProcessEnv
  remotes: Map<string, string>
  visibility: string | null
  inbox: InboxMessage[] | null
}

export function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'multi-mac-'))
  const repo = join(root, 'repo')
  const outside = join(root, 'outside')
  const remotes = new Map<string, string>()
  for (const [dir, remote] of [[repo, 'git@github.com:jon890/fos-skills.git'], [outside, 'git@github.com:acme-corp/internal.git']]) {
    mkdirSync(join(dir, '.orch'), { recursive: true })
    writeFileSync(join(dir, '.orch', 'peer-boundary.json'), JSON.stringify(REPO_CONFIG))
    remotes.set(dir, remote)
  }
  const policy = join(root, 'peer-boundary.json')
  writeFileSync(policy, JSON.stringify(POLICY))
  const words = join(root, 'private-words.txt')
  writeFileSync(words, 'secretword\n')
  // 저장소 공개 여부 캐시가 실제 ~/.cache/orch 에 쌓이지 않게 머신 폴더도 임시 폴더로 둔다
  const env: NodeJS.ProcessEnv = { ...process.env, ORCH_MULTI_MAC_POLICY: policy, ORCH_PRIVATE_WORDS: words, ORCH_MACHINE_DIR: join(root, 'machine'), CLAUDE_CONFIG_DIR: join(root, 'claude-config') }
  // 테스트를 돌린 세션의 변수를 물려받지 않는다. 래퍼는 ORCH_SESSION_CWD 를 먼저 보고, CLAUDECODE 로 에이전트를 판별하며,
  // 세션 hook 은 CLAUDE_ENV_FILE 에 쓴다. 이 값이 필요한 테스트는 그 테스트 안에서 넣는다.
  for (const key of ['ORCH_DIR', 'ORCA_ENVIRONMENT', 'ORCH_SESSION_CWD', 'ORCH_SESSION_CWD_REPO', 'ORCH_SESSION_ROOT', 'ORCH_SESSION_ROOT_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'CLAUDE_ENV_FILE', 'GIT_DIR']) delete env[key]
  return { root, repo, outside, policy, words, env, remotes, visibility: null, inbox: null }
}

// `ssh -G [옵션] <호스트>` 의 흉내. 실제 ssh 처럼 접속하지 않고 hostname 과 proxyjump 줄만 낸다
export function sshConfigFake(args: string[]): string {
  let hostName: string | null = null
  let jump: string | null = null
  let config: string | null = null
  const rest: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const option = a === '-o' ? args[++i] : a.startsWith('-o') ? a.slice(2) : null
    if (option !== null) {
      const m = /^HostName[= ](.+)$/i.exec(option)
      if (m) hostName = m[1]
      continue
    }
    if (a === '-J') jump = args[++i]
    else if (a === '-F') config = args[++i]
    else if (/^-[pliEW]$/.test(a)) i++
    else if (!a.startsWith('-')) rest.push(a)
  }
  const host = rest[0] ?? ''
  if (hostName === null && config !== null) {
    let inHost = false
    for (const line of readFileSync(config, 'utf8').split('\n')) {
      const [key, ...value] = line.trim().split(/\s+/)
      if (/^host$/i.test(key)) inHost = value.includes(host)
      else if (inHost && /^hostname$/i.test(key)) hostName = value.join(' ')
    }
  }
  return `hostname ${(hostName ?? host).toLowerCase()}\n${jump ? `proxyjump ${jump}\n` : ''}`
}

export function probeOf(fx: Fixture): Probe {
  return (command, args, opts) => {
    if (command === 'git' && args.join(' ') === 'remote get-url origin') {
      const url = opts.cwd === undefined ? undefined : fx.remotes.get(opts.cwd)
      return url === undefined ? { status: 2, stdout: '' } : { status: 0, stdout: `${url}\n` }
    }
    if (command === 'ssh' && args[0] === '-G') return { status: 0, stdout: sshConfigFake(args.slice(1)) }
    if (args[0] === 'repo' && args[1] === 'view') return fx.visibility === null ? { status: 1, stdout: '' } : { status: 0, stdout: `${fx.visibility}\n` }
    if (args[0] === 'orchestration' && args[1] === 'inbox') return fx.inbox === null ? { status: 1, stdout: '' } : { status: 0, stdout: JSON.stringify({ ok: true, result: { messages: fx.inbox } }) }
    throw new Error(`가짜가 모르는 외부 명령: ${command} ${args.join(' ')}`)
  }
}

// process.env 를 env 로 바꾸고 action 을 부른 뒤 되돌린다. 같은 프로세스에서 동시에 부르지 않는다
export function withEnv<T>(env: NodeJS.ProcessEnv, action: () => T): T {
  const saved = { ...process.env }
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return action()
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  }
}

// 프로세스 없이 action 을 부른다. 판정의 외부 명령은 probe 가, 주 checkout 찾기(lib/git.ts)의 git 은 "저장소 아님" 이 답한다.
// probe 를 주지 않으면 ssh -G 흉내만 답하고 나머지 외부 명령은 테스트를 실패시킨다
export function offline<T>(action: () => T, probe: Probe = sshOnly): T {
  const notRepo = (argv: string[]) => {
    if (argv[0] === 'git') return { code: 128, stdout: '', stderr: 'fatal: not a git repository', timedOut: false }
    throw new Error(`가짜가 모르는 명령: ${argv.join(' ')}`)
  }
  return withRun(notRepo, () => withProbe(probe, action))
}

const sshOnly: Probe = (command, args) => {
  if (command === 'ssh' && args[0] === '-G') return { status: 0, stdout: sshConfigFake(args.slice(1)) }
  throw new Error(`가짜가 모르는 외부 명령: ${command} ${args.join(' ')}`)
}

// fx.env 위에 extra 를 덮은 환경에서 offline 으로 action 을 부른다
export function inFixture<T>(fx: Fixture, extra: NodeJS.ProcessEnv, action: () => T): T {
  return withEnv({ ...fx.env, ...extra }, () => offline(action, probeOf(fx)))
}

// 다른 버전 플러그인 설치본의 래퍼 폴더를 흉내 낸다. 실행 권한만 준 빈 래퍼 파일과 버전을 적은 plugin.json 만 둔다
export function otherBundle(root: string, version: string): string {
  const other = join(root, 'cache', 'fos-skills', version)
  const guard = join(other, 'skills/orch/scripts/lib/multi-mac')
  mkdirSync(guard, { recursive: true })
  writeFileSync(join(guard, 'orca'), '', { mode: 0o755 })
  mkdirSync(join(other, '.claude-plugin'), { recursive: true })
  writeFileSync(join(other, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'fos-skills', version }))
  return guard
}
