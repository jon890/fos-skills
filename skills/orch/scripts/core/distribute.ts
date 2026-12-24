// 기다리는 기능을 다른 인스턴스로 넘길지 정하는 판단이다. 파일과 네트워크를 쓰지 않는다. 읽기와 실행은 lib/distribution/distribute.ts 가 한다.
// 설계: docs/features/orch/instance-distribution/design.md 「분배 설정」, 「대기 목록과 분배 판단」, 「다시 보내기와 기록 잠금」.
//
// 설정
//   머신 설정 distribute.instances  [{ id, max(기본 DEFAULT_INSTANCE_MAX) }]. 순서가 우선순위다. id 는 머신 정책의 peers[].id 다.
//     unattended 키는 옛 설정을 깨지 않게 검사만 하고 쓰지 않는다. 사람 없는 인스턴스도 상한과 넘길 조건만으로 고른다(PR4, 스펙 REQ18)
//   머신 설정 distribute.wait_min   대기 목록에 등록한 때부터 넘기기까지의 분(양의 정수, 기본 DEFAULT_WAIT_MIN)
//   저장소 설정 distribute.enabled  true 인 저장소만 넘긴다(기본 false). distribute.instances 는 쓸 인스턴스 id 와 순서다(없으면 머신 설정 순서)
// 후보: 저장소가 고른 id(없으면 머신 설정 전부) 가운데 머신 설정에 있고, 머신 정책이 이 저장소에 허용했고, 저장소 경계 설정에 등록한 상대다.
// 넘기지 않는 이유(대기 항목의 distributeNote 첫 낱말)
//   no-item        보드 항목을 찾지 못한 띄우기다          not-new   새로 띄우는 요청이 아니다(이어 띄우기, 터미널 재사용)
//   working        그 기능에 이 맥에서 일하는 worker 가 있다  dirty     기능 워크트리에 커밋하지 않은 변경이 있다
//   unpushed       push 하지 않은 로컬 브랜치가 있다        received  다른 인스턴스에서 넘겨받은 기능이다
//   not-ours       이슈를 다른 인스턴스가 맡았다            full      후보 인스턴스가 모두 상한에 찼다
//   private-words  대기 중인 띄우기의 지시서에 비공개 낱말이 있다(lib 가 낸다)
//   local-file     지시서 본문이 이 맥에만 있는 파일(저장소 밖의 홈, 임시 폴더나 git 이 무시하는 저장소 안 파일)을 가리킨다(lib 가 낸다)
//   only-spec      클라우드에서만 시작하는 띄우기가 있는데 지시서를 읽지 못했거나 비었거나 형식이 틀렸다. 표시 없이 넘기면 받는 쪽이 맥에서 띄운다(lib 가 낸다)
//   no-candidate   경계가 허용하고 등록한 후보가 없다       issue     이슈를 만들거나 맡지 못했다
//   handoff        인계가 이미 진행 중이거나 보내지 못했다
//   other-repo     기능 폴더가 다른 저장소에 있다(lib 가 낸다)  remote    GitHub 의 브랜치를 확인하지 못했다(lib 가 낸다)

import { isObject } from "./json.ts"

export const DEFAULT_INSTANCE_MAX = 2
export const DEFAULT_WAIT_MIN = 10
export const RETRY_MS = 30 * 60_000
export const DISTRIBUTE_MACHINE_KEYS: readonly string[] = ["instances", "wait_min"]

export type Instance = { id: string; max: number }
export type MachineDistribute = { instances: Instance[]; waitMin: number }
export type RepoDistribute = { enabled: boolean; instances: string[] | null }

const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1
const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== ""

