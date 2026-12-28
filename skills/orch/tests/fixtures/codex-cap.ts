// 머신 설정의 Codex 주간 상한과, 루프가 이미 읽어 둔 사용량을 파일로 놓는다. 사용량이 막 읽은 값이라 아무 명령도 계정을 조회하지 않는다.
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { CodexCapState } from "../../scripts/lib/accounts/codex-cap.schema.ts"

export type CapEnv = { ORCH_MACHINE_DIR?: string; ORCH_MACHINE_CONFIG?: string }

export function codexWeekly(env: CapEnv, { cap = 70 as number | null, used = 88, account = "system-default", state = {} as Partial<CodexCapState>, now = Date.now(), config = {} as object } = {}): void {
  mkdirSync(dirname(env.ORCH_MACHINE_CONFIG!), { recursive: true })
  mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
  writeFileSync(env.ORCH_MACHINE_CONFIG!, JSON.stringify({ ...config, ...(cap === null ? {} : { limits: { codex_weekly: cap } }) }))
  const saved: CodexCapState = { tried_at: now, error: null, reading: { account, used, resets_at: now + 48 * 3600_000, at: now }, ...state }
  writeFileSync(join(env.ORCH_MACHINE_DIR!, "codex-cap.json"), JSON.stringify(saved))
}
