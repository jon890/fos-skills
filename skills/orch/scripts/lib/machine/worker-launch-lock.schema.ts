// 머신 폴더 worker-launch/launch.lock 의 형식. 잡은 프로세스의 pid, 신원, 토큰을 적은 JSON 이고, 형식과 죽은 프로세스의 잠금을 회수하는 규칙은 lib/queue/queue-lock.ts 가 갖는다.
// 잡는 곳은 lib/machine/machine-capacity.ts 의 reserveWorker 다. 검사 대기열의 잠금과 따로다

export const STORED = {
  path: "~/.cache/orch/worker-launch/launch.lock",
  summary: "모든 저장소가 worker 를 띄울 자리를 한 번에 하나씩 확인하게 하는 잠금이다.",
  cleanup: "자리를 확인한 프로세스가 끝낼 때 지운다. 그 프로세스가 죽었으면 다음 요청이 회수한다.",
}
