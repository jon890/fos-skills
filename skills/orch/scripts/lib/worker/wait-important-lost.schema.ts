// store/notices/wait-important-lost.json 의 형식. 읽고 쓰는 곳은 lib/worker/lost-workers.ts 다. 전송이 성공한 뒤에만 lost 를 적어, 실패하면 다음 틱이 다시 보낸다.
// 옛 wait 명령이 쓰던 이름과 꼴(한 칸 들여쓰기)을 그대로 둔다. 이미 처리한 dispatch 의 기록을 이어 써 다시 알리지 않으려는 것이다.
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "store/notices/wait-important-lost.json",
  summary: "끊긴 worker 의 dispatch 가운데 이미 알렸거나 알리지 않기로 한 것을 적어 `WORKER-LOST` 를 두 번 보내지 않게 한다.",
  cleanup: "명령이 지우지 않는다. 지우면 다음 틱이 이미 끊긴 worker 를 모두 알리지 않고 적기만 한다.",
}

export type WaitImportantLost = {
  // Run id 마다 dispatch id 에서 `<종류> <적은 시각(초 단위 ISO 8601 UTC)>` 로 간다. Run 의 칸이 없으면 처음 보는 Run 이라, 이미 끊긴 dispatch 를 history 로 적기만 한다.
  // 이미 있는 dispatch 는 덮지 않는다. 종류는 아래와 같다.
  //   lost                WORKER-LOST 로 알렸다
  //   history             Run 을 처음 봤을 때 이미 끊겨 있어 알리지 않았다
  //   operator_close, worker_report, abandoned   일부러 끝낸 작업이라 알리지 않았다(core/lost-workers.ts 의 deliberateEnd)
  //   handled             옛 `wait ack-lost` 가 처리했다고 적은 것이다. 이 종류만 앞 값을 덮는다
  [run: string]: Record<string, string>
}

// 파일 전체가 객체인지는 읽는 쪽(lib/worker/lost-workers.ts)이 먼저 확인한다. Run 안의 값은 lostOfRun 이 확인한다
export function parseWaitImportantLost(value: unknown): WaitImportantLost {
  return objectOr(value)
}

// 그 Run 의 기록. 없거나 객체가 아니면 빈 기록이다
export function lostOfRun(data: WaitImportantLost, run: string): Record<string, string> {
  return objectOr(data[run])
}
