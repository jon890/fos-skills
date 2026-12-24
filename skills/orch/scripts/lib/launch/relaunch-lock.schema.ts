// store/workers/relaunch-lock/<dispatch>.lock 의 형식. 읽고 쓰는 곳은 lib/launch/relaunch-hold.ts 다.
//
// 잠금은 폴더이고, 안의 owner 파일에 `<쥔 프로세스의 pid> <무작위 UUID>` 한 줄을 둔다. 폴더를 만들고 옮기는 규칙은 lib/owner-lock.ts 가 갖는다.
// 옛 버전이 만든 잠금은 폴더가 아니라 pid 만 적은 파일이다. 그 pid 가 살아 있으면 똑같이 거부한다.
// owner 가 깨졌거나 pid 가 죽었으면 죽은 잠금으로 보고 회수한다.
// 같은 폴더에 만들다 만 잠금(`<잠금>.new-<토큰>`), 회수한 잠금의 묘비(`<잠금>.dead-<해시>`), 놓다 만 잠금(`<잠금>.released-<토큰>`)이 남을 수 있다.

export const STORED = {
  path: "store/workers/relaunch-lock/<dispatch>.lock",
  summary: "dispatch 하나에 `orch worker relaunch` 나 후속 지시를 보내는 실행이 하나만 돌게 하는 잠금이다.",
  cleanup: "실행이 끝나면 놓는다. 묘비와 만들거나 놓다 만 폴더는 한 시간이 지난 뒤 같은 dispatch 의 다음 잠금이 지운다. 빈 폴더 `relaunch-lock/` 은 지우지 않는다.",
}
