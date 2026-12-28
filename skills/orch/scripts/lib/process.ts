// pid 생존 확인과 작업 디렉터리 점유 프로세스 찾기의 한 벌이다.
// 생존 확인(alive)과 신호(signal)는 테스트가 withPidTable 로 가짜 프로세스 표를 끼울 수 있다(테스트에서 프로세스를 띄우지 않는다, 사용자 결정 2026-12-14).

import { AsyncLocalStorage } from "node:async_hooks"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { inside, real } from "./fs.ts"
import { run } from "./proc.ts"

// EPERM 은 그 pid 의 프로세스가 있지만 신호를 보낼 권한이 없다는 뜻이라 살아 있다고 본다.
// EPERM 을 죽음으로 읽으면 같은 PR 의 마무리를 겹쳐 걸 수 있었다.
// keepOnUnknownError 는 기존 캐시 잠금처럼 ESRCH 로 확인한 종료만 회수할 때 쓴다.
// 정수가 아니거나 1 미만이면 process.kill 을 부르지 않는다. process.kill(0, 0) 은 자기 프로세스 그룹에 보내져 늘 성공하므로
// 깨진 pid 파일이 살아 있는 것으로 읽혀 잠금이 회수되지 않는다.
// group 이면 pid 가 그룹 번호인 프로세스 묶음에 묻는다. 하나라도 있으면 참이다

export function alive(pid: number, options: { keepOnUnknownError?: boolean; group?: boolean } = {}): boolean {
  if (!Number.isInteger(pid) || pid < 1) return false
  try {
    signal(options.group ? -pid : pid, 0)
    return true
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code === "EPERM" || (options.keepOnUnknownError === true && code !== "ESRCH")
  }
}

// 끝났지만 부모가 거두지 않은 좀비인지. 신호 0 에는 살아 있다고 답한다. pid 1 이 자식을 거두지 않는 컨테이너에서는 계속 남는다.
// proc 의 상태로 가리고, 읽지 못하거나 /proc 이 없으면(macOS) 아니라고 본다
export function zombie(pid: number, proc = "/proc"): boolean {
  try {
    // 둘째 칸(명령 이름)에는 괄호와 공백이 들 수 있어 마지막 괄호 뒤의 상태를 읽는다
    return /\) Z [^)]*$/.test(readFileSync(join(proc, String(pid), "stat"), "utf8"))
  } catch {
    return false
  }
}

// 가짜 프로세스 표. signal 은 process.kill 과 같게 없는 pid 면 code 가 ESRCH 인 오류를 던진다
export type PidTable = { signal(pid: number, sig: NodeJS.Signals | 0): void }
const tables = new AsyncLocalStorage<PidTable>()

export function withPidTable<T>(table: PidTable, action: () => T): T {
  return tables.run(table, action)
}

// process.kill 과 같다. withPidTable 안에서는 가짜 표로 보낸다
export function signal(pid: number, sig: NodeJS.Signals | 0): void {
  const table = tables.getStore()
  if (table) table.signal(pid, sig)
  else process.kill(pid, sig)
}

// pid 의 시작 시각과 명령줄. pid 가 다른 프로세스에 다시 쓰였는지 구분하는 데 쓴다(큐 잠금, PR 실행권).
// 죽었으면 null 이고, 살아 있는데 읽지 못하면 던진다. 읽지 못한 것을 죽음으로 보면 살아 있는 쪽의 잠금을 회수한다
// 시작 시각은 시스템 시간대로 쓴다(셸의 TZ 는 지운다). 이 형식을 바꾸지 않는다. 옛 버전은 저장된 값과 글자가 같아야 살아 있다고 보므로,
// 형식을 바꾸면 옛 버전을 쓰는 세션이 새 버전의 잠금을 회수해 머지 큐와 마무리가 두 개씩 돈다.
// 옛 버전이 TZ 가 다른 셸에서 저장했거나 그 뒤 시스템 시간대가 바뀌었을 수 있으니 `===` 대신 sameIdentity 로 비교한다
export function identity(pid: number): string | null {
  if (!alive(pid)) return null
  const read = run([process.env.PS || "ps", "-p", String(pid), "-o", "lstart=", "-o", "command="], { env: { LC_ALL: "C", TZ: undefined } })
  if (read.code !== 0 || !read.stdout.trim()) {
    if (!alive(pid)) return null
    throw new Error(`pid ${pid} 의 시작 시각과 명령줄을 읽지 못했다`)
  }
  return read.stdout.trim()
}

const IDENTITY = /^(\S+ +\S+ +\d+ \d\d:\d\d:\d\d \d{4}) +(.*)$/s
const QUARTER_MS = 15 * 60_000
// 가장 먼 두 시간대(UTC-12 와 UTC+14)의 차이
const MAX_OFFSET_MS = 26 * 60 * 60_000

// 저장해 둔 identity 값 saved 가 지금 읽은 값 now 와 같은 프로세스인지. now 가 null(죽었다)이면 false 다.
// 두 값의 시간대가 다를 수 있고(identity 의 주석), 어느 시간대인지는 적혀 있지 않다. 명령줄이 같고 시각 차이가 시간대 차이로
// 설명되면(15분의 배수, 26시간까지) 같은 프로세스로 본다. 잘못 다르다고 보면 같은 일이 두 번 돈다
export function sameIdentity(saved: string, now: string | null): boolean {
  if (now === null) return false
  if (saved === now) return true
  const [then, current] = [IDENTITY.exec(saved), IDENTITY.exec(now)]
  if (!then || !current || then[2] !== current[2]) return false
  const [from, to] = [startMs(then[1]), startMs(current[1])]
  if (from === null || to === null) return false
  const gap = Math.abs(from - to)
  return gap <= MAX_OFFSET_MS && gap % QUARTER_MS === 0
}

