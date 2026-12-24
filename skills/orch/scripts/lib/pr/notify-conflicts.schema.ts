// store/notices/notify-conflicts.json 의 형식. 읽고 쓰는 곳은 lib/pr/conflicts.ts 다. notify-conflicts 명령과 상주 루프의 충돌 처리가 같은 파일을 쓴다.
// 명령은 `--state` 로 다른 파일을 받을 수 있다. 옛 notify-conflicts.py 와 같은 파일이라, 열쇠를 정렬하고 두 칸 들여 쓰는 꼴도 그대로다.
// 머지 큐 뒤의 명령과 루프의 틱이 차례로 돌면 같은 충돌을 두 번 보내지 않는다. 잠금이 없어, 둘이 겹쳐 돌면 둘 다 기록을 읽은 뒤 보내 두 번 갈 수 있다.
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "store/notices/notify-conflicts.json",
  summary: "base 와 충돌한다고 이미 알린 PR 을 HEAD 와 충돌 파일마다 적어 같은 충돌을 두 번 알리지 않게 한다.",
  cleanup: "알린 기록은 명령이 지우지 않는다. 지우면 지금 충돌하는 PR 을 한 번 더 알린다. `unsure:` 항목은 그 충돌의 결과를 기록할 때 지운다.",
}

export type NotifyConflicts = {
  // 열쇠는 `<PR>@<PR HEAD SHA>#<충돌 파일 지문>`(core/conflicts.ts 의 notifiedKey)이다. 지문은 정렬한 충돌 파일 목록을 줄바꿈으로 이은 SHA-256 의 앞 12자리다.
  // worker 가 push 해 HEAD 가 바뀌거나 충돌 파일이 달라지면 열쇠가 달라져 다시 알린다. base 만 움직이면 다시 알리지 않는다. worker 가 아직 풀고 있는 같은 충돌이라서다.
  // 옛 열쇠 `<PR>@<base SHA>` 는 새 열쇠와 맞지 않아, 그 PR 은 한 번 다시 알린다.
  // 값은 충돌을 맡긴 worker 의 dispatch id 다. worker 가 없거나 보낼 수 없었으면 `orphan` 이다. 다시 알릴지는 열쇠만으로 정하고, 값은 명령의 출력에 쓴다.
  // `unsure:<위 열쇠>` 는 worker 에게 갔는지 모르는데 아직 결과를 기록하지 않은 충돌이고, 값은 `<dispatch id> <이유>` 다.
  // 코디네이터에게 알리지 못한 다음 처리가 worker 에게 다시 보내지 않고 이 이유만 다시 낸다. `--state` 를 준 명령도 이 항목은 기본 파일에 쓴다
  [key: string]: string
}

// 객체가 아니면 빈 기록이다. 값은 확인하지 않는다
export function parseNotifyConflicts(value: unknown): NotifyConflicts {
  return objectOr(value)
}
