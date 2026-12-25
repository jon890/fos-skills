// orch doctor 의 「Orca 거절 판정」. orch 가 쓰는 옵션이나 명령을 설치된 Orca 가 받지 않으면 ORCA-FLAG-REJECTED 한 줄을 낸다.
// 근거는 실제로 거절된 호출의 기록(lib/orca-rejected-flags.ts)이다. 코드가 쓰는 옵션의 목록은 따로 두지 않는다. 기록이 없으면 orca 를 부르지 않는다.
//
// 설치된 Orca 가 다시 받는 기록은 알리지 않고 지운다. `orca agent-context --json` 에 그 명령이 있고 그 옵션을 받으면 그렇다. 읽지 못하면 이 조건은 보지 않는다.
//   남은 인자 때문에 거절된 기록(extra)은 명령이 있어도 거절되므로 이 조건으로 지우지 않는다.
// 마지막 거절이 KEEP_MS(이틀)보다 오래된 기록은 orch 가 그 옵션을 더 쓰지 않게 된 것으로 보고, 한 번 알린 뒤 지운다. 알리지 않은 거절이 주말 사이에 사라지지 않게 한다.
// 종료 코드에 영향이 없는 경고다.
import { isObject } from "../core/json.ts"
import { orca } from "../lib/orca.ts"
import { dropRejectedFlags, readRejectedFlags } from "../lib/orca-rejected-flags.ts"
import type { RejectedFlag } from "../lib/orca-rejected-flags.schema.ts"

const KEEP_MS = 2 * 24 * 60 * 60 * 1000
const CONTEXT_MS = 10_000

const kst = (at: number): string => new Date(at).toLocaleString("sv-SE", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short" })

// 설치된 Orca 가 받는 옵션. 열쇠는 명령 이름과 별칭이고 옵션 이름에는 `--` 가 없다. 읽지 못하면 null 이다
function acceptedFlags(): Map<string, Set<unknown>> | null {
  const done = orca(["agent-context", "--json"], { timeoutMs: CONTEXT_MS })
  try {
    const { commands } = JSON.parse(done.stdout) as { commands?: unknown }
    if (done.code !== 0 || !Array.isArray(commands)) return null
    const accepted = new Map<string, Set<unknown>>()
    for (const row of commands) {
      if (!isObject(row) || !Array.isArray(row.path) || !Array.isArray(row.flags)) return null
      const aliases = Array.isArray(row.aliases) ? row.aliases.filter(Array.isArray) : []
      for (const name of [row.path, ...aliases]) accepted.set(name.join(" "), new Set(row.flags))
    }
    return accepted
  } catch {
    return null
  }
}

// 옵션이나 명령이 없어진 것이 아닐 수 있는 까닭
function doubts({ extra, remote, passed }: RejectedFlag): string {
  const found = [extra && "뒤에 인자가 남아 거절됐다. 값을 받던 옵션이 스위치로 바뀌었을 수 있다", remote && "다른 Orca 로 보낸 호출", passed && "`--` 뒤로 받은 옵션이라 오타일 수 있다"]
  return found.flatMap((why) => (why ? [` (${why})`] : [])).join("")
}

const describe = (row: RejectedFlag): string => `${row.command} ${row.flag ?? "(명령)"}${doubts(row)} ${kst(row.first)} 부터, 마지막 ${kst(row.last)}${row.version ? `, Orca ${row.version}` : ""}`

// lines 는 알릴 줄이고, forget 은 고쳐진 기록과 오래된 기록을 지운다. 알리지 못한 기록이 사라지지 않게 부르는 쪽은 lines 가 다 나간 뒤에 forget 을 부른다
export function checkOrcaFlags(now = Date.now()): { lines: string[]; forget: () => void } {
  if (readRejectedFlags().length === 0) return { lines: [], forget: () => {} }
  const accepted = acceptedFlags()
  const fixed = ({ command, flag, extra }: RejectedFlag): boolean => {
    const flags = accepted?.get(command)
    return !!flags && !extra && (flag === null || flags.has(flag.slice(2)))
  }
  const told = readRejectedFlags().filter((row) => !fixed(row))
  return {
    lines: told.length ? [`ORCA-FLAG-REJECTED ${told.map(describe).join("; ")}`] : [],
    // told 를 읽은 뒤에 거절된 줄은 마지막 시각이 now 근처라 오래된 줄로 지워지지 않는다
    forget: () => dropRejectedFlags((row) => fixed(row) || now - row.last > KEEP_MS),
  }
}