// 머신 설정 distribute 절의 문제. `<경로>: <이유>` 글이다
export function machineDistributeProblems(body: unknown): string[] {
  if (!isObject(body)) return ["distribute: 객체여야 한다"]
  const found: string[] = []
  for (const [key, value] of Object.entries(body)) {
    if (!DISTRIBUTE_MACHINE_KEYS.includes(key)) found.push(`distribute.${key}: 모르는 키다. ${DISTRIBUTE_MACHINE_KEYS.join(", ")} 중 하나다`)
    else if (key === "wait_min") {
      if (!positive(value)) found.push("distribute.wait_min: 양의 정수여야 한다")
    } else if (!Array.isArray(value)) found.push("distribute.instances: 배열이어야 한다")
    else {
      const ids = new Set<string>()
      value.forEach((row, i) => {
        const at = `distribute.instances[${i}]`
        if (!isObject(row) || !text(row.id)) {
          found.push(`${at}: id(머신 정책의 peers[].id)를 둔 객체여야 한다`)
          return
        }
        if (ids.has(row.id)) found.push(`${at}: 같은 id(${row.id})가 두 번 있다`)
        ids.add(row.id)
        if (row.max !== undefined && !positive(row.max)) found.push(`${at}.max: 양의 정수여야 한다`)
        if (row.unattended !== undefined && typeof row.unattended !== "boolean") found.push(`${at}.unattended: true 나 false 여야 한다`)
        for (const key of Object.keys(row)) if (!["id", "max", "unattended"].includes(key)) found.push(`${at}.${key}: 모르는 키다. id, max, unattended 중 하나다`)
      })
    }
  }
  return found
}

// 검사를 지난 머신 설정 distribute 절을 읽는다. 절이 없으면 인스턴스가 없다. 그 머신은 넘기지 않고 받기만 한다
export function machineDistribute(body: unknown): MachineDistribute {
  const section = isObject(body) ? body : {}
  const rows = Array.isArray(section.instances) ? (section.instances as Array<Record<string, unknown>>) : []
  return {
    instances: rows.map((row) => ({ id: String(row.id), max: positive(row.max) ? row.max : DEFAULT_INSTANCE_MAX })),
    waitMin: positive(section.wait_min) ? section.wait_min : DEFAULT_WAIT_MIN,
  }
}

// 저장소 설정 distribute 절의 문제와 값. 문제가 있으면 그 절을 쓰지 않는다(분배 꺼짐)
export function repoDistribute(body: unknown): { value: RepoDistribute; problems: string[] } {
  const off: RepoDistribute = { enabled: false, instances: null }
  if (body === undefined) return { value: off, problems: [] }
  if (!isObject(body)) return { value: off, problems: ["distribute: 객체여야 한다"] }
  const problems: string[] = []
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") problems.push("distribute.enabled: true 나 false 여야 한다")
  const picked = body.instances
  if (picked !== undefined && (!Array.isArray(picked) || !picked.every(text) || new Set(picked).size !== picked.length))
    problems.push("distribute.instances: 겹치지 않는 인스턴스 id 의 배열이어야 한다")
  if (problems.length > 0) return { value: off, problems }
  return { value: { enabled: body.enabled === true, instances: Array.isArray(picked) ? (picked as string[]) : null }, problems: [] }
}

// 후보 인스턴스를 볼 순서대로 낸다. dropped 는 고르거나 머신 설정에 적었지만 쓸 수 없는 id 와 이유다
export function candidates(input: { machine: Instance[]; picked: string[] | null; allowed: string[]; registered: string[] }): { list: Instance[]; dropped: Array<{ id: string; why: string }> } {
  const byId = new Map(input.machine.map((row) => [row.id, row]))
  const order = input.picked ?? input.machine.map((row) => row.id)
  const list: Instance[] = []
  const dropped: Array<{ id: string; why: string }> = []
  for (const id of order) {
    const row = byId.get(id)
    if (!row) dropped.push({ id, why: "머신 설정 distribute.instances 에 없다" })
    else if (!input.allowed.includes(id)) dropped.push({ id, why: "머신 정책이 이 저장소에 허용한 상대가 아니다" })
    else if (!input.registered.includes(id)) dropped.push({ id, why: "저장소 경계 설정에 등록한 상대가 아니다" })
    else list.push(row)
  }
  return { list, dropped }
}

// 대기 목록의 한 줄에서 판단에 쓰는 칸(lib/launch/launch-queue.ts 의 LaunchWait)
export type WaitRow = {
  id: string
  command: "launch" | "resume"
  args: string[]
  registeredAt: number
  item?: string
  stage?: string
  // 대기 중인 띄우기의 지시서 경로. 분배가 인계 본문을 읽을 때 쓴다. 없을 수 있다
  spec?: string | null
  // 지시서가 `cloud: only` 인 띄우기. 지시서 본문과 함께가 아니면 넘기지 않는다
  cloudOnly?: true
  // 그 지시서를 읽지 못한다고 이미 알렸다
  cloudSpecLost?: true
  worktree?: string
  claimedAt?: number
  outcome?: unknown
  reuseTerminal?: string
  replaceTerminal?: string
  resumeDispatch?: string
  distributeNote?: string
  // 열린 PR 상한에 걸린 이유. 다른 인스턴스에서 시작해도 PR 이 늘어나므로 그 기능을 넘기지 않는다
  prHold?: string
  // 같은 지시서의 후속 지시가 이 맥의 worker 에게 갔는지 모른다. 넘기면 같은 일이 두 번 시작될 수 있어 그 기능을 넘기지 않는다
  held?: unknown
}
export type Waiting = { item: string | null; rows: WaitRow[]; registeredAt: number }

