// 머지 큐와 머지 전 검사 테스트가 함께 쓰는 실행 helper 다. 가짜 git 본문과 상태 칸의 뜻, 응답 캐시를 끄는 환경은 queue-fake-git.ts 에 있다.
// 이 파일은 자식 프로세스를 띄운다. 프로세스를 띄우지 않는 테스트는 queue-fake-git.ts 와 fixtures/node-body.ts 를 쓴다.

import { spawn, spawnSync } from 'node:child_process'
import { linkBin } from '../../../../modules/testkit/fake-bin.ts'

export { FAKE_GIT } from './queue-fake-git.ts'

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
