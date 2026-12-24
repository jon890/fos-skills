// 옛 Codex 기록을 나눌 홈 중복 수(model-measurement 스펙 DECISION6). 계약은 docs/features/routing/model-measurement/design.md 의 「옛 Codex 기록 보정」 이다.
// 고치기 전 판독은 Codex 홈마다 같은 날짜 폴더를 다시 봐서, sessions 가 같은 실제 폴더인 홈 수만큼 같은 rollout 을 더했다.
// 처음 부를 때 그 홈 수의 최댓값을 재어 codex-token-factor.json 에 남기고, 그 뒤로는 읽기만 한다. 형식은 codex-token-factor.schema.ts 가 정의한다.
// 파일을 쓰지 못하면 잰 값을 그대로 돌려준다.
// 읽기만 하는 화면과 추천은 factorForReading 을 쓴다. 남긴 값이 없으면 그때 재고 파일은 쓰지 않아, 명령을 부르기 전에도 같은 값으로 보정한다.
import { existsSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { jsonOf, saveText } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import { parseCodexTokenFactor, type CodexTokenFactor } from "./codex-token-factor.schema.ts"
import { codexHomes } from "./tokens-codex.ts"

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
  return parseCodexTokenFactor(jsonOf(stateFile(repo, FILE)))
}

export function codexTokenFactor(repo: string, now = new Date()): number {
  const saved = readCodexFactor(repo)
  if (saved) return saved.factor
  const factor = measureCodexFactor()
  try {
    const data: CodexTokenFactor = { factor, measured_at: now.toISOString() }
    // 없는 저장소를 받은 보고서가 그 폴더를 만들지 않는다
    if (existsSync(repo)) saveText(stateFile(repo, FILE), `${JSON.stringify(data)}\n`)
  } catch (e) {
    process.stderr.write(`CODEX-TOKEN-FACTOR-FAIL ${String((e as Error).message).replace(/\s+/g, " ")}\n`)
  }
  return readCodexFactor(repo)?.factor ?? factor
}

// saved 는 저장소마다 readCodexFactor 로 읽은 값이다. 홈 수는 머신의 값이라 남긴 저장소가 하나라도 있으면 그 값을 쓴다
export const factorForReading = (saved: Array<number | null>): number => saved.find((factor) => factor !== null) ?? measureCodexFactor()
