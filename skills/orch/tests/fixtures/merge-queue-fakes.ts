// 메모리 모델과 가짜 git 은 응답 캐시를 흉내 내지 않는다. gh() 의 공유 캐시도 끈다.
process.env.ORCH_GH_CACHE = '0'
// 사용자의 실제 비공개 낱말 목록이 있어도 머지 전 검사가 댓글 조회를 더하지 않게 빈 목록으로 떼어 놓는다(lib/private-words.ts 의 ORCH_PRIVATE_WORDS).
// 목록을 쓰는 테스트는 자기 env 에 이 값을 목록 파일 경로로 바꿔 둔다. 이 모듈을 불러오는 실행기 자식이 그 값을 덮지 않게 비었을 때만 둔다
process.env.ORCH_PRIVATE_WORDS ??= '/dev/null'

// 머지 큐와 머지 전 검사 테스트가 함께 쓰는 가짜 git 과 실행 helper 다. GitHub 는 포트의 메모리 모델이 답한다(github-memory.ts 가 상태 키를 옮긴다).
// 상태는 FAKE_STATE 의 JSON 이고, 가짜 git 은 받은 인자를 FAKE_LOG 에 한 줄씩 적는다. PR 과 저장소 칸의 뜻은 github-memory.ts 머리 주석에 있다.
// 가짜 git 은 rev-parse --verify 와 ls-remote 만 상태로 답하고 나머지는 0 으로 끝난다.
// diff --name-status 는 state._name_status 를 내고, _name_status_code 가 있으면 그 코드로 끝난다. -C 와 -c 는 명령 앞에서 건너뛴다.
// diff --name-only 는 _diff_sequence 를 차례로 내거나, 마지막 인자(<ref>@<_base_head> 를 먼저, 다음에 <ref>)로 _diff_files 에서 찾아 낸다.
//   _diff_fails 면 그 글을 stderr 에 쓰고 1 로 끝나고, _diff_moves_base 면 base 쪽 diff 마다 _base_head 를 base1, base2 ... 로 옮긴다.
//   merge-base <a> <b> 는 mb 를 낸다.
// 그 밖의 rev-parse 는 저장소 밖처럼
// 128 로 끝난다. 이벤트 실행기가 주 checkout 을 찾을 때 --repo 를 그대로 쓰게 하기 위해서다. merge-queue.spec.ts 만 쓰고,
// merge-queue-overlap.spec.ts 는 진짜 git 과 임시 저장소를 쓴다.
// 확장자 없는 실행 파일은 타입 제거 대상이 아니라 타입 문법을 쓰지 않는다. 출력은 파이프가 비동기인 macOS 에서도
// 끝나기 전에 다 나가도록 fs.writeSync 로 쓴다.

// 함수 가짜(statefulRun)는 process 의 argv, env, exit 만 제공한다.
// 가짜 호출의 cwd, input, timeoutMs 는 쓰지 않는다. 실제 명령으로 넘긴 호출은 proc 의 옵션을 따른다.
// env 는 얕게 합치므로 undefined 키도 남는다. undefined 키를 지우는 proc 의 childEnv 와 다르다.
// 함수 가짜의 본문 예외는 종료 코드 1 과 stderr 로 반환한다.

import { spawn, spawnSync } from 'node:child_process'
import { linkBin } from '../../../../modules/testkit/fake-bin.ts'

