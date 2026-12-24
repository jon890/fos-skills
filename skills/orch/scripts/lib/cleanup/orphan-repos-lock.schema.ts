// 머신 폴더의 orphan-repos.lock 의 형식. 쥐고 놓는 곳은 lib/cleanup/orphan-repos.ts 의 withReposLock 이고, 회수 규칙은 lib/coordinator/loop-lock.ts 가 정한다.
// 내용은 쥔 루프의 pid 한 줄이다. 기다리지 않고 잡아 보고, 다른 루프가 쥐고 있으면 그 틱은 건너뛴다.
// 다른 저장소에 쓰는 정리 자식(--other-repo)은 자기 조상 가운데 이 pid 의 루프가 있는지 보고 돈다.

export const STORED = {
  path: "~/.cache/orch/orphan-repos.lock",
  summary: "루프가 꺼진 다른 저장소를 대신 보는 루프를 머신에 하나로 두는 잠금이다.",
  cleanup: "한 차례가 끝나면 지운다. 쥔 루프가 죽었으면 다음에 온 루프가 회수한다.",
}
