// 머신 폴더 capacity/lock 의 형식. 내용이 없는 파일이고 flock 으로 잡는다(lib/flock.ts). 잡는 곳은 lib/machine/machine-capacity.ts 의 observe 다.
// 표본, 상태, 직전 판단, 기록을 이 잠금 아래에서만 쓴다

export const STORED = {
  path: "~/.cache/orch/capacity/lock",
  summary: "맥 상태 판단의 파일을 한 프로세스만 고치게 하는 잠금이다.",
  cleanup: "지우지 않는다. 프로세스가 끝나면 잠금이 풀리고 파일은 남는다.",
}
