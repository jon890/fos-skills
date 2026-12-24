// 프로세스 표의 메모리 가짜. pid 확인(lib/process.ts 의 PidTable)과 ps 조회가 같은 표를 본다.
// ps 는 묻는 칸(-o 의 pid, ppid, lstart, command)을 차례로 낸다. -p 가 없으면 모든 행이다.
import { withPidTable } from "../../scripts/lib/process.ts"

export type ProcessRow = { ppid: number; command: string; lstart: string }

export class ProcessTable {
  readonly rows = new Map<number, ProcessRow>()
  // ps 가 실패한다
  psFails = false

  // lstart 는 UTC 의 시작 시각이다. 기본은 어느 잠금보다도 이르다
  add(pid: number, command: string, ppid = 1, lstart = "Thu Jan  1 00:00:00 2026"): number {
    this.rows.set(pid, { ppid, command, lstart })
    return pid
  }

  ps = (args: string[]): { code: number; stdout: string; stderr: string; timedOut: boolean } => {
    const answer = (code: number, stdout: string) => ({ code, stdout, stderr: "", timedOut: false })
    if (this.psFails) return answer(1, "")
    const fields = args.flatMap((arg, i) => (/^-\w*o$/.test(args[i - 1] ?? "") ? arg.split(",").map((field) => field.replace(/=$/, "")) : []))
    const line = ([pid, row]: [number, ProcessRow]) => fields.map((field) => (field === "pid" ? pid : row[field as keyof ProcessRow])).join(" ")
    if (!args.includes("-p")) return answer(0, [...this.rows].map((row) => `${line(row)}\n`).join(""))
    const pid = Number(args[args.indexOf("-p") + 1])
    const row = this.rows.get(pid)
    return row ? answer(0, `${line([pid, row])}\n`) : answer(1, "")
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
