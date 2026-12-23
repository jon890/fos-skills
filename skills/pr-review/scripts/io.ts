// 이 폴더의 명령이 함께 쓰는 출력, 자식 프로세스 실행, 표준 입력, 진입 판정.
// 출력은 자식 프로세스와 같은 fd 에 쓰므로 순서가 바뀌지 않게 동기로 쓴다.
// 자식 프로세스와 표준 입력은 host 를 거친다. host 는 kit/io.ts 의 실행을 쓰므로 useIo 로도 바꿔 끼울 수 있다. 테스트가 host 의 함수를 가짜로 바꿔 프로세스를 띄우지 않고 명령의 main 을 부른다.

import { readFileSync } from "node:fs"
import { spawnSync } from "./kit/io.ts"
import { normalizeNewlines, pyDecode } from "./kit/py.ts"

export { write } from "./kit/io.ts"
export { isMain } from "./kit/is-main.ts"

export type Stdio = "inherit" | "ignore" | "pipe"
// pipe 로 받은 쪽만 내용이 있다. inherit 와 ignore 는 빈 Buffer 다
export type Spawned = { code: number; stdout: Buffer; stderr: Buffer }
export type Spawn = (argv: string[], opts: { env?: NodeJS.ProcessEnv; stdout: Stdio; stderr: Stdio }) => Spawned

// 자식을 끝날 때까지 돌린다. stdin 은 물려준다. 실행 파일을 띄우지 못하면 던진다. 신호로 끝난 자식은 128 로 센다
function spawnChild(argv: string[], opts: { env?: NodeJS.ProcessEnv; stdout: Stdio; stderr: Stdio }): Spawned {
  const done = spawnSync(argv[0], argv.slice(1), { env: opts.env, stdio: ["inherit", opts.stdout, opts.stderr], maxBuffer: 1 << 30 })
  if (done.error) throw done.error
  return { code: done.status ?? 128, stdout: done.stdout ?? Buffer.alloc(0), stderr: done.stderr ?? Buffer.alloc(0) }
}

// 명령이 운영체제에 닿는 자리. 테스트는 t.mock.method(host, 'spawn' | 'stdin', ...) 으로 바꾼다
export const host: { spawn: Spawn; stdin: () => Uint8Array } = {
  spawn: spawnChild,
  stdin: () => readFileSync(0),
}

export type Captured = { code: number; stdout: string; stderr: string }

// subprocess.run(capture_output=True, text=True) 와 같다. stdout 과 stderr 를 줄바꿈을 \n 으로 바꿔 읽고 stdin 은 물려준다.
// 실행 파일을 띄우지 못하면 던진다. 신호로 끝난 자식은 0 이 아닌 코드로 센다
export function capture(argv: string[], env?: NodeJS.ProcessEnv): Captured {
  const done = host.spawn(argv, { env, stdout: "pipe", stderr: "pipe" })
  return {
    code: done.code,
    stdout: normalizeNewlines(pyDecode(done.stdout)),
    stderr: normalizeNewlines(pyDecode(done.stderr)),
  }
}
