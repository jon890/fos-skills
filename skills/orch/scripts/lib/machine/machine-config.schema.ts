// 사용자 설정 폴더의 config.json(머신 설정)의 형식과 키의 뜻. 읽는 곳은 lib/machine/machine-config.ts, 읽고 쓰는 명령은 `orch config <동작> --machine` 이다.
// 이 맥 하나의 값만 둔다. ORCH_MACHINE_CONFIG 로 경로를 바꾼다. 저장소 설정(config.json)의 키는 core/config-keys.ts 가 정하고, 머신 설정의 키는 그 표에 없다.
// 값 검사와 기본값(DEFAULT_*)은 core/machine-config.ts 와 core/distribute.ts 에 있다. 여기 적은 기본값의 수는 그 상수와 같다.
// 읽는 쪽은 자기 절만 검사한다. distribute 절이 틀려도 capacity 는 그대로 읽는다. 틀린 값은 `orch config set` 이 거절하고,
// 파일을 직접 고쳐 틀리면 `orch doctor` 가 `INVALID-CONFIG <파일 경로> <이유>` 로 알린다.

export const STORED = {
  path: "~/.config/orch/config.json",
  summary: "이 맥 하나의 검사와 worker 상한, 사람 없는 인스턴스 여부, 클라우드 세션, 기능 분배, 출근 모드를 정하는 머신 설정이다.",
  cleanup: "사용자가 관리한다. `orch config unset --machine` 으로 키를 지운다.",
}

// 맥 공용 검사 대기열(slot/heavy-slot.ts), worker 띄우기, 메모리 대기(slot/mem-gate.ts)가 읽는다
export type Capacity = {
  // 맥 공용 검사 대기열의 안전 상한. 맥 상태와 관계없이 동시에 도는 검사의 무게 합이 이 값을 넘지 않는다. 양의 안전한 정수, 기본 4
  slot_max?: number
  // 맥 전체 worker 의 안전 상한. worker 띄우기(`orch worker launch`, 루프의 띄우기 대기열)가 읽는다. 양의 안전한 정수, 기본 10. machine.unattended 가 참이면 기본 3
  worker_max?: number
  // 닫힌 맥이 열리는 CPU 여유 비율(%). 최근 1분 동안 노는 CPU 가 이 값 이상이어야 검사 대기열이 열린다. worker 띄우기는 보지 않는다.
  // 환경 변수 ORCH_CAPACITY_OPEN_CPU, 이 키, 기본값 순서로 읽는다. 0 이상 100 이하의 수, 기본 30
  open_cpu?: number
  // 열린 맥이 닫히는 CPU 여유 비율(%). 환경 변수 ORCH_CAPACITY_CLOSE_CPU, 이 키, 기본값 순서로 읽는다. 0 이상 100 이하의 수, 기본 15.
  // open_cpu 보다 작아야 한다. 한쪽만 적으면 다른 쪽은 기본값으로 비교한다. 파일을 직접 고쳐 같거나 커지면 읽는 쪽이 한 번 알리고 두 기준 모두 기본값을 쓴다
  close_cpu?: number
  // 검사와 worker 를 시작할 메모리 free 의 최소 비율(%). 검사 대기열의 열림과 닫힘, worker 띄우기, 메모리 대기(`orch slot mem`)가 함께 쓴다.
  // 메모리 대기의 EASY_FREE_PCT 기본값은 이 값보다 2 높다. 환경 변수 ORCH_CAPACITY_MEM, 이 키, 기본값 순서로 읽는다. 5 이상 100 이하의 수, 기본 35.
  // 파일을 직접 고쳐 범위를 벗어나면 읽는 쪽이 한 번 알리고 기본값을 쓴다
  min_mem?: number
  // worker 띄우기가 기다리는 최소 CPU 여유 비율(%). CPU 여유가 그보다 작으면 띄우기가 대기 목록에서 기다린다. 0 이상 100 이하의 수, 기본 없음.
  // 없으면 띄우기는 CPU 를 보지 않고 메모리 free, 상한, 증원 간격, 차례만 본다. 검사 대기열은 읽지 않는다
  launch_cpu?: number
  // 맥 전체 worker 수를 늘리는 띄우기 하나 뒤 다음 증원까지 기다리는 초. worker 띄우기가 읽는다. 양의 안전한 정수, 기본 120.
  // 검사 대기열의 증원 간격은 이 키와 관계없이 2분이다
  grow_interval_sec?: number
}

