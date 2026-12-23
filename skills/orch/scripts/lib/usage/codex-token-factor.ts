// 옛 Codex 기록을 나눌 홈 중복 수(model-measurement 스펙 DECISION6). 계약은 docs/features/routing/model-measurement/design.md 의 「옛 Codex 기록 보정」 이다.
// 고치기 전 판독은 Codex 홈마다 같은 날짜 폴더를 다시 봐서, sessions 가 같은 실제 폴더인 홈 수만큼 같은 rollout 을 더했다.
// 처음 부를 때 이 맥의 Codex 홈 가운데 sessions 실제 경로가 같은 홈 수의 최댓값을 재어 state/codex-token-factor.json 에 {factor, measured_at} 로 남긴다.
// 그 뒤로는 읽기만 한다. 나중에 계정을 더해 홈 수가 바뀌어도 옛 기록의 나눗셈이 바뀌지 않게 하려는 것이다.
// 파일을 쓰지 못하면 잰 값을 그대로 돌려준다.
import { readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ensure, pathOf } from "../paths.ts"
import { codexHomes } from "./tokens-codex.ts"

export type CodexTokenFactor = { factor: number; measured_at: string }
const FILE = "codex-token-factor.json"

export function measureCodexFactor(homes = codexHomes()): number {
  const groups = new Map<string, number>()
  for (const home of homes) {
    let real: string
    try {
      real = realpathSync(join(home, "sessions"))
    } catch {
      continue
    }
    groups.set(real, (groups.get(real) ?? 0) + 1)
  }
  return Math.max(1, ...groups.values())
}

export function readCodexFactor(repo: string): CodexTokenFactor | null {
  try {
    const got = JSON.parse(readFileSync(join(pathOf("state", repo), FILE), "utf8"))
    return Number.isFinite(got?.factor) && got.factor >= 1 && typeof got.measured_at === "string" ? got : null
  } catch {
    return null
  }
}

export function codexTokenFactor(repo: string, now = new Date()): number {
  const saved = readCodexFactor(repo)
  if (saved) return saved.factor
  const factor = measureCodexFactor()
  try {
    const file = join(ensure("state", repo), FILE)
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify({ factor, measured_at: now.toISOString() })}\n`)
    renameSync(temp, file)
  } catch (e) {
    process.stderr.write(`CODEX-TOKEN-FACTOR-FAIL ${String((e as Error).message).replace(/\s+/g, " ")}\n`)
  }
  return readCodexFactor(repo)?.factor ?? factor
}
