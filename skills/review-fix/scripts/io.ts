// 이 폴더의 명령이 함께 쓰는 출력, 자식 프로세스 실행, 표준 입력, 진입 판정.
// 출력은 자식 프로세스와 같은 fd 에 쓰므로 순서가 바뀌지 않게 동기로 쓴다.
// 자식 프로세스와 표준 입력은 host 를 거친다. 테스트가 host 의 함수를 가짜로 바꿔 프로세스를 띄우지 않고 명령의 main 을 부른다.

import { spawnSync } from "node:child_process"
import { readFileSync, realpathSync, writeSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { normalizeNewlines, pyDecode } from "./kit/py.ts"

export function write(fd: 1 | 2, text: string): void {
  let buf = Buffer.from(text)
  while (buf.length) {
    try {
      buf = buf.subarray(writeSync(fd, buf))
    } catch (error) {
      // 파이프가 가득 찼다. 비워질 때까지 다시 쓴다
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error
    }
  }
}

// import.meta.main 은 Node 24.2 부터 있다. 24.0·24.1 에서 아무것도 하지 않고 0 으로 끝나지 않게 경로로도 본다.
// 심볼릭 링크로 불리면 argv[1] 은 링크 경로이고 import.meta.url 은 실체 경로라 둘 다 실체로 바꿔 비교한다
export function isMain(url: string, flag: boolean | undefined): boolean {
  if (flag) return true
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url))
  } catch {
    return false
  }
}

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
