// 머신 폴더 worker-launch/waiting/<저장소 해시>.json 의 형식. 읽고 쓰는 곳은 lib/machine/launch-turn.ts 이고, 무엇이 차례를 막는지도 그 파일 머리 주석의 "양보" 에 있다.
// 파일 이름은 저장소 경로(사용자 지정 위치는 그 위치도 포함)의 SHA-1 앞 16자다. 대기 목록마다 아직 차례를 못 받은 가장 이른 요청을 적는다.
// 맥의 차례 밖에만 대기가 남아 있으면 루프가 저장소를 찾도록 cause other 로 적는다.
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/worker-launch/waiting/<저장소 해시>.json",
  summary: "worker 띄우기 차례를 아직 못 받은 가장 이른 요청 또는 대기 저장소를 찾는 기록이다.",
  cleanup: "기다리는 요청이 없으면 그 저장소가 지운다. 지워도 되고, 다음 틱이 다시 적는다.",
}

// closed 는 메모리 부족이나 머신 설정 capacity.launch_cpu 의 CPU 여유 부족이다(lib/machine/machine-capacity.ts 의 launchBlock).
// closed, 맥 전체 상한(max), 증원 간격(cooling), 맥 잠금 경쟁(busy), 다른 저장소의 차례(turn)는 맥 상태 이유다. other 는 그 밖(Orca 목록 조회 실패 등)이다
export type WaitCause = "closed" | "max" | "cooling" | "busy" | "turn" | "other"

export type Waiting = {
  // 저장소 경로. 등록 시각이 같으면 이 글이 작은 쪽이 먼저다
  repo: string
  // 기본 작업 폴더가 아닌 대기 목록의 절대경로. 예전 기록과 기본 작업 폴더에는 없다
  root?: string
  // 출근한 동안 ORCH_DIR 로 여러 저장소가 한 목록을 쓸 때 그 요청의 실제 저장소. repo 와 같으면 적지 않는다
  target?: string
  // 그 저장소에서 결과도 선점도 없는 대기 요청 가운데 가장 이른 등록 시각(ms)
  registeredAt: number
  // 마지막으로 적은 시각(ms). TURN_STALE_MS 가 지나면 그 저장소의 루프가 죽은 것으로 보고 무시한다
  seenAt: number
  // registeredAt 의 요청
  id?: string
  // 그 요청을 마지막으로 시도한 시각(ms)과 뜨지 못한 이유. 아직 시도하지 않았으면 없다
  triedAt?: number
  reason?: string
  cause?: WaitCause
  // 같은 요청이 연달아 맥 공용 띄우기 잠금을 얻지 못한 첫 시각(ms)
  busySince?: number
}

// repo, registeredAt, seenAt 의 형식이 다르면 null 이다. target 과 root 는 문자열이 아니면 버린다
export function parseWaiting(value: unknown): Waiting | null {
  const entry = objectOr(value)
  if (typeof entry.repo !== "string" || !Number.isFinite(entry.registeredAt) || !Number.isFinite(entry.seenAt)) return null
  const { target, root, ...rest } = entry
  return { ...rest, ...(typeof target === "string" ? { target } : {}), ...(typeof root === "string" ? { root } : {}) } as Waiting
}
