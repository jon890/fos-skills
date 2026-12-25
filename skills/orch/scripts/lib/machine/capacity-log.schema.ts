// 머신 폴더 capacity/log.jsonl 의 형식. 한 줄이 JSON 하나다. 쓰는 곳은 lib/machine/machine-capacity.ts 의 writeLog 다.
// orch 는 줄을 지울 때 at 만 읽는다. 열림과 닫힘의 기준을 다시 정할 때 사람이 본다
import type { Observed } from "./capacity-last.schema.ts"

export const STORED = {
  path: "~/.cache/orch/capacity/log.jsonl",
  summary: "맥 상태를 판단할 때마다 CPU 여유, 메모리 free 와 그 값이 나온 계정 한도, 1분 load, 상태를 한 줄씩 남긴 기록이다.",
  cleanup: "한 시간에 한 번 하루가 지난 줄과 깨진 줄을 지운다.",
}

// at 은 판단한 시각(ms)이다
export type CapacityLogLine = { at: number } & Observed
