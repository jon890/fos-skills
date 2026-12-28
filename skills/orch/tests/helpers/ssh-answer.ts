// 별칭과 사용자 지정 명령이 없는 컴퓨터의 `ssh -G` 와 core.sshCommand 의 답. 회사 저장소 판정(lib/machine/work-repo.ts)을 거치는 테스트가 쓴다
import { basename } from "node:path"
import type { RunResult } from "../../scripts/lib/proc.ts"

const answer = (stdout: string, code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })

export function sshAnswer(argv: string[]): RunResult | null {
  if (basename(argv[0]) === "ssh" && argv[1] === "-G") return answer(`hostname ${argv.at(-1)}\n`)
  return argv.includes("core.sshCommand") ? answer("", 1) : null
}