// 결과도 선점도 없는 항목을 기능(보드 항목)으로 묶고, 가장 이른 등록이 waitMin 분을 넘긴 묶음을 등록 순서로 낸다.
// 보드 항목이 없는 띄우기는 한 줄짜리 묶음이다(넘기지 않고 이유만 적는다)
export function dueFeatures(rows: WaitRow[], now: number, waitMin: number): Waiting[] {
  const groups = new Map<string, Waiting>()
  for (const row of rows) {
    if (row.outcome || row.claimedAt !== undefined) continue
    const key = row.item ? `item:${row.item}` : `row:${row.id}`
    const group = groups.get(key) ?? { item: row.item ?? null, rows: [], registeredAt: row.registeredAt }
    group.rows.push(row)
    group.registeredAt = Math.min(group.registeredAt, row.registeredAt)
    groups.set(key, group)
  }
  return [...groups.values()]
    .filter((group) => !group.rows.some((row) => row.prHold !== undefined || row.held !== undefined) && now - group.registeredAt >= waitMin * 60_000)
    .sort((a, b) => a.registeredAt - b.registeredAt)
}

// 이어 띄우거나 기존 터미널, 기존 Task 를 쓰는 띄우기 인자(worker/launch-worker.ts). 새로 띄우는 요청이 아니다
const NOT_NEW_ARGS: readonly string[] = ["--terminal", "--resume-remote", "--retry-of", "--task"]
const notNewArg = (arg: string) => NOT_NEW_ARGS.some((name) => arg === name || arg.startsWith(`${name}=`))

export type Refusal = { reason: string; text: string }
export type Facts = {
  // 그 기능에 이 맥에서 일하는 worker 줄이 있다
  working: boolean
  // 기능 워크트리에 커밋하지 않은 변경이 있다
  dirty: boolean
  // 그 이슈의 받은 인계 기록. returned 는 이 맥이 넘겼다가 되돌아온 기록이다
  received: Array<{ returned: boolean; at: number }>
  // 이슈를 지금 맡은 쪽. 이슈가 없거나 맡은 쪽이 없으면 none 이다
  holder: "self" | "other" | "none"
  // 끝나지 않은 인계 번호(준비 표시 포함)
  handoff: string | null
}

// 넘길 수 있는 기능인지. 넘길 수 없으면 이유다(스펙 REQ4)
export function eligibility(waiting: Waiting, facts: Facts): Refusal | null {
  if (!waiting.item) return { reason: "no-item", text: "보드 항목을 찾지 못한 띄우기라 넘기지 않는다" }
  const notNew = waiting.rows.find((row) => row.command !== "launch" || row.reuseTerminal || row.replaceTerminal || row.resumeDispatch || row.args.some(notNewArg))
  if (notNew) return { reason: "not-new", text: "새로 띄우는 worker 가 아니라(이어 띄우기나 터미널 재사용) 넘기지 않는다" }
  if (facts.handoff) return { reason: "handoff", text: `인계 ${facts.handoff} 가 끝나지 않았다` }
  if (facts.working) return { reason: "working", text: "그 기능에 이 맥에서 일하는 worker 가 있다" }
  if (facts.dirty) return { reason: "dirty", text: "기능 워크트리에 커밋하지 않은 변경이 있다" }
  // 넘겨받은 기능은 다시 넘기지 않는다. 이 맥이 넘겼다가 되돌아온 기능도 같다. PR4 부터 되돌아오는 일은 사용자가 가져온 때뿐이다(설계 DECISION19)
  if (facts.received.length > 0)
    return { reason: "received", text: facts.received.some((row) => row.returned) ? "사용자가 가져온 기능이라 다시 넘기지 않는다" : "다른 인스턴스에서 넘겨받은 기능이라 다시 넘기지 않는다" }
  if (facts.holder === "other") return { reason: "not-ours", text: "이슈를 다른 인스턴스가 맡았다" }
  return null
}

