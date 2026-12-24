// 머신 폴더의 codex-latest.json 의 형식. 읽고 쓰는 곳은 doctor/codex-version.ts 다.
import { isObject } from "../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/codex-latest.json",
  summary: "`orch doctor` 가 GitHub 에서 읽은 Codex CLI 최신 버전을 적어 스킬을 열 때마다 네트워크를 부르지 않게 한다.",
  cleanup: "지우지 않는다. 12시간이 지나면 다음 doctor 가 다시 읽어 덮는다.",
}

export type CodexLatest = {
  // 최신 릴리스의 tag_name 에서 읽은 x.y.z
  version: string
  // 읽은 시각(ms)
  at: number
}

// 칸이 없거나 꼴이 다르면 null 이고, 부르는 쪽이 최신 버전을 다시 읽는다
export function parseCodexLatest(value: unknown): CodexLatest | null {
  return isObject(value) && typeof value.version === "string" && typeof value.at === "number" ? { version: value.version, at: value.at } : null
}