// 상주 루프의 대화 기록 정리와 디스크 알림은 이 절만 읽는다. 저장소 설정에는 같은 키가 없다
export type Machine = {
  // 이 머신이 사람이 없는 원격 인스턴스인지. 기본 false. `orch config set machine.unattended true --machine` 으로 적는다.
  // 참이면 capacity.worker_max 의 기본값이 3 이고, 코디네이터는 `orch relay --help` 대로 사용자 결정 질문과 확인 요청을 `orch relay ask` 로 그 기능을 넘긴 맥에 전한다.
  // 비공개 낱말 목록이 없으면 질문 전달, 되돌림의 push 와 인계 요약, 이슈 만들기를 하지 않는다.
  // 설계는 docs/features/orch/instance-distribution/design.md 의 「원격 인스턴스 코디네이터(PR3)」 다
  unattended?: boolean
  // 상주 루프가 orch 워크트리의 대화 기록을 지우기 전에 두는 보관 일수. 양의 안전한 정수나 JSON false, 기본 14. false 면 지우지 않고, 0 은 거절한다
  session_keep_days?: number | false
  // 홈 폴더 여유 알림 기준(GB, 1024^3). 0 이상의 유한한 수, 기본 50. 0 이면 여유가 음수가 될 수 없어 알림이 나가지 않는다. 음수와 false 는 거절한다
  disk_free_gb?: number
}

// 클라우드 세션의 시작(lib/cloud/gate.ts)과 알림(loop/steps/cloud-notices.ts)이 읽는다
export type Cloud = {
  // 맥 전체 Codex 동시 상한(기본 3)과 저장소별 실행 환경, Orca 계정
  codex?: { max?: number; repos: Record<string, { env: string; account: string }> }
  // 클라우드 세션을 시작할 Orca 의 Claude 계정 id. 기본 없음. 없으면 클라우드에서 시작하지 않는다. 바꾸면 `orch worker cloud-setup` 을 다시 한다
  account?: string
  // 맥 전체에서 동시에 도는 클라우드 작업 수의 상한. 양의 안전한 정수, 기본 2
  max?: number
  // 시작한 지 10분이 지나지 않아 첫 신호를 기다리는 세션을 쌓아 둘 수. 차면 줄어들 때까지 새로 시작하지 않는다.
  // max 가 더 작으면 그 값이 먼저 막는다. 양의 안전한 정수, 기본 12
  waiting_max?: number
  // 그 계정의 주간 사용량(%)이 이 값을 넘으면 시작하지 않는다. 0 이상 100 이하의 수, 기본 80
  weekly_limit?: number
  // 시작한 뒤 이 분 안에 PR 이 없으면 CLOUD-OVERDUE 로 알린다. 양의 안전한 정수, 기본 60
  deadline_min?: number
}

// 상주 루프의 분배 단계(lib/distribution/distribute.ts)가 읽는다
export type Distribute = {
  // 기다리는 기능을 넘길 인스턴스. 적은 순서가 우선순위다. 기본 없음. 없으면 넘기지 않고 받기만 한다.
  // 사람이 없는 인스턴스에도 기능 단계와 관계없이 넘기고, 그 인스턴스의 질문은 맥으로 전해진다.
  // `orch config set distribute.instances '<JSON>' --json --machine` 으로 적는다
  instances?: Array<{
    // 머신 정책의 peers[].id. 같은 id 를 두 번 적지 않는다
    id: string
    // 그 인스턴스로 넘겨 두고 끝나지 않은 기능 수의 상한. 양의 안전한 정수, 기본 2
    max?: number
    // 쓰지 않는 키다. 옛 설정을 깨지 않게 bool 이면 받고 무시한다
    unattended?: boolean
  }>
  // 대기 목록에 등록한 때부터 넘기기까지 기다리는 분. 양의 안전한 정수, 기본 10
  wait_min?: number
}

