// 머신 폴더 remote-slot/<호스트>/queue.lock 의 형식. 맥 공용 대기열의 잠금과 같다(slot-lock.schema.ts). 폴더 이름은 remote-slot-entry.schema.ts 에 있다

export const STORED = {
  path: "~/.cache/orch/remote-slot/<호스트>/queue.lock",
  summary: "원격 호스트 하나의 대기열 등록, 자리 잡기, 반납과 재시도 시각을 한 번에 하나씩 고치게 하는 잠금이다.",
  cleanup: "지우지 않는다. 프로세스가 끝나면 잠금이 풀리고 파일은 남는다.",
}
