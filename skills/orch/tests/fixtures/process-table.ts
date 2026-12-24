// 프로세스 표의 메모리 가짜. pid 확인(lib/process.ts 의 PidTable)과 ps 조회가 같은 표를 본다.
// ps 는 묻는 칸(-o 의 pid, ppid, lstart, command)을 차례로 낸다. -p 가 없으면 모든 행이다.
import { withPidTable } from "../../scripts/lib/process.ts"

// 운영체제가 줄 수 있는 가장 큰 pid(64비트 Linux 의 pid_max 상한). macOS 는 99998 이다
const MAX_PID = 4_194_304

export type ProcessRow = { ppid: number; command: string; lstart: string }

export class ProcessTable {
  readonly rows = new Map<number, ProcessRow>()
  // ps 가 실패한다
  psFails = false

  // 가짜 pid 는 MAX_PID 보다 커야 한다. 작은 고정 번호는 테스트 프로세스가 우연히 같은 번호를 받았을 때 자기 행을 덮는다.
  // 그 우연을 기다리지 않고 언제나 막는다
  // lstart 는 UTC 의 시작 시각이다. 기본은 어느 잠금보다도 이르다
  add(pid: number, command: string, ppid = 1, lstart = "Thu Jan  1 00:00:00 2026"): number {
    if (pid !== process.pid && pid <= MAX_PID) throw new Error(`가짜 pid ${pid} 는 실제 프로세스와 겹칠 수 있다. ${MAX_PID} 보다 큰 번호를 쓴다`)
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
