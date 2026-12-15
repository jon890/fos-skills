// 명령의 main 을 같은 프로세스에서 부르는 동안 process.stdout 과 process.stderr 에 쓴 글을 모은다.
// 테스트가 명령을 자식 프로세스로 띄우지 않게 하려는 것이다(사용자 결정 2026-12-14).
// 동기 함수만 받는다. 기다리는 동안 테스트 실행기도 stdout 에 쓰므로 비동기 함수의 출력은 섞인다.

export type Captured<T> = { result: T; stdout: string; stderr: string }

export function captureOutput<T>(fn: () => T): Captured<T> {
  const out = { stdout: '', stderr: '' }
  const original = { stdout: process.stdout.write, stderr: process.stderr.write }
  const sink = (name: 'stdout' | 'stderr') =>
    ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      out[name] += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      const done = rest.find((arg) => typeof arg === 'function') as (() => void) | undefined
      done?.()
      return true
    }) as typeof process.stdout.write
  process.stdout.write = sink('stdout')
  process.stderr.write = sink('stderr')
  try {
    const result = fn()
    if (result instanceof Promise) throw new Error('captureOutput 은 동기 함수만 받는다')
    return { result, ...out }
  } finally {
    process.stdout.write = original.stdout
    process.stderr.write = original.stderr
  }
}
