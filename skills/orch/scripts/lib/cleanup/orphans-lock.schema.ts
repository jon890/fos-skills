// store/notices/orphans.lock 의 형식. 쥐고 놓는 곳은 lib/cleanup/orphan-record.ts 의 withOrphanLock 이다.
// 내용은 판정하는 명령의 pid 하나다. 잡고 회수하는 방법은 lib/coordinator/events.ts 의 acquireLock 을 따른다. 잡지 못한 쪽은 이번 판정을 건너뛴다.

export const STORED = {
  path: "store/notices/orphans.lock",
  summary: "루프와 수동 정리가 `orphans.json` 을 동시에 쓰지 않게 하는 잠금이다.",
  cleanup: "판정이 끝나면 지운다.",
}