// Bash 훅(hooks/block-unapproved.ts)이 저장소 설정의 approval 절과 합쳐 읽는다. 키의 뜻은 저장소 설정과 같다(`orch config show --all approval`)
export type ApprovalGate = {
  // 사용자 승인 기록이 있어야 실행할 명령의 꼴. 기본은 빈 목록이고, 비어 있으면 훅은 아무것도 막지 않는다
  commands?: string[]
  // 있으면 승인 없이 통과시킬 옵션. `--dry-run` 과 `--help` 에 더한다
  skip_options?: string[]
}

// 출근 모드(`orch work on`)와 회사 저장소의 판정이 읽는다(lib/machine/work-mode.ts, lib/machine/work-repo.ts).
// hosts 와 paths 가 모두 비어 있으면 회사 저장소를 알 수 없어 출근 모드를 켜도 달라지는 것이 없다
export type Work = {
  // 출근 모드가 저절로 꺼지는 시각. 이 컴퓨터의 시간대로 읽는 HH:MM, 기본 19:00
  off_at?: string
  // 출근한 동안 이 맥에서 새로 띄울 수 있는 개인 저장소 worker 의 수. 양의 안전한 정수, 기본 3. 회사 저장소는 capacity.worker_max 만 본다
  personal_max?: number
  // 회사 저장소의 git 원격 호스트. 원격 가운데 하나라도 이 호스트면 회사 저장소다. 대소문자를 가리지 않고 이름 전체를 견준다. 기본 없음.
  // `orch config set work.hosts '["git.example.com"]' --json --machine` 으로 적는다
  hosts?: string[]
  // 회사 저장소를 두는 폴더. 주 checkout 이 이 폴더이거나 그 아래면 회사 저장소다. / 나 ~/ 로 시작한다. 기본 없음
  paths?: string[]
}

export type MachineConfig = {
  approval?: ApprovalGate
  capacity?: Capacity
  machine?: Machine
  cloud?: Cloud
  distribute?: Distribute
  work?: Work
  limits?: {
    // Codex 주간 사용량(%)이 이 값 이상이면 이 컴퓨터의 orch 가 Codex 를 쓰지 않는다. 띄우기와 다시 띄우기는 다른 모델을 고르고,
    // 도는 Codex worker 는 상주 루프가 다른 제공자로 바꾸고, 쉬는 Codex worker 에게는 메시지를 보내지 않고, worker 의 `codex exec` 는 훅이 막는다.
    // 사용자가 직접 연 Codex 창은 막지 않는다. 0 이상 100 이하의 수. 없으면 제공자의 소진만 판단한다.
    codex_weekly?: number
    // 이 컴퓨터의 자동 조회(상주 루프, 머지 큐가 기다리며 되풀이하는 확인, 보드의 자동 새로 고침)가 남겨 둘 github.com 의 REST 요청 수.
    // 응답 헤더의 남은 수가 이보다 적은 한도 카운터로는 초기화 시각까지 자동 조회를 보내지 않는다. 사람이 부른 명령, 이미 시작한 머지와 쓰기는 보낸다.
    // 양의 안전한 정수, 기본 없음. 없으면 남기지 않는다. GitHub 의 한도(개인 계정은 시간당 5,000)보다 작게 적는다. 읽는 곳은 lib/github/gh-counters.ts 다
    github_rest_reserve?: number
    // 위와 같고 GraphQL 의 점수다
    github_graphql_reserve?: number
  }
  // 보드 새로 고침의 이슈 닫기(lib/board/issues.ts 의 autoClose)가 읽는다. 옛 버전은 이 절을 모르는 절로 거절할 수 있어, 이 컴퓨터의 모든 루프가 새 버전인 뒤에 적는다
  issues?: {
    // 저장소 설정에 issues.auto_close 가 없는 모든 저장소에서 쓰는 값. 기본 false.
    // `orch config set issues.auto_close true --machine` 으로 적는다. 이 절이 틀리면 꺼진 것으로 본다
    auto_close?: boolean
  }
}
