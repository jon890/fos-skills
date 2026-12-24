// store/loop/hooks/<이벤트>.lock 의 형식. 쥐고 놓는 곳은 lib/coordinator/events.ts 이고, 규칙은 그 머리 주석의 「잠금」 이 정한다.
// 내용은 핸들러를 돌리는 명령의 pid 하나다. 파일이 이미 있으면 만들지 못하는 방식(wx)으로 만든다.
// 회수하는 동안에는 `<이벤트>.lock.reclaim-<pid>-<uuid>` 로 이름을 바꿔 떼어 낸다.

export const STORED = {
  path: "store/loop/hooks/<이벤트>.lock",
  summary: "같은 이벤트의 핸들러가 한 번에 하나만 돌게 하는 잠금이다.",
  cleanup: "핸들러가 끝나면 자기 pid 가 든 잠금만 지운다. 죽은 pid 의 잠금은 다음 실행이 회수한다. 빈 폴더는 정리가 `cleanup.state_days` 뒤에 지운다.",
}
