// 출근 모드의 상태를 읽고 쓴다. 켜고 끄는 명령은 work/work-mode.ts, 알림은 lib/coordinator/work-notice.ts, 저절로 꺼졌을 때의 알림은 loop/steps/work-mode.ts 다.
// 설계: docs/features/orch/machine-load/design.md 의 「출근 모드」.
//
// 켜져 있는지는 읽는 쪽이 그때의 시각으로 판단한다. 상주 루프가 모두 멈춰 파일이 남아 있어도 꺼질 시각이 지나면 꺼진 것이다.
// 파일이 없거나 깨졌으면 꺼진 것이다. 켜지 않은 컴퓨터는 지금까지와 똑같이 동작한다.
import { readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { CLOCK } from "../../core/machine-config.ts"
import { ConfigError } from "../../core/config.ts"
import { workSettings, type WorkSettings } from "./machine-config.ts"
import { machineDir } from "./machine.ts"
import { parseWorkMode, type WorkMode } from "./work-mode.schema.ts"

export type { WorkMode } from "./work-mode.schema.ts"

export const workModeFile = (): string => join(machineDir(), "work-mode.json")

// 저장된 상태. broken 은 파일이 있는데 읽지 못했거나 형식이 틀린 것이다
export type SavedMode = { kind: "none" } | { kind: "broken" } | { kind: "saved"; mode: WorkMode }

export function savedWorkMode(): SavedMode {
  let text: string
  try {
    text = readFileSync(workModeFile(), "utf8")
  } catch (error) {
    return { kind: (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "broken" }
  }
  try {
    const mode = parseWorkMode(JSON.parse(text))
    return mode ? { kind: "saved", mode } : { kind: "broken" }
  } catch {
    return { kind: "broken" }
  }
}

// 지금 켜져 있는 상태. 꺼졌으면 null 이다. 시계를 되돌려도 남은 시간이 구간보다 길면 켜진 것으로 보지 않는다
export function workMode(now = Date.now()): WorkMode | null {
  const saved = savedWorkMode()
  return saved.kind === "saved" && now < saved.mode.until && saved.mode.until - now <= 24 * 60 * 60 * 1000 ? saved.mode : null
}

// 자리와 클라우드의 순서를 실제로 나누는 상태. 켜져 있고 회사 저장소의 목록이 있을 때만 값이 있다.
// 머신 설정의 work 절이 틀렸으면 나누지 않는다. 회사 저장소를 클라우드로 보내지 않는 확인은 이것과 따로 막는다(lib/machine/work-repo.ts 의 workRepoBlock)
export function workSplit(now = Date.now()): { mode: WorkMode; settings: WorkSettings } | null {
  const mode = workMode(now)
  if (!mode) return null
  try {
    const settings = workSettings()
    return settings.split ? { mode, settings } : null
  } catch (error) {
    if (error instanceof ConfigError) return null
    throw error
  }
}

// 상태를 읽고 고치는 일을 한 번에 한 프로세스만 한다. 고친 것이 null 이면 지운다. undefined 면 그대로 둔다
export function changeWorkMode<T>(change: (saved: SavedMode) => { mode?: WorkMode | null; result: T }): T {
  const file = workModeFile()
  return withFileLock(file, () => {
    const { mode, result } = change(savedWorkMode())
    if (mode === null) rmSync(file, { force: true })
    else if (mode) writeFileAtomic(file, `${JSON.stringify(mode)}\n`, { mode: 0o600 })
    return result
  })
}

// now 와 같은 날의 HH:MM(이 컴퓨터의 시간대). 형식이 틀리면 null 이다
export function clockToday(clock: string, now: number): number | null {
  if (!CLOCK.test(clock)) return null
  const [hours, minutes] = clock.split(":").map(Number)
  return new Date(now).setHours(hours, minutes, 0, 0)
}

export function clockText(at: number): string {
  const time = new Date(at)
  return [time.getHours(), time.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":")
}