// 후보를 순서대로 보며 상한이 남은 첫 인스턴스를 고른다(스펙 REQ2, REQ18)
export function pickInstance(list: Instance[], counts: Record<string, number>): { instance: Instance } | Refusal {
  if (list.length === 0) return { reason: "no-candidate", text: "경계가 허용하고 등록한 후보 인스턴스가 없다" }
  const free = list.find((row) => (counts[row.id] ?? 0) < row.max)
  if (free) return { instance: free }
  return { reason: "full", text: `후보 인스턴스(${list.map((row) => `${row.id} ${counts[row.id] ?? 0}/${row.max}`).join(", ")})가 모두 상한에 찼다` }
}

// 지시서 본문(프론트매터 뒤)의 절대 경로, 홈 경로, 저장소 상대 경로 가운데 isLocal 이 이 맥에만 있다고 본 것을 처음 나온 순서로 낸다.
// 상대 경로는 `/` 가 든 낱말이다(.orch/data/... 같은 경로). 해석은 isLocal 이 저장소 기준으로 한다.
// 프론트매터의 common, loop.spec, paths 는 받는 쪽이 고쳐 쓰므로 보지 않는다. URL 안의 경로는 경로로 보지 않는다
// 조사와 줄 번호가 붙은 낱말(`plan.md를`, `plan.md:12`)은 적힌 그대로가 없을 때만 떼고 다시 본다
const PATH_TOKEN = /(?<![\w.:/~-])(?:~\/|\/|[\w.-]+\/)[^\s`'"()<>[\]{},;|*]+/g
const HANGUL_PATH_TOKEN = /(?<![\p{L}\p{N}_.:/~-])[\w.-]*[가-힣][\p{L}\p{N}_.-]*\/[^\s`'"()<>[\]{},;|*]+/gu
const PARTICLE = /(?<=[A-Za-z0-9])[가-힣]+$/

function localForm(token: string, isLocal: (path: string) => boolean): string | undefined {
  const path = token.replace(/[.,:;!?]+$/, "")
  const bare = path.replace(PARTICLE, "")
  return [path, bare, bare.replace(/:\d+(?:[-:]\d+)?$/, "")].find((form, at, all) => form.length > 1 && all.indexOf(form) === at && isLocal(form))
}

export function specLocalRefs(text: string, isLocal: (path: string) => boolean): string[] {
  const body = /^---\r?\n/.test(text) ? text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "") : text
  const found: string[] = []
  const tokens = [...body.matchAll(PATH_TOKEN), ...body.matchAll(HANGUL_PATH_TOKEN)].sort((a, b) => a.index - b.index)
  const seen = (path: string) => found.includes(path) || isLocal(path)
  for (const [token] of tokens) {
    // 낫표는 파일 이름에도 쓴다. 적힌 그대로가 없으면 낫표로 나눈 조각마다 본다
    const whole = localForm(token, seen)
    const parts = whole === undefined && /[「」『』]/.test(token) ? token.split(/[「」『』]+/).filter((part) => /\/./.test(part)) : []
    for (const path of [whole, ...parts.map((part) => localForm(part, seen))]) if (path !== undefined && !found.includes(path)) found.push(path)
  }
  return found
}

// 인계 요약의 고정 문장. 뒤에 기능 스펙 목표 절의 앞 두 문장을 붙이고 max 자에서 자른다
export function summaryHead(waitedMin: number, stage: string | null): string {
  return `자동 인계: 이 맥 대기 ${waitedMin}분. 다음 단계 ${stage ?? "미정"}.`
}

export function summaryText(head: string, goal: string | null, max: number): string {
  const full = goal ? `${head} ${goal.replace(/\s+/g, " ").trim()}` : head
  return [...full].slice(0, max).join("")
}

// 루프가 넘긴 인계의 다음 행동. 회신이 없을 때 기록 시각에서 RETRY_MS 뒤 한 번 다시 보내고, 다시 보낸 시각에서 RETRY_MS 뒤 한 번 알린다
export function retryAction(record: { auto: boolean; done: boolean; recordedAt: number; retriedAt: number | null; noticedAt: number | null }, now: number): "resend" | "notice" | null {
  if (!record.auto || record.done) return null
  if (record.retriedAt === null) return now - record.recordedAt >= RETRY_MS ? "resend" : null
  if (record.noticedAt === null) return now - record.retriedAt >= RETRY_MS ? "notice" : null
  return null
}