// ps 의 lstart 를 epoch ms 로. TZ=UTC0, LC_ALL=C 로 부른 결과만 받는다. 읽지 못하면 null
export function startMs(lstart: string): number | null {
  const at = Date.parse(`${lstart.trim()} UTC`)
  return Number.isNaN(at) ? null : at
}

export const PS_ENV = { TZ: "UTC0", LC_ALL: "C" }

// 확인한 pid 와 시작 시각. 같은 pid 의 시작 시각은 그 프로세스가 사는 동안 바뀌지 않아 한 번만 묻는다
const confirmed = new Set<string>()
// ps 의 시각은 초 단위고, 맥이 시계를 맞추면 어긋날 수 있다. 이만큼 넘게 늦게 시작했을 때만 다른 프로세스로 본다
const START_SLACK_MS = 60_000

// pid 가 origin(performance.timeOrigin, epoch ms)에 시작한 그 프로세스인지. pid 를 물려받은 다른 프로세스면 false 다.
// 시작 시각을 확인하지 못하면 같은 프로세스로 본다. 죽은 것으로 보면 살아 있는 쪽의 표시나 잠금을 지운다
export function sameProcess(pid: number, origin: number): boolean {
  if (!alive(pid)) return false
  if (pid === process.pid) return Math.abs(origin - performance.timeOrigin) < 1_000
  const key = `${pid}-${origin}`
  if (confirmed.has(key)) return true
  let started: number | null = null
  try {
    const read = run([process.env.PS || "ps", "-p", String(pid), "-o", "lstart="], { env: PS_ENV, timeoutMs: 5_000 })
    started = read.code === 0 ? startMs(read.stdout) : null
  } catch {
    /* 확인하지 못했다 */
  }
  // 읽지 못한 것은 기억하지 않는다. 다음에 읽었을 때 다른 프로세스로 드러날 수 있다
  if (started === null) return true
  if (started > origin + START_SLACK_MS) return false
  confirmed.add(key)
  return true
}

// pid 파일에 적힌 프로세스가 살아 있는지. 파일이 없거나 정수가 아니면 false 다
export function pidFileAlive(file: string): boolean {
  let text: string
  try {
    text = readFileSync(file, "utf8").trim()
  } catch {
    return false
  }
  return /^\d+$/.test(text) && alive(Number(text))
}

// dir 이나 그 하위를 작업 디렉터리로 쓰는 프로세스의 pid 와 작업 디렉터리.
// 조회에 실패하면 빈 목록이 아니라 ok: false 를 낸다. 부르는 쪽은 이것을 「누군가 쥐고 있다」 로 본다.
// 빈 목록으로 내면 쓰는 중인 워크트리를 지울 수 있어서다. error 는 정리 출력에 그대로 붙이므로 한 줄이다.
//
// 로캘을 UTF-8 로 고정한다. 로캘이 C 이거나 없으면 lsof 가 한글 경로를 `\xed\x95` 꼴로 내서 쓰는 중인 워크트리를 찾지 못한다.
// 없는 로캘 이름을 주면 C 로 돌아가므로 운영체제마다 늘 있는 이름을 쓴다. macOS 의 옛 버전에는 C.UTF-8 이 없고 Linux 의 최소 설치에는 en_US.UTF-8 이 없다.
export const LSOF_ENV = { LC_ALL: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" }

export function cwdHolders(dir: string): { ok: true; holders: { pid: number; cwd: string }[] } | { ok: false; error: string } {
  // macOS 의 임시 폴더는 /var 와 /private/var 로 갈리고, 대소문자가 다른 경로로도 같은 폴더를 연다. dir 과 lsof 가 낸 경로를 모두 실제 이름으로 맞춰 비교한다.
  const target = real(dir)
  const done = run(["lsof", "-d", "cwd", "-Fpn"], { env: LSOF_ENV })
  // lsof 는 맞는 프로세스가 없으면 1 로 끝난다. 그 밖의 종료 코드와, 프로세스 목록 없이 오류만 낸 1 은 안전을 증명하지 못한다.
  if (done.code !== 0 && (done.code !== 1 || (!/^p/m.test(done.stdout) && done.stderr.trim()))) {
    return { ok: false, error: `작업 디렉터리 점유 프로세스를 조회하지 못했다(lsof 종료 코드 ${done.code}): ${done.stderr.trim().replace(/\s+/g, " ")}` }
  }
  const holders: { pid: number; cwd: string }[] = []
  let pid: number | null = null
  for (const line of done.stdout.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1))
    } else if (line.startsWith("n") && pid !== null && Number.isInteger(pid)) {
      // 절대경로가 아닌 값(lsof 의 안내 글)은 이 프로세스의 작업 폴더에 붙지 않게 그대로 둔다
      const cwd = line.startsWith("n/") ? real(line.slice(1)) : line.slice(1)
      if (inside(cwd, target)) holders.push({ pid, cwd })
    }
  }
  return { ok: true, holders }
}

// 작업 디렉터리를 가진 프로세스 전부. 여러 폴더를 볼 때 lsof 를 한 번만 부른다
export const cwdAll = () => cwdHolders("/")
