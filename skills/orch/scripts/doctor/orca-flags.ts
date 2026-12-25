// orch doctor 의 「Orca 거절 판정」. orch 가 쓰는 옵션이나 명령을 설치된 Orca 가 받지 않으면 ORCA-FLAG-REJECTED 한 줄을 낸다.
// 근거는 실제로 거절된 호출의 기록(lib/orca-rejected-flags.ts)이다. 코드가 쓰는 옵션의 목록은 따로 두지 않는다. 기록이 없으면 orca 도 코드도 읽지 않는다.
//
// 아래 하나에 들면 고쳐졌거나 orch 의 문제가 아니므로, 알리지 않고 기록을 지운다.
//   그 옵션 이름이 orch 의 코드에 없다. 사람이 `orch worker launch ... --` 뒤에 잘못 적은 옵션이 그대로 넘어간 경우다. 주석도 코드로 보므로 여기에 틀린 이름을 예로 적지 않는다
//   마지막 거절이 KEEP_MS(이틀)보다 오래됐다. orch 가 그 옵션을 더 쓰지 않게 된 경우다
//   `orca agent-context --json` 에 그 명령이 있고 그 옵션을 받는다. Orca 가 다시 받게 된 경우다. 읽지 못하면 이 조건은 보지 않는다
// 종료 코드에 영향이 없는 경고다.
import { globSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { isObject } from "../core/json.ts"
import { orca } from "../lib/orca.ts"
import { dropRejectedFlags, readRejectedFlags } from "../lib/orca-rejected-flags.ts"
import type { RejectedFlag } from "../lib/orca-rejected-flags.schema.ts"

const KEEP_MS = 2 * 24 * 60 * 60 * 1000
const CONTEXT_MS = 10_000

const ORCH_DIR = join(import.meta.dirname, "../..")

// names 가운데 orch 의 스크립트와 훅에 적힌 것. 테스트 파일은 보지 않는다
export function namesInCode(names: string[], root = ORCH_DIR): Set<string> {
  const left = new Map(names.map((name) => [name, new RegExp(`${name}(?![\\w-])`)]))
  const found = new Set<string>()
  for (const path of globSync("{scripts,hooks}/**/*.ts", { cwd: root })) {
    if (left.size === 0) break
    if (path.endsWith(".spec.ts")) continue
    const text = readFileSync(join(root, path), "utf8")
    for (const [name, pattern] of left) {
      if (!pattern.test(text)) continue
      found.add(name)
      left.delete(name)
    }
  }
  return found
}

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

const describe = ({ command, flag, version, remote, first, last }: RejectedFlag): string =>
  `${command} ${flag ?? "(명령)"}${remote ? " (다른 Orca 로 보낸 호출)" : ""} ${kst(first)} 부터, 마지막 ${kst(last)}${version ? `, Orca ${version}` : ""}`

export function orcaFlagLines({ dryRun = false, now = Date.now() }: { dryRun?: boolean; now?: number } = {}): string[] {
  const rows = readRejectedFlags()
  if (rows.length === 0) return []
  const accepted = acceptedFlags()
  const used = namesInCode(rows.flatMap(({ flag }) => flag ?? []))
  const gone = ({ command, flag, last }: RejectedFlag): boolean => {
    if (now - last > KEEP_MS || (flag !== null && !used.has(flag))) return true
    const flags = accepted?.get(command)
    return !!flags && (flag === null || flags.has(flag.slice(2)))
  }
  if (!dryRun) dropRejectedFlags(gone)
  const left = readRejectedFlags().filter((row) => !gone(row))
  return left.length ? [`ORCA-FLAG-REJECTED ${left.map(describe).join("; ")}`] : []
}