export const FAKE_GIT = `const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_LOG, 'git ' + args.join(' ') + '\\n')
if (args[0] === 'ls-tree') {
  const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
  if (state._tree_fails) process.exit(1)
  if (state._tree_paths?.length) fs.writeSync(1, state._tree_paths.join('\\n') + '\\n')
  process.exit(0)
}
if (args[0] === '-C' && args[2] === '--literal-pathspecs' && args[3] === 'ls-tree') {
  const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
  if (state._tree_fails) process.exit(1)
  for (const dir of state._plan_base_dirs ?? []) fs.writeSync(1, dir + '\\0')
  process.exit(0)
}
// 리뷰 범위 체인(git log --first-parent). state._log_rows 의 줄을 그대로 낸다
if ((args[0] === '-C' ? args[2] : args[0]) === 'log') {
  const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
  if (state._log_rows?.length) fs.writeSync(1, state._log_rows.join('\\n') + '\\n')
  process.exit(0)
}
// 겹침 판정(overlap_units.ts 의 overlapVerdict)은 git -C <저장소> 로 부르므로 -C 를 건너뛰고 본다
const gitArgs = (() => { let i = 0; while (args[i] === '-C') i += 2; return args.slice(i) })()
if (gitArgs[0] === 'merge-base' && gitArgs.length === 3) {
  fs.writeSync(1, 'mb\\n')
  process.exit(0)
}
if (gitArgs[0] === 'diff' && gitArgs[1] === '--name-only') {
  const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
  if (state._diff_fails) {
    fs.writeSync(2, state._diff_fails + '\\n')
    process.exit(1)
  }
  const to = gitArgs.at(-1)
  const index = state._diff_index ?? 0
  const files = state._diff_sequence ? state._diff_sequence[index] ?? [] : state._diff_files?.[to + '@' + state._base_head] ?? state._diff_files?.[to] ?? []
  if (state._diff_sequence) state._diff_index = index + 1
  if (state._diff_moves_base && to.endsWith('origin/main')) {
    state._base_moves = (state._base_moves ?? 0) + 1
    state._base_head = 'base' + state._base_moves
  }
  fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(state))
  if (files.length) fs.writeSync(1, files.join('\\n') + '\\n')
  process.exit(0)
}
// --repo 검사(lib/git.ts 의 repoArgProblem)에는 작업 트리라고 답한다
if (args.includes('--is-inside-work-tree')) {
  fs.writeSync(1, 'true\\n')
  process.exit(0)
}
if (args[0] === 'rev-parse' && !args.includes('--verify')) process.exit(128)
if (args[0] === 'rev-parse' || args[0] === 'ls-remote') {
  const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
  if (args[0] === 'ls-remote' && state._ls_remote_fails) process.exit(2)
  const head = state._remote_head ?? process.env.FAKE_REMOTE_HEAD ?? ''
  const base = state._base_head ?? head
  const baseRef = args[0] === 'ls-remote' || args.some((a) => a.endsWith('origin/main'))
  fs.writeSync(1, (args[0] === 'ls-remote' ? base + '\\trefs/heads/main' : baseRef ? base : head) + '\\n')
}
const cmdAt = (() => { let i = 0; while (i < args.length && (args[i] === '-C' || args[i] === '-c')) i += 2; return i })()
const cmd = args.slice(cmdAt)
if (cmd[0] === 'diff' && cmd.includes('--name-status')) {
  const named = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
  if (named._name_status_code) {
    if (named._name_status_error) fs.writeSync(2, named._name_status_error + '\\n')
    process.exit(named._name_status_code)
  }
  if (typeof named._name_status === 'string') fs.writeSync(1, named._name_status)
  process.exit(0)
}
process.exit(0)
`

export const HAS_TOOLS = ['bash'].every((tool) => spawnSync('sh', ['-c', `command -v ${tool}`]).status === 0)

// 이 테스트를 도는 node 를 shebang 에 박는다. PATH 의 node 가 버전 관리 도구의 shim 이면 호출마다 느려진다
export function writeNodeBin(dir: string, name: string, body: string): string {
  return linkBin(dir, name, body)
}

export type Done = { code: number | null; stdout: string; stderr: string }

// 자식을 띄워 끝날 때까지 기다린다. 비동기라 한 파일 안의 테스트를 함께 돌릴 수 있다
export function spawnDone(argv: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<Done> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { env: opts.env, cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }))
  })
}
