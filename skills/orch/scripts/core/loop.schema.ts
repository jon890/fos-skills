// store/loop/loop.json 의 형식. 읽고 쓰는 곳은 lib/coordinator/loop.ts 의 readLoop, writeLoop 이고, 값은 loop/lifecycle.ts 가 만든다.
// 루프의 부모 프로세스만 쓴다. 틱 자식과 다른 명령은 읽기만 한다. 옆 파일에 쓴 뒤 이름을 바꾼다.
// core/loop.ts 의 생존 판정이 이 타입을 쓰는데 core 는 core 밖을 import 하지 못해 여기에 둔다.

import { isObject } from "./json.ts"

export const STORED = {
  path: "store/loop/loop.json",
  summary: "저장소의 상주 루프 하나가 맡은 Run, 살아 있는 표시, 마지막 틱의 결과를 적는다.",
  cleanup: "명령이 지우지 않는다. 새로 뜬 루프가 `errors`, `ci`, `stalls`, 보내지 못한 `restart_notices` 를 이어받아 새로 쓴다.",
}

// 시각은 모두 ISO 8601 UTC 다
export type LoopState = {
  // 루프가 시작할 때 자기 번들의 plugin.json 에서 읽은 버전. 이 키가 없는 옛 루프는 상태 줄에 `-` 로 보인다
  bundle_version?: string | null
  // 루프 부모 프로세스의 pid
  pid: number
  // 루프가 묶인 Run. 묶이지 않았으면 null 이고, 읽지 못했으면 키가 없다(loop/lifecycle.ts 머리 주석의 「명의」)
  bound_run?: string | null
  // 루프를 띄운 터미널의 핸들. 같은 Run 의 다른 터미널이 --start 하면 이 값과 대조해 바뀐 명의로 다시 띄운다
  terminal_handle?: string
  // 주 Run. runs 의 첫째이고, 등록이 없으면 --run 이나 finish.run 이다. 둘 다 없으면 null
  run: string | null
  // 등록된 Run 목록. 앞이 주 Run 이다. 없거나 깨졌으면 누구의 루프인지 몰라 멈추지도 합류하지도 않는다
  runs?: string[]
  // 루프가 맡은 저장소의 주 checkout 경로
  repo: string
  // 루프가 쓰는 틱 간격(초). 생존 판정의 한도를 이 값으로 정한다
  tick_sec: number
  // 보내지 못한 재시작 알림. Run 마다 이전 alive_at 이다.
  // 성공한 알림은 목록에서 뺀다. 앞 루프에서 등록을 뺀 Run 은 전송에 실패해도 한 번 시도한 뒤 뺀다. 지금 등록된 Run 의 실패는 다음 틱이 다시 시도한다
  restart_notices?: Record<string, string>
  started_at: string
  // 부모가 살아 있는 표시. 틱과 따로 도는 생존 타이머(기본 30초)와 틱의 끝이 쓴다
  alive_at: string
  // 마지막 틱 결과의 tick_at. 상태 보고용이고 생존 판정에 쓰지 않는다. 결과 줄 없이 끝난 틱은 앞 값을 그대로 두고, 아직 틱이 없으면 null 이다
  last_tick: string | null
  // 이 루프가 뜬 뒤 끝난 틱 수
  ticks: number
  // 출처마다 마지막으로 알린 오류 이유. 성공했거나, 알림을 보내지 못했거나, GitHub 연결 장애면 null 이다. 키는 `<출처>@<Run>` 이고, 공유 출처는 `<출처>@<주 Run>`, Run 이 없으면 출처 이름 그대로다.
  // 출처 목록과 알리는 때, 키를 지우는 때는 loop/steps/errors.ts 머리 주석의 「오류 줄 억제」 가 정한다.
  // `<출처>-limited@<Run>` 은 오류가 아니라, GitHub 조회 한도로 하지 못한 일을 알리지 않을 기한(ISO)이다. 한도에 걸리지 않으면 null 이다(errors.ts 머리 주석의 「조회 한도」).
  // `told:<출처>` 는 오류가 아니라, 알렸지만 기록 파일에 적지 못한 것의 JSON 이다(lib/worker/told-notices.ts)
  errors: Record<string, string | null>
  // PR 번호마다 검사 상태. 열린 PR 을 읽지 못한 틱은 앞 값을 둔다
  ci?: Record<string, CiEntry>
  // dispatch 마다 멈춤 항목. 멈춤 확인이 실패한 틱은 앞 값을 둔다
  stalls?: Record<string, Stall>
  // readLoop 은 값을 검사하지 않는다. 옛 루프가 쓴 다른 키도 그대로 온다
  [key: string]: unknown
}

export type CiEntry = {
  // 검사 상태를 읽은 PR 의 HEAD 커밋
  head: string
  state: "passed" | "failed" | "pending"
  // 필수 체크만으로 정한 상태(lib/github/gh.ts 의 requiredCiState). state 와 다를 때만 있고 최신화가 쓴다
  required?: "passed" | "failed" | "pending"
  // 아래 표지는 state 가 failed 일 때만 있다.
  // 옛 상태의 표지. 남아 있으면 같은 HEAD 의 실패를 한 번 다시 알리고 표지를 없앤다. 새로 쓰지 않는다
  holdOnly?: true
  // 다른 인스턴스가 담당하는 PR 이라 알리지 않았다
  peerSkipped?: true
  // 리뷰 계정 한도 실패만 있다
  quotaOnly?: true
  // worker 가 한도 화면이나 선택 창에 있어 실패를 보내지 못했다
  unsent?: true
  // 실패한 체크가 모두 취소다
  cancelledOnly?: true
  // CI 실패가 worker 에게 갔는지 모른다는 CI-FAILED 를 아직 보내지 못했다. run 은 받을 Run, text 는 보낼 글이다. state 와 상관없이 보낼 때까지 남는다
  unsure?: { run: string; text: string }
}

