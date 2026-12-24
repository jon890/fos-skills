// 머신 폴더 capacity/log-pruned 의 형식. 마지막으로 정리한 시각(ms)을 담은 JSON 수 하나다. 읽고 쓰는 곳은 lib/machine/machine-capacity.ts 의 writeLog 다

export const STORED = {
  path: "~/.cache/orch/capacity/log-pruned",
  summary: "맥 상태 판단 기록 `log.jsonl` 을 마지막으로 정리한 시각이다.",
  cleanup: "지우지 않고 정리할 때마다 덮어쓴다. 깨진 파일은 읽을 때 지운다.",
}

// 없으면 0 이다. 수가 아닌 값은 NaN 이 될 수 있고, 그때도 부르는 쪽은 바로 정리한다
export function parsePrunedAt(value: unknown): number {
  return Number(value ?? 0)
}
