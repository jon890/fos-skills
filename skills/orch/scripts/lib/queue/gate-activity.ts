import { readdirSync, rmSync } from "node:fs"
import { createHash } from "node:crypto"
import { saveText, textOf } from "../fs.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { identity } from "../process.ts"

type GateActivity = { pid: number; identity: string; terminal: string; pr: string }

function activityFile(repo: string, name: string): StateFile {
  return stateFile(repo, "gate-activity", name)
}

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

// Gate 결과는 활동 기록을 쓰거나 지울 수 없어도 같다.
export function recordGateWait(repo: string, pr: string, terminal: string): (() => void) | undefined {
  if (!/^term_[a-z0-9_-]+$/i.test(terminal) || !/^[1-9]\d*$/.test(pr)) return
  let file: StateFile
  try {
    const current = identity(process.pid)
    if (!current) return
    file = activityFile(repo, `${process.pid}.json`)
    const record: GateActivity = { pid: process.pid, identity: fingerprint(current), terminal, pr }
    saveText(file, JSON.stringify(record))
  } catch {
    return
  }
  return () => {
    try {
      file.read((path) => rmSync(path, { force: true }))
    } catch {
      /* 종료 뒤 PID로 걸러진다 */
    }
  }
}

export function readGateActivity(repo: string, processIdentity = identity): string[] {
  const files = stateFile(repo, "gate-activity").read((dir) => {
    try {
      return readdirSync(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw error
    }
  })
  const terminals = new Set<string>()
  for (const file of files) {
    if (!/^\d+\.json$/.test(file)) continue
    const text = textOf(activityFile(repo, file))
    if (text === null) continue
    try {
      const row = JSON.parse(text) as GateActivity
      if (!Number.isSafeInteger(row.pid) || row.pid < 1 || file !== `${row.pid}.json` || !/^term_[a-z0-9_-]+$/i.test(row.terminal) || !/^[1-9]\d*$/.test(row.pr)) continue
      const current = processIdentity(row.pid)
      if (current && fingerprint(current) === row.identity) terminals.add(row.terminal)
    } catch {
      /* 실행이 끝나 기록이 사라졌거나 읽을 수 없다 */
    }
  }
  return [...terminals]
}
