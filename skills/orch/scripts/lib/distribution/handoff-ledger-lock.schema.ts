// 머신 폴더의 distribute/lock 의 형식. 쥐고 놓는 곳은 lib/distribution/handoff-ledger.ts 이고, 기다리고 회수하는 규칙은 그 머리 주석의 「잠금」 이 정한다.
// 내용은 JSON 객체 `{ pid, identity, token }` 이다. pid 와 identity 는 쥔 프로세스와 그 시작 정보이고(재사용된 pid 를 구분한다), token 은 자기 잠금인지 알아보는 무작위 값이다.
// 파일이 이미 있으면 만들지 못하는 방식(wx)으로 만든다.

export const STORED = {
  path: "~/.cache/orch/distribute/lock",
  summary: "넘김 장부를 한 번에 한 프로세스만 고치게 하는 잠금이다.",
  cleanup: "고치기를 마치면 자기 잠금만 지운다. 만든 지 10초가 지났고 쥔 프로세스가 죽었거나 내용이 깨진 잠금은 다음에 기다리는 쪽이 회수한다.",
}
