// 진입점이 설정 참고 파일 생성기(config/config-reference.ts)를 자식 프로세스로 띄우는 자리(lib/config-reference-stamp.ts 의 refreshInChild)를
// 이 프로세스에서 생성기의 main 을 부르는 것으로 바꾼다. 테스트가 진입점을 함수로 부를 때 감싼다.
// 생성기 안의 git 은 그 흐름의 runner(lib/proc.ts 의 withRun, in-process.ts 의 runner)가 답한다.
// calls 에 생성기에 넘긴 인자(스크립트 뒤, 예: ['--repo', <저장소>])를 남긴다. 띄우지 않고 기록만 하려면 run 을 false 로 준다.
import { basename } from 'node:path'
import { withReferenceSpawn } from '../../scripts/lib/config-reference-stamp.ts'
import { main as generate } from '../../scripts/config/config-reference.ts'

export function withInprocReference<T>(action: () => T, calls: string[][] = [], opts: { run?: boolean } = {}): T {
  const spawn = ((_command: string, args: readonly string[]) => {
    const at = args.findIndex((arg) => basename(arg) === 'config-reference.ts')
    const rest = args.slice(at + 1)
    calls.push(rest)
    const status = opts.run === false ? 0 : generate(rest)
    return { pid: 0, output: [], stdout: '', stderr: '', status, signal: null, error: undefined }
  }) as unknown as Parameters<typeof withReferenceSpawn>[0]
  return withReferenceSpawn(spawn, action)
}
