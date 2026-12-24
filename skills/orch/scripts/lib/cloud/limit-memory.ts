// 클라우드용 계정의 한도를 마지막으로 읽은 값. Orca 는 다시 켜지면 쉬는 계정의 값을 잊고 한참 다시 읽지 않는다(2026-12-24 확인).
// 머신 폴더 cloud/limits.json 한 파일에 계정 하나의 값만 둔다. 여러 저장소의 루프가 함께 쓰므로 이름 바꾸기로 바꾸고, 잠금은 잡지 않는다.
// 읽은 값은 Orca 응답과 같은 꼴로 돌려준다. 하루 기준, 계정 확인, 초기화 시각은 readClaudeLimits 가 Orca 의 값과 똑같이 본다.
import { mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { isObject } from "../../core/json.ts"
import { accountLimits, WINDOWS } from "../accounts/claude-limits.ts"
import { machineDir } from "../machine/machine.ts"

type Saved = { accountId: string; readAt: number; windows: Record<string, unknown> }

export const limitMemoryFile = (): string => join(machineDir(), "cloud", "limits.json")

function load(): Saved | null {
  try {
    const saved: unknown = JSON.parse(readFileSync(limitMemoryFile(), "utf8"))
    if (!isObject(saved) || typeof saved.accountId !== "string" || typeof saved.readAt !== "number" || !isObject(saved.windows)) return null
    return { accountId: saved.accountId, readAt: saved.readAt, windows: saved.windows }
  } catch {
    return null
  }
}

// readClaudeLimits 가 읽어 낸 응답만 넘긴다. 창의 사용률과 초기화 시각만 옮겨, 응답의 다른 칸은 파일에 남지 않는다
export function rememberLimits(id: string, rateLimits: unknown, now: number): void {
  const limits = accountLimits(rateLimits, id)
  if (!limits || typeof limits.updatedAt !== "number") return
  const readAt = limits.updatedAt
  const saved = load()
  // 같은 값을 틱마다 다시 쓰지 않고, 늦게 끝난 다른 루프가 더 새로운 값을 되돌리지 않게 한다. 앞선 시각이 적힌 값은 믿지 않고 바꾼다
  if (saved?.accountId === id && saved.readAt >= readAt && saved.readAt <= now) return
  const windows = Object.fromEntries(
    WINDOWS.flatMap(({ key }) => {
      const window = limits[key]
      return isObject(window) ? [[key, { usedPercent: window.usedPercent, resetsAt: window.resetsAt }]] : []
    }),
  )
  try {
    mkdirSync(dirname(limitMemoryFile()), { recursive: true })
    writeFileAtomic(limitMemoryFile(), JSON.stringify({ accountId: id, readAt, windows } satisfies Saved), { mode: 0o600 })
  } catch {
    // 기억하지 못해도 방금 읽은 값으로 하는 판단은 맞다
  }
}

export function recallLimits(): { readAt: number; rateLimits: unknown } | null {
  const saved = load()
  if (!saved) return null
  const { accountId, readAt, windows } = saved
  return { readAt, rateLimits: { inactiveClaudeAccounts: [{ accountId, rateLimits: { ...windows, status: "ok", updatedAt: readAt } }] } }
}

const kst = (at: number): string => new Date(at).toLocaleString("sv-SE", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short" })

export const memoryNote = (readAt: number): string => `Orca 에 클라우드용 계정의 사용량이 없어 ${kst(readAt)}(KST)에 읽은 값으로 판단했다`
