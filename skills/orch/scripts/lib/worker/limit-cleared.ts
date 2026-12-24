// `orch worker limit-clear <제공자>` 를 부른 마지막 시각. 풀리는 시각을 모르는 소진을 푸는 데 쓴다(lib/accounts/codex-limits.ts 의 clearedAt).
// 파일은 <머신 폴더>/limit-cleared.json 이고 형식은 limit-cleared.schema.ts 가 정의한다.
// 읽지 못하면 부른 적이 없는 것으로 본다. 쓰기 실패는 던진다.
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { machineDir } from "../machine/machine.ts"
import { parseLimitCleared, type LimitCleared } from "./limit-cleared.schema.ts"

const fileOf = () => join(machineDir(), "limit-cleared.json")

function readCleared(): LimitCleared {
  try {
    return parseLimitCleared(JSON.parse(readFileSync(fileOf(), "utf8")))
  } catch {
    return {}
  }
}

export function limitClearedAt(provider: string): number | null {
  const at = readCleared()[provider]
  return typeof at === "number" && Number.isFinite(at) ? at : null
}

export function recordLimitCleared(provider: string, at: number): void {
  const file = fileOf()
  mkdirSync(machineDir(), { recursive: true })
  withFileLock(file, (lock) => {
    writeFileAtomic(file, `${JSON.stringify({ ...readCleared(), [provider]: at })}\n`, {
      beforeRename: () => {
        if (!lock.held()) throw new Error(`한도 해제 기록의 잠금을 잃었다: ${file}`)
      },
    })
  })
}
