// 머신 폴더 heavy-slot/<pid>.json 의 형식. 검사 하나의 등록이다. 쓰는 곳은 slot/heavy-slot.ts 의 Queue 이고 queue.lock 아래에서만 고친다. 순서와 자리 판정의 규칙도 그 파일에 있다.
// remote-slot/<호스트>/<pid>.json(remote-slot-entry.schema.ts)과 이미지 빌드 대기열 docker-build-slot/(slot/docker-slot.ts)의 등록도 이 형식이다.
// 상주 루프와 차례를 기다리는 검사는 잠금 없이 held, held_at, command, worktree 만 읽어 자리를 오래 쥔 검사를 알린다(lib/machine/heavy-hold.ts).
// 상주 루프는 mem_alert, ticket, worktree 로 메모리를 오래 기다린 검사도 알린다. 메모리 대기(slot/mem-gate.ts)는 held, held_at, need_gb, started_at 을 잠금 없이 읽는다

export const STORED = {
  path: "~/.cache/orch/heavy-slot/<pid>.json",
  summary: "모든 저장소가 함께 쓰는 맥 공용 무거운 검사 대기열에 선 검사 하나의 등록이다.",
  cleanup: "검사가 자리를 반납하면 지운다. 끝난 pid 의 등록은 다음 검사가 회수한다.",
}

// 검사가 서는 줄. 모듈 검사는 short, 오래 걸리는 일은 long 이다
export type Lane = "short" | "long"

export type SlotEntry = {
  // 검사를 감싼 heavy-slot 프로세스. 파일 이름과 같다. 자리를 쥔 쪽이 띄운 명령을 함께 주인으로 적은 등록(Queue.shareWith)이면 그 명령의 그룹 번호다
  pid: number
  // 대기열 순서. 검사를 처음 부른 시각(ns)이고 작을수록 먼저다. 원격에서 돌아와 다시 등록해도 처음 값을 쓴다. 문서만 바꾼 검사는 30분을 뺀 값이다. 같으면 pid 가 작은 쪽이 먼저다
  ticket: number
  // 혼자 실행하는 검사인지
  exclusive: boolean
  // 자리를 잡았는지
  held: boolean
  // 등록한 쪽이 아는 자리 수. 맥 상태 방식은 자리 수를 정해 두지 않아 0 이고, 원격 대기열은 그 저장소의 remote.slots 다
  slots: number
  // 이 검사가 쓰는 자리 수. 맥 상태 방식에만 있고 없으면 1 로 센다
  weight?: number
  // 검사를 돌리는 git 워크트리. 같은 워크트리에서는 한 번에 하나만 돈다. 저장소 밖이거나 원격 대기열이면 없다
  worktree?: string
  // 선 줄. 맥 상태 방식에만 있다. 없으면 두 줄을 모르는 옛 버전이라 short 로 세되 양보하지 않는다
  lane?: Lane
  // wait_idle 로 다른 프로세스를 기다리는 중이라는 표시. 다른 줄이 이 검사에 양보하지 않는다
  idle?: true
  // 자리를 잡은 시각(epoch ms). 자리를 잡아야 생긴다
  held_at?: number
  // 명령줄을 공백으로 이은 글. 자리를 잡아야 생긴다
  command?: string
  // 저장소 설정 heavy.memory_gb 가 정한 필요한 메모리(GB). 적지 않은 명령이면 없다. 판단은 lib/machine/memory-need.ts 가 한다
  need_gb?: number
  // 메모리 대기까지 끝나 명령을 시작한 시각(epoch ms). need_gb 가 있을 때만 적는다. 뒤 검사가 이 검사의 몫을 언제까지 남겨 둘지 센다
  started_at?: number
  // 메모리 때문에 기다린 시간이 HEAVY_MEM_ALERT_SEC(기본 15분)에 이르면 한 번 적는다. 상주 루프가 읽어 알린다(lib/machine/heavy-hold.ts 의 memoryAlerts)
  mem_alert?: MemAlert
  // 등록한 프로세스의 시계와 관계없는 시작 값(lib/holder.ts 의 startKey). 읽지 못했으면 null 이다. 이 칸이 있는 등록은 등록 시각 대신 이 값으로 pid 가 다시 쓰였는지 가린다.
  // 빌드 캐시를 줄이는 작업(loop/docker-cache-job.ts)의 등록에만 있다
  start?: string | null
  // 있으면 pid 가 그룹 번호다. 그룹에 이 글이 명령줄에 든 프로세스가 하나라도 돌면 산 등록이다
  group?: string
}

// command 는 명령줄, need 와 left 는 필요한 양과 그때 남은 양을 사람이 읽는 글로 적은 것이다
export type MemAlert = { command: string; need: string; left: string }

// 꼭 있어야 하는 칸의 형식이 다르거나 파일 이름의 pid 와 다르면 던진다. 나머지 칸은 확인하지 않는다. file 은 오류 글에 넣을 경로다
export function parseSlotEntry(value: unknown, pid: number, file: string): SlotEntry {
  if (value === null || typeof value !== "object") throw new Error(`queue entry is not an object: ${file}`)
  const row = value as SlotEntry
  for (const key of ["pid", "ticket", "slots"] as const) {
    if (typeof row[key] !== "number") throw new Error(`queue entry has no ${key}: ${file}`)
  }
  for (const key of ["exclusive", "held"] as const) {
    if (typeof row[key] !== "boolean") throw new Error(`queue entry has no ${key}: ${file}`)
  }
  if (row.pid !== pid) throw new Error(`queue PID mismatch: ${file}`)
  return row
}
