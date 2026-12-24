// 프로세스가 조사 때와 같은 것인지 가리는 값(PID, 시작 시각, 명령)을 읽는다. 읽기 전용이다.

import { runText } from "../io.ts"
import { pySplitLines } from "../kit/py.ts"
import { parsePyInt, splitWhitespace } from "../pylike.ts"

export type Proc = { pid: number; ppid: number; started: string; command: string }
// 조사 파일의 한 줄. group 은 반복 helper 묶음 번호이고, 묶음에 들지 않은 에이전트 세션은 null 이다
export type SurveyedProcess = { pid: number; started: string; command: string; group: number | null }

// 조사와 종료가 부르는 ps 의 환경. 시작 시각(lstart)은 언어와 시간대에 따라 글자가 달라지므로 고정한다.
// 글자는 UTF-8 로 둔다. LC_ALL=C 면 ps 가 명령줄의 한글을 다른 글자로 바꿔, 환경이 다른 두 호출의 명령이 달라 보인다. LC_ALL 은 나머지를 모두 덮으므로 빼고, 컴퓨터에 없는 LANG 은 LC_CTYPE 까지 무효로 만들므로 C 로 둔다
export const psEnv = (): NodeJS.ProcessEnv => ({ ...process.env, LC_ALL: undefined, LANG: "C", LC_CTYPE: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8", LC_TIME: "C", TZ: "UTC" })

// 지금 프로세스 목록 {pid: Proc}. ps 가 실패하면 null 이다(빈 목록으로 다루지 않는다)
export function readProcesses(): Map<number, Proc> | null {
  const done = runText(["ps", "-axo", "pid=,ppid=,lstart=,command="], { timeoutSec: 30, closeStdin: true, env: psEnv() })
  if (done.failure || done.code !== 0) return null
  const found = new Map<number, Proc>()
  for (const line of pySplitLines(done.stdout)) {
    // pid, ppid, 요일, 월, 일, 시각, 연도, 명령
    const f = splitWhitespace(line, 7)
    if (f.length < 8 || !/^\d+$/.test(f[0]) || !/^\d+$/.test(f[1])) continue
    const pid = parsePyInt(f[0])
    found.set(pid, { pid, ppid: parsePyInt(f[1]), started: f.slice(2, 7).join(" "), command: f[7] })
  }
  return found.size ? found : null
}
