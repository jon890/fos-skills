// 포트 밖에서 GitHub 를 직접 부르는 함수. 배포 조회와 base workflow 조회처럼 포트 메서드로 두지 않는 호출을 여기 모은다(설계의 "포트 밖 직접 호출").
// 테스트는 withOutside 로 대신할 함수를 준다. 이름은 그 호출부를 옮기는 PR 이 더한다.

import { AsyncLocalStorage } from 'node:async_hooks'
import { gh } from './gh-call.ts'
import type { RunResult } from '../proc.ts'

export type Outside = {
  // 배포 workflow 의 최근 실행(머지 뒤 마무리, queue/finish-pr.ts). 출력은 gh 의 JSON 글 그대로다
  deployRuns(q: { branch: string; workflow: string }, read: { cwd: string; timeoutMs: number }): RunResult
}

const real: Outside = {
  deployRuns: (q, read) => gh(['run', 'list', '--branch', q.branch, '--workflow', q.workflow, '--limit', '15', '--json', 'headSha,status,conclusion'], {
    cwd: read.cwd,
    timeoutMs: read.timeoutMs,
  }),
}
const stubs = new AsyncLocalStorage<Partial<Outside>>()

export function withOutside<T>(stub: Partial<Outside>, action: () => T): T {
  return stubs.run(stub, action)
}

export function outside(): Outside {
  return { ...real, ...stubs.getStore() }
}
