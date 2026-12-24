// store/records/test-times.jsonl 의 형식. 파일을 읽고 쓰는 곳은 lib/records/test-times.ts 다.
// 기록을 만들고 판단하는 core/test-times.ts 가 이 타입을 쓰고 core 는 lib 을 import 할 수 없어 core 에 둔다.
import { isObject } from "./json.ts"

export const STORED = {
  path: "store/records/test-times.jsonl",
  summary: "CI 와 로컬의 전체 테스트 실행 한 번에 걸린 시간을 한 줄씩 적는다.",
  cleanup: "쓸 때 8주(core/test-times.ts 의 KEEP_DAYS) 지난 줄과 깨진 줄을 버린다.",
}

// 로컬 실행을 시작할 때 잰 이 머신의 상태(lib/machine/machine-capacity.ts 의 observe). 끝난 뒤에 재면 방금 끝난 테스트의 부하가 섞인다. CI 줄은 null 이다
export type Machine = {
  // 무거운 검사를 받을 수 있는 상태였는지와, 아니면 그 이유
  open: boolean
  reason: string | null
  // CPU 여유와 메모리 free 의 백분율
  cpuIdlePct: number
  memFreePct: number
} | null

export type TimesRecord = {
  v: 1
  // 느려졌는지의 판단은 ci 줄만 본다
  source: "ci" | "local"
  // CI run id. 같은 run 의 CI 줄은 하나만 두고, 이후 재시도를 읽으면 그 줄을 바꾼다. 로컬 실행은 null 이다
  run: string | null
  sha: string | null
  // 실행 시각(ISO 8601 UTC)
  at: string
  // run-tests 형식이면 shard 마다 끝 줄의 걸린 시간 합, junit 형식이면 묶음 시간의 합(초). junit 결과에는 shard 의 실제 걸린 시간이 없다
  totalSec: number
  // 테스트 파일이나 묶음의 이름마다 걸린 초. 실패한 것은 넣지 않는다
  files: Record<string, number>
  // 실패한 테스트 파일이나 묶음의 이름
  failed: string[]
  machine: Machine
}

// 기록 줄 하나를 읽는다. 꼴이 틀리면 null 이다(읽을 때 건너뛰고 쓸 때 버린다).
// run, sha, failed, machine 은 틀려도 줄을 버리지 않는다. run, sha, machine 은 null 로 읽고 failed 는 문자열만 남긴다
export function parseRecord(line: string): TimesRecord | null {
  let data: unknown
  try {
    data = JSON.parse(line)
  } catch {
    return null
  }
  if (!isObject(data) || data.v !== 1 || (data.source !== "ci" && data.source !== "local")) return null
  if (typeof data.at !== "string" || Number.isNaN(Date.parse(data.at)) || typeof data.totalSec !== "number" || !isObject(data.files)) return null
  if (!Object.values(data.files).every((sec) => typeof sec === "number")) return null
  const failed = Array.isArray(data.failed) ? data.failed.filter((name): name is string => typeof name === "string") : []
  return {
    v: 1,
    source: data.source,
    run: typeof data.run === "string" ? data.run : null,
    sha: typeof data.sha === "string" ? data.sha : null,
    at: data.at,
    totalSec: data.totalSec,
    files: data.files as Record<string, number>,
    failed,
    machine: isObject(data.machine) ? (data.machine as Machine) : null,
  }
}
