// 머신 폴더 heavy-slot/queue.lock 의 형식. 내용이 없는 파일이고 flock 으로 잡는다(lib/flock.ts). 잡는 곳은 slot/heavy-slot.ts 의 Queue 다

export const STORED = {
  path: "~/.cache/orch/heavy-slot/queue.lock",
  summary: "맥 공용 무거운 검사 대기열의 등록, 자리 잡기, 반납을 한 번에 하나씩 하게 하는 잠금이다.",
  cleanup: "지우지 않는다. 프로세스가 끝나면 잠금이 풀리고 파일은 남는다.",
}
