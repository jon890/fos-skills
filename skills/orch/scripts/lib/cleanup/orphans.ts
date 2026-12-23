// 끊긴 worker 의 워크트리에 남은 부모 없는 프로세스 찾기다(docs/features/orch/machine-load/spec.md REQ9).
// 사용처: lib/worker/lost-workers.ts 가 WORKER-LOST 알림에 PID, 명령줄, `kill <pid>` 를 붙인다. 루프는 끄지 않는다.
//
// 찾는 법(설계의 "남은 프로세스 알림(PR3)"):
//     `ps -axo pid=,ppid=,command=` 로 부모가 1(launchd)인 프로세스를 고르고, 그 pid 만 `lsof -a -d cwd -Fpn -p <목록>` 으로
//     작업 폴더를 읽어 워크트리나 그 아래인 것을 고른다. 모든 프로세스에 lsof 를 돌리면 느리다.
//     에이전트가 끊기면 그 아래에서 돌던 테스트나 dev 서버가 부모를 잃고 launchd 아래로 가 남는다.
// 조회에 실패하면 ok: false 를 낸다. 부르는 쪽은 알림을 막지 않고 조회 실패를 적는다.

import { inside, real } from "../fs.ts"
import { run } from "../proc.ts"

export type Orphan = { pid: number; command: string; cwd: string }
export type OrphanResult = { ok: true; orphans: Orphan[] } | { ok: false; error: string }

// ps 와 lsof 실행. 테스트가 대역으로 바꾼다
export type OrphanHost = {
  ps: () => { code: number; stdout: string; stderr: string }
  lsof: (pids: number[]) => { code: number; stdout: string; stderr: string }
}

export const REAL_ORPHAN_HOST: OrphanHost = {
  ps: () => run([process.env.PS || "ps", "-axo", "pid=,ppid=,command="], { env: { LC_ALL: "C" }, timeoutMs: 10_000 }),
  lsof: (pids) => run([process.env.LSOF || "lsof", "-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")], { timeoutMs: 20_000 }),
}

export function orphansAt(dir: string, host: OrphanHost = REAL_ORPHAN_HOST): OrphanResult {
  const listed = host.ps()
  if (listed.code !== 0) return { ok: false, error: `ps 종료 코드 ${listed.code}: ${firstLine(listed.stderr)}` }
  const commands = new Map<number, string>()
  for (const line of listed.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S.*)$/.exec(line)
    if (m && m[2] === "1") commands.set(Number(m[1]), m[3])
  }
  if (commands.size === 0) return { ok: true, orphans: [] }
  const read = host.lsof([...commands.keys()])
  // lsof 는 목록의 pid 가운데 하나라도 없거나(그사이 끝남) 읽을 권한이 없으면(root 프로세스) 1 로 끝나지만 찾은 것은 낸다.
  // 1 인데 프로세스 줄이 하나도 없고 오류 출력이 있으면 옵션 오류 같은 실패로 본다. 그 밖의 종료 코드도 믿지 않는다
  const empty = !read.stdout.split("\n").some((line) => line.startsWith("p"))
  if ((read.code !== 0 && read.code !== 1) || (read.code === 1 && empty && read.stderr.trim())) {
    return { ok: false, error: `lsof 종료 코드 ${read.code}: ${firstLine(read.stderr)}` }
  }
  const target = real(dir)
  const orphans: Orphan[] = []
  let pid: number | null = null
  for (const line of read.stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1))
    else if (line.startsWith("n") && pid !== null && commands.has(pid) && inside(line.slice(1), target)) {
      orphans.push({ pid, command: commands.get(pid) ?? "", cwd: line.slice(1) })
    }
  }
  return { ok: true, orphans }
}

// 오류 출력의 첫 줄. 알림은 한 줄이라 여러 줄을 넣으면 깨진다
function firstLine(text: string): string {
  return (text.trim().split("\n")[0] ?? "").slice(0, 200)
}

// 명령줄이 길면 알림 한 줄을 덮으므로 자른다
const COMMAND_MAX = 160

// WORKER-LOST 알림에 붙일 글. 남은 프로세스가 없으면 빈 문자열이다
export function orphanNote(found: OrphanResult): string {
  if (!found.ok) return ` 남은 프로세스 조회 실패: ${found.error}`
  if (found.orphans.length === 0) return ""
  const items = found.orphans.map(({ pid, command }) => {
    const shown = command.length > COMMAND_MAX ? `${command.slice(0, COMMAND_MAX)}…` : command
    return `${pid} ${shown} (끄기: kill ${pid})`
  })
  return ` 남은 프로세스 ${found.orphans.length} 개(부모 없음, 루프는 끄지 않는다): ${items.join("; ")}`
}
