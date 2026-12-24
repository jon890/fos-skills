// store/loop/loop.log 의 형식. 쓰는 곳은 loop/steps/shared.ts 의 log 이고, 읽는 곳은 lib/board-queries/board-merge-queue.ts 다.
// 상주 루프가 내는 모든 줄을 시각 없이 그대로 붙인 글이다. 틱 자식은 stdout 에만 쓰고 부모가 그 줄을 옮긴다.
// 줄은 단계마다 다르고 `<대문자 kind> <내용>` 이 많다. 보드의 머지 큐 조회는 loop.log.1 을 앞에 이어 아래 줄을 읽으므로 모양을 바꾸지 않는다.
//   tick <n> <ISO 8601 UTC>                     틱의 시작
//   AUTO-MERGE-WAIT #<PR> <이유>                자동 머지가 기다리는 이유
//   AUTO-MERGE-BASIS #<PR> <내용>               자동 머지 판정을 통과했다
//   AUTO-MERGE #<PR> … run=<Run> log=<경로>     자동 머지가 큐를 걸었다. 도는 큐에 PR 을 넘겼으면 끝에 join=<pid> 가 붙는다

export const STORED = {
  path: "store/loop/loop.log",
  summary: "상주 루프의 출력을 모두 적는다.",
  cleanup: "더하기 전에 1MB 를 넘으면 `loop.log.1` 로 옮기고 하나만 남긴다.",
}
