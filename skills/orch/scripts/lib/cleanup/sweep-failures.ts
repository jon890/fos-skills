// 정리(cleanup/cleanup-sweep.ts)가 2 로 끝난 이유를 상주 루프(loop/steps/cleanup.ts)에 넘기는 파일이다. ORCH_SWEEP_CACHE 폴더의 failures.json 이고 이유 문자열의 목록이다.
// 루프는 이 목록으로 GitHub 조회 한도 때문에만 건너뛰었는지 가리고, 알림에 이유를 붙인다. 폴더는 틱마다 새로 만들고 지우므로 남지 않는다.
// 정리가 끝까지 돈 때만 쓴다. 파일이 없거나 읽지 못하면 루프는 이유를 모르는 실패로 보고 알린다.
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const fileIn = (dir: string) => join(dir, "failures.json")

export function writeSweepFailures(failures: readonly string[]): void {
  const dir = process.env.ORCH_SWEEP_CACHE
  if (!dir) return
  try {
    writeFileSync(fileIn(dir), JSON.stringify(failures))
  } catch {
    /* 못 쓰면 루프가 이유 없는 실패로 알린다 */
  }
}

export function clearSweepFailures(dir: string): void {
  rmSync(fileIn(dir), { force: true })
}

// 목록이 비었거나 꼴이 다르면 null 이다
export function readSweepFailures(dir: string): string[] | null {
  try {
    const value: unknown = JSON.parse(readFileSync(fileIn(dir), "utf8"))
    return Array.isArray(value) && value.length > 0 && value.every((why) => typeof why === "string") ? value : null
  } catch {
    return null
  }
}
