// 머신 폴더 worker-launch/start-<uuid>.json 의 형식. 읽고 쓰는 곳은 lib/machine/machine-capacity.ts 의 reserveWorker 다. worker-launch/launch.lock 아래에서 만들고 회수한다.
// 띄우기 하나가 Orca 의 worker 목록에 보이기 전까지 한 자리를 잡아, 여러 저장소가 함께 띄워도 맥 전체 상한을 넘지 않게 한다

export const STORED = {
  path: "~/.cache/orch/worker-launch/start-<uuid>.json",
  summary: "띄우는 중이라 Orca 목록에 아직 없는 worker 의 자리 예약이다.",
  cleanup: "시작하지 못한 띄우기는 끝날 때 스스로 지운다. 그 밖은 다음 요청이 Orca 목록에서 확인한 것과, 띄운 프로세스가 끝나고 2분 시한이 지난 것을 회수한다. 깨진 파일도 지운다.",
}

export type WorkerStart = {
  // 띄우는 저장소의 주 checkout. 출근한 동안 개인 저장소의 자리를 세는 데 쓴다. 옛 기록에는 없다
  repo?: string
  // 띄우는 프로세스. dispatch 를 모른 채 띄우기가 끝나면 0 으로 바꿔 시한만 보게 한다
  pid: number
  // 그 프로세스의 신원(lib/process.ts 의 identity). pid 를 물려받은 다른 프로세스를 가린다
  identity: string
  // 예약한 시각(ms). pid 를 0 으로 바꿀 때 그 시각으로 다시 쓴다
  at: number
  // worker 수를 늘리는 예약인지. 옛 터미널을 대신하거나 증원 간격 안에 이어받은 자리면 false 다. terminal 을 적을 때도 false 로 바꾼다
  growth: boolean
  // 이 예약까지 센 worker 수. 없으면 마지막 증원의 수를 쓴다
  growthCount?: number
  // worker 시작 명령을 보낸 시각(ms). dispatch 를 알면 그때 다시 적는다. 아직이면 null 이다
  startedAt: number | null
  // 시작한 worker 의 dispatch id. 아직 모르면 null 이다
  dispatch: string | null
  // 이 worker 가 대신할 옛 터미널의 handle. 옛 에이전트가 살아 있는 동안 자리를 두 번 세지 않는다
  replaces?: string
  // 이미 에이전트가 도는 터미널의 handle. 시작에 실패했지만 닫지 못한 터미널이고, 있으면 시한 대신 이 터미널이 닫혔는지로 회수한다
  terminal?: string
}

// 칸은 확인하지 않는다. 비었거나 거짓인 값만 null 이다
export function parseWorkerStart(value: unknown): WorkerStart | null {
  return value ? (value as WorkerStart) : null
}
