// 커밋과 브랜치가 있는 git 저장소가 필요한 plan 테스트의 도우미. fixtures.ts 를 그대로 내보내고, 스크립트와 Repo.git 이 git 메모리 가짜를 부르게 한다.
// 프로세스를 띄우지 않는다(사용자 결정 2026-12-14). node 스크립트는 fixtures.ts 처럼 이 프로세스에서 부른다.
// 가짜는 modules/testkit/git-memory.ts 의 복사본(scripts/kit/git-memory.ts)이다. 내보내는 스킬이라 폴더 밖을 import 하지 못한다.
// 가짜가 지원하지 않는 명령은 129 로 끝난다. 필요한 명령은 원본의 표와 계약 기록에 더하고 sync-kit 으로 복사본을 맞춘다.
// git 이 필요 없는 테스트는 fixtures.ts 를 쓴다. 내보내는 스킬의 테스트라 Node 내장 모듈과 이 스킬의 파일만 쓴다.

import { MemoryGit } from '../scripts/kit/git-memory.ts'
import { useIo } from '../scripts/io.ts'
import { baseEnv, useGit } from './fixtures.ts'
import { type Command, inProcessSpawn } from './inproc.ts'

export * from './fixtures.ts'

// 이 테스트 파일의 모든 저장소를 담는 git 메모리 가짜
export const memoryGit = new MemoryGit()

// 스크립트가 부르는 git 의 꼴(inproc.ts 의 Command)로 바꾼 가짜. 호출을 세거나 바꾸는 사례가 감싸 쓴다
export const memoryCommand: Command = (args, call) => {
  const done = memoryGit.run(args, { cwd: call.cwd, env: call.env, input: call.input })
  return { status: done.code, stdout: done.stdout, stderr: done.stderr }
}

useGit(memoryCommand)
// 스크립트의 함수를 main 없이 바로 부르는 사례(checkTestReferences 같은 것)도 git 을 띄우지 않고 가짜를 부르게 한다
useIo({ spawnSync: inProcessSpawn((name) => (name === 'git' ? memoryCommand : undefined)) as never })

export function git(cwd: string, ...args: string[]): string {
  const done = memoryGit.run(args, { cwd, env: baseEnv() })
  if (done.code !== 0) throw new Error(`git ${args.join(' ')} 실패: ${done.stderr}`)
  return done.stdout
}
