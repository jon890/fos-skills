// 머신 폴더 cloud/launch.lock 의 형식. 내용이 없는 파일이고 flock 으로 잡는다(lib/flock.ts). 잡는 곳은 gate.ts 의 withCloudLock 이다

export const STORED = {
  path: "~/.cache/orch/cloud/launch.lock",
  summary: "이 맥의 모든 저장소가 클라우드 동시 수를 세고 자리를 잡는 일을 한 번에 하나씩 하게 하는 잠금이다.",
  cleanup: "지우지 않는다. 프로세스가 끝나면 잠금이 풀리고 파일은 남는다.",
}
