// 프로세스 표의 메모리 가짜. pid 확인(lib/process.ts 의 PidTable)과 ps 조회가 같은 표를 본다.
// ps 는 루프 판정이 쓰는 세 꼴(command= -p, ppid= lstart= command=, -axww command=)만 답하고 나머지는 null 로 넘긴다.
import { withPidTable } from "../../scripts/lib/process.ts"

export type ProcessRow = { ppid: number; command: string }

export class ProcessTable {
  readonly rows = new Map<number, ProcessRow>()
  // ps 가 실패한다
  psFails = false

  add(pid: number, command: string, ppid = 1): number {
    this.rows.set(pid, { ppid, command })
    return pid
  }

  ps = (args: string[]): { code: number; stdout: string; stderr: string; timedOut: boolean } | null => {
    const answer = (code: number, stdout: string) => ({ code, stdout, stderr: "", timedOut: false })
    const asked = args.join(" ")
    const pid = args.includes("-p") ? Number(args[args.indexOf("-p") + 1]) : null
    if (asked !== "-axww -o command=" && !(pid !== null && args.includes("command="))) return null
    if (this.psFails) return answer(1, "")
    if (pid === null) return answer(0, [...this.rows.values()].map((row) => `${row.command}\n`).join(""))
    const row = this.rows.get(pid)
    if (!row) return answer(1, "")
    return answer(0, args.includes("ppid=") ? `${row.ppid} Thu Dec 24 10:00:00 2026 ${row.command}\n` : `${row.command}\n`)
  }

  within<T>(action: () => T): T {
    return withPidTable(
      {
        signal: (pid) => {
          if (!this.rows.has(pid)) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" })
        },
      },
      action,
    )
  }
}
