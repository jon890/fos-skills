import { readdirSync, readFileSync, rmSync } from "node:fs"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { makeParent, pathOf } from "../paths.ts"
import { identity } from "../process.ts"

type GateActivity = { pid: number; identity: string; terminal: string; pr: string }

function activityDir(repo: string): string {
  return join(pathOf("state", repo), "gate-activity")
}

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

// Gate 결과는 활동 기록을 쓰거나 지울 수 없어도 같다.
export function recordGateWait(repo: string, pr: string, terminal: string): (() => void) | undefined {
  if (!/^term_[a-z0-9_-]+$/i.test(terminal) || !/^[1-9]\d*$/.test(pr)) return
  let file: string
  try {
    const current = identity(process.pid)
    if (!current) return
    file = join(activityDir(repo), `${process.pid}.json`)
    makeParent(file, repo)
    const record: GateActivity = { pid: process.pid, identity: fingerprint(current), terminal, pr }
    writeFileAtomic(file, JSON.stringify(record))
  } catch {
    return
  }
  return () => {
    try {
      rmSync(file, { force: true })
    } catch {
      /* 종료 뒤 PID로 걸러진다 */
    }
  }
}

export function readGateActivity(repo: string, processIdentity = identity): string[] {
  const dir = activityDir(repo)
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  const terminals = new Set<string>()
  for (const file of files) {
    if (!/^\d+\.json$/.test(file)) continue
    try {
      const row = JSON.parse(readFileSync(join(dir, file), "utf8")) as GateActivity
      if (!Number.isSafeInteger(row.pid) || row.pid < 1 || file !== `${row.pid}.json` || !/^term_[a-z0-9_-]+$/i.test(row.terminal) || !/^[1-9]\d*$/.test(row.pr)) continue
      const current = processIdentity(row.pid)
      if (current && fingerprint(current) === row.identity) terminals.add(row.terminal)
    } catch {
      /* 실행이 끝나 기록이 사라졌거나 읽을 수 없다 */
    }
  }
  return [...terminals]
}
