// 머신 폴더 worker-limited.json 의 형식. 읽고 쓰는 곳은 lib/worker/worker-limited.ts 다. 이 머신의 저장소들이 함께 읽는다.
// 파일 옆 잠금 안에서 다시 읽고 rename 으로 쓴다. 한도 확인 알림은 잠금 안에서 예약과 성공 시각만 적고 잠금 밖에서 보낸다
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/worker-limited.json",
  summary: "worker 의 사용 한도를 마지막으로 기록한 시각과 Run, 제공자마다의 한도 확인 기록이다.",
  cleanup: "파일은 지우지 않는다. 한도 확인 기록은 한도가 난 뒤나 알려진 초기화 시각 뒤 24시간이 지나면 정리하고, `orch worker limit-clear` 도 지운다.",
}

export type Check = {
  // 한도에 걸린 worker 의 Run id
  run: string
  // 한도에 걸린 제공자
  provider: string
  // 한도를 본 시각(ms)
  at: number
  // Orca 경보가 알린 초기화 시각(ms). 그때까지 확인 알림을 미룬다. 저절로 풀지는 않는다. 모르면 없다
  until?: number
  // 확인 알림을 마지막으로 보내는 데 성공한 시각(ms). 아직이면 없다
  checkedAt?: number
  // 확인 알림의 전송 예약. id 는 예약한 틱이 지은 값이고 at 은 예약한 시각(ms)이다. 끝내지 못한 예약은 3분 뒤 다시 시도한다
  claim?: { id: string; at: number }
  // 그 제공자로 한도에 걸린 것을 orch 가 본 dispatch. 한도를 본 때(at)부터 24시간 동안 그 dispatch 의 Orca 멈춤 경보는 질문이 아니다(lib/coordinator/questions.ts)
  dispatches?: string[]
}

export type Limited = {
  // 사용 한도를 마지막으로 기록한 시각(ms). `WORKER-LIMITED` 를 보내는 데 성공했거나 `orch worker relaunch` 가 기록에 없던 한도를 적은 때다. 더 늦은 시각만 저장한다
  at: number
  // `[<Run id>, <제공자>]` 의 JSON 문자열에서 한도 확인 기록으로 간다
  checks?: Record<string, Check>
}

// at 이 유한한 수가 아니면 던진다. checks 안의 값은 확인하지 않는다
export function parseLimited(value: unknown): Limited {
  if (!Number.isFinite(objectOr(value).at)) throw new Error("한도 알림 시각이 숫자가 아니다")
  return value as Limited
}