export type StallState = "error" | "idle"

// 세고 다시 알리는 규칙은 loop/steps/stalls.ts 머리 주석의 「멈춤 항목」 이 정한다
export type Stall = {
  // worker 를 띄운 Run 과 worker 의 터미널 핸들
  run: string
  terminal: string
  // limited 는 일반 멈춤 없이 사용 한도 알림의 기록만 둔 항목이다. hash 는 빈 문자열, errors 와 ticks 는 0 이고 since 는 틱마다 새로 쓴다
  state: StallState | "limited"
  // 멈춘 화면의 해시(core/screen.ts 의 stallHash)
  hash: string
  // 그 멈춤에서 본 가장 많은 오류 줄 수
  errors: number
  // 그 상태를 처음 본 틱의 시각
  since: string
  // 같은 상태와 같은 hash 를 본 틱 수. 핸들러가 처리한 뒤로 다시 센다
  ticks: number
  // 코디네이터에게 알렸는지
  fired: boolean
  // 이번 한도 멈춤을 이미 알렸다. 한도가 아닌 화면을 볼 때까지 둔다. 없거나 false 면 알리지 않았다
  limitedNotified?: boolean
}

// 없거나 깨졌거나 객체가 아니면 null 이다. 칸은 검사하지 않는다. 쓰는 쪽(judgeLoop 과 아래 함수들)이 칸마다 확인한다
export function parseLoop(value: unknown): LoopState | null {
  return isObject(value) ? (value as LoopState) : null
}

// restart_notices 에서 문자열인 항목만 남긴다
export function restartEntries(value: unknown): Record<string, string> {
  const entries: Record<string, string> = {}
  if (!isObject(value)) return entries
  for (const [run, since] of Object.entries(value)) if (typeof since === "string") entries[run] = since
  return entries
}

// errors 가 객체가 아니면 빈 값이다. 이유는 검사하지 않는다
export function errorEntries(value: unknown): Record<string, string | null> {
  return isObject(value) ? (value as Record<string, string | null>) : {}
}

// ci 에서 형식이 맞는 항목만 남긴다
export function ciEntries(value: unknown): Record<string, CiEntry> {
  const entries: Record<string, CiEntry> = {}
  if (!isObject(value)) return entries
  for (const [number, entry] of Object.entries(value)) {
    if (isObject(entry) && typeof entry.head === "string" && (entry.state === "passed" || entry.state === "failed" || entry.state === "pending")) {
      const required = entry.required === "passed" || entry.required === "failed" || entry.required === "pending" ? { required: entry.required as CiEntry["state"] } : {}
      entries[number] = {
        head: entry.head,
        state: entry.state,
        ...required,
        ...(entry.state === "failed" && entry.holdOnly === true ? { holdOnly: true } : {}),
        ...(entry.state === "failed" && entry.peerSkipped === true ? { peerSkipped: true } : {}),
        ...(entry.state === "failed" && entry.quotaOnly === true ? { quotaOnly: true } : {}),
        ...(entry.state === "failed" && entry.unsent === true ? { unsent: true } : {}),
        ...(entry.state === "failed" && entry.cancelledOnly === true ? { cancelledOnly: true } : {}),
        ...(isObject(entry.unsure) && typeof entry.unsure.run === "string" && typeof entry.unsure.text === "string" ? { unsure: { run: entry.unsure.run, text: entry.unsure.text } } : {}),
      }
    }
  }
  return entries
}

// stalls 에서 형식이 맞는 항목만 남긴다
export function stallEntries(value: unknown): Record<string, Stall> {
  const entries: Record<string, Stall> = {}
  if (!isObject(value)) return entries
  for (const [dispatch, e] of Object.entries(value)) {
    if (!isObject(e) || (e.state !== "error" && e.state !== "idle" && e.state !== "limited")) continue
    if (typeof e.run !== "string" || typeof e.terminal !== "string" || typeof e.hash !== "string" || typeof e.since !== "string") continue
    if (typeof e.ticks !== "number" || !Number.isInteger(e.ticks) || e.ticks < 0 || typeof e.fired !== "boolean") continue
    // errors 가 없는 항목은 오류 줄 수를 모른다. 0 으로 두어 다음 hash 변화에서 다시 센다
    const errors = typeof e.errors === "number" && Number.isInteger(e.errors) && e.errors >= 0 ? e.errors : 0
    entries[dispatch] = {
      run: e.run,
      terminal: e.terminal,
      state: e.state,
      hash: e.hash,
      errors,
      since: e.since,
      ticks: e.ticks,
      fired: e.fired,
      ...(e.limitedNotified === true ? { limitedNotified: true } : {}),
    }
  }
  return entries
}
