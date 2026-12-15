// 실제 git 저장소가 필요한 plan 테스트의 도우미. fixtures.ts 를 그대로 내보내고, 스크립트와 Repo.git 이 실제 git 을 부르게 한다.
// node 스크립트는 fixtures.ts 처럼 이 프로세스에서 부르고, git 과 그 밖의 명령(PATH 의 가짜 gh 같은 것)은 실제로 띄운다.
// git 을 띄우므로 프로세스 금지 검사의 허용 목록에 남아 있다. git 이 필요 없는 테스트는 fixtures.ts 를 쓴다.
// 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다.

import { spawnSync } from 'node:child_process'
import { baseEnv, useGit, useOtherCommands } from './fixtures.ts'
import type { Command } from './inproc.ts'

export * from './fixtures.ts'

const spawned =
  (name: string): Command =>
  (args, call) => {
    const done = spawnSync(name, args, { cwd: call.cwd, env: call.env, input: call.input, encoding: 'utf8' })
    if (done.error) throw done.error
    return { status: done.status, stdout: done.stdout ?? '', stderr: done.stderr ?? '', signal: done.signal }
  }

useGit(spawned('git'))
useOtherCommands(spawned)

export function git(cwd: string, ...args: string[]): string {
  const done = spawnSync('git', args, { cwd, env: baseEnv(), encoding: 'utf8' })
  if (done.status !== 0) throw new Error(`git ${args.join(' ')} 실패: ${done.stderr}`)
  return done.stdout
}
