// store/records/codex-token-factor.json 의 형식. 읽고 쓰는 곳은 lib/usage/codex-token-factor.ts 다.
export const STORED = {
  path: "store/records/codex-token-factor.json",
  summary: "옛 Codex 실측 기록의 토큰을 나눌 홈 중복 수를 적는다.",
  cleanup: "지우지 않는다. 지우면 다음 읽기가 그때 홈 수로 다시 재어 옛 기록의 보정 값이 바뀔 수 있다.",
}

// 처음 읽을 때 한 번 재고 바꾸지 않는다. 나중에 계정을 더해 홈 수가 바뀌어도 옛 기록의 나눗셈은 그대로다
export type CodexTokenFactor = {
  // 이 머신의 Codex 홈 가운데 sessions 의 실제 경로가 같은 홈 수의 최댓값. 1 이상이다
  factor: number
  // 잰 시각(ISO 8601 UTC)
  measured_at: string
}

// 값이 틀리면 null 이고, 읽는 쪽이 다시 잰다
export function parseCodexTokenFactor(value: unknown): CodexTokenFactor | null {
  const got = value as CodexTokenFactor | null
  return got && Number.isFinite(got.factor) && got.factor >= 1 && typeof got.measured_at === "string" ? got : null
}
