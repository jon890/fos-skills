import childProcess from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
import { promisify } from "node:util"

const SPAWNERS = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const
type Spawner = ((...args: unknown[]) => unknown) & { [promisify.custom]?: Spawner }

// exec 은 명령 한 줄을 받고 나머지는 실행 파일과 인자 배열을 받는다.
function command(name: string, [file, rest]: unknown[]): string[] {
  const head = String(file)
  return name !== "exec" && name !== "execSync" && Array.isArray(rest) ? [head, ...rest.map(String)] : [head]
}

// 검사 함수가 예외를 던지면 실제 기동까지 가지 않는다.
export function guardChildProcesses(check: (name: string, argv: string[]) => void): void {
  const cp = childProcess as unknown as Record<string, Spawner>
  for (const name of SPAWNERS) {
    const wrap = (real: Spawner): Spawner =>
      function (this: unknown, ...args: unknown[]) {
        check(name, command(name, args))
        return real.apply(this, args)
      }
    const real = cp[name]
    const wrapped = wrap(real)
    const custom = real[promisify.custom]
    if (custom) wrapped[promisify.custom] = wrap(custom)
    cp[name] = wrapped
  }
  syncBuiltinESMExports()
}
