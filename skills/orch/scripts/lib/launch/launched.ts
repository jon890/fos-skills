// launch-worker.ts 가 띄운 worker 의 기록. cleanup/steps/worktrees.ts 가 「코디네이터가 띄운 터미널」 을 확인하는 근거다.
//
// Orca 는 worker 가 끝난 터미널에 입력이 들어가면 `user_owned` 로 기록한다. 사람이 넘겨받은 것과 이 자동 기록을 필드로 구분할 수 없어,
// 코디네이터가 띄운 터미널도 사람 터미널로 보고 워크트리를 남겼다. 띄운 쪽이 기록을 남기면 sweep 이 그 기록으로 구분한다.
//
// 위치: <orch 루트>/state/launched-workers/<dispatch>.json. dispatch 마다 파일 하나라 병렬로 띄워도 서로 덮지 않는다.
// 내용: { dispatch, task, terminal, worktree, branch, run, spec, lint_ack, opens_pr, open_pr_ack, agent, model, effort, effective, experiment }. worktree 밖은 모르면 null 이거나 없다. spec 은 그 dispatch 에 준 지시서의 절대경로다.
// agent, model, effort 는 launch-worker 와 worker resume 이 공통으로 적는다. Orca 가 그 dispatch 의 실행 설정을 모르므로
// 다음 resume 이 이 값으로 같은 에이전트를 다시 띄운다.
// branch 는 워크트리와 지시서가 정리된 뒤에도 질문의 PR 종료를 확인할 때 쓴다. 옛 기록에는 없을 수 있다.
// lint_ack 은 spec-lint 가 막을 발견을 냈는데 `--lint-ack` 으로 넘기고 띄운 이유다.
// main_guard 와 not_main 은 메인 확인 표지와 우회 이유다(REQ11~13). 처음 띄운 소유 예외는 후속/재개에도 보존한다.
// state/launched-workers/not-main/ 은 우회 전용 기록이며 worker 목록에는 넣지 않는다.
// 다시 띄우기(--retry-of)와 `--terminal` 이어 쓰기는 새 dispatch 를 만들어 새 파일이 생긴다. send-to-worker 의 후속 일도 Orca send 의 새 dispatch 로 기록한다.
// 그래서 한 워크트리에 쓴 지시서(첫 지시서, 이어받기, 충돌 해소, 후속)는 그 워크트리를 가리키는 기록들의 spec 이다.
//
// 내보내는 것:
//     recordLaunch   기록을 쓴다. 실패하면 던진다
//     readLaunch     기록을 읽는다. 없거나 형식이 다르면 null
//     launchUnreadable  기록 파일은 있는데 읽지 못하면 true
//     forgetLaunch   기록을 지운다. 없어도 통과한다
//     saveUndelivered   끝낼 후속 dispatch 가 받은 지시를 기록에 적는다. 같은 dispatch 의 앞 항목은 바꾼다
//     dropUndelivered   전했거나 알린 지시를 기록에서 지운다. 기록이 없어도 통과한다
//     launchesAt     그 워크트리를 가리키는 기록 전부. 폴더가 없으면 빈 목록
//     latestTaskLaunch  같은 Task 의 가장 최근 기록. 영구 이력 도입 전 ready Task 의 호환에 쓴다
//     allLaunches    저장소의 기록 전부. 최신순
//
// 최신순은 파일 수정 시각이 큰 쪽이 앞이다. Linux 는 같은 초에 쓴 파일의 수정 시각이 같을 수 있어, 같으면 dispatch id 가 큰 쪽을 앞에 둔다.
// 동점 키가 없으면 디렉터리 읽기 순서가 순서를 정해 실행마다 최신이 달라진다.

import type { Generation } from "../accounts/model-generation.ts"
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { namesIn, realPath, textOf } from "../fs.ts"
import { git } from "../git.ts"
import { stateFile, type StateFile } from "../state-layout.ts"

export type CandidateOverride = {
  row: string | null
  agent: string | null
  model: string | null
  effort: string | null
  reason: string
  effortLimit?: string | null
  from?: { agent: string | null; model: string | null; effort: string | null; outsideReason?: string }
}
// 옛 교대가 남긴 기록. 새 띄우기는 쓰지 않고, 앞서 띄운 worker 의 이어하기와 재시도가 처음 선택을 찾을 때만 읽는다
export type Alternation = { grade: string; agent: "claude" | "codex"; reason: string; from: NonNullable<CandidateOverride["from"]> }
// generation 은 띄울 때 바꾼 모델 세대(lib/accounts/model-generation.ts), modelId 는 Claude 를 계열 이름으로 띄웠을 때 세션 기록에서 읽은 실제 모델 ID 다
export type Effective = {
  agent?: string | null
  model?: string | null
  effort?: string | null
  candidateOverride?: CandidateOverride
  alternation?: Alternation
  generation?: Generation
  modelId?: string | null
  /** 내부 배정과 한도 판정 전 지시서에 맞춰 확인한 요청 조합. */
  requested?: NonNullable<CandidateOverride["from"]>
  selection_changes?: string[]
  model_unverified?: true
}
export type MainGuardStamp = { version: 1; main: string | null; caller_repo: string; target_repo: string }

export type Launch = {
  // 파싱 결과 전용. 깨진 새 표지를 옛 worker 로 간주하지 않는다.
  invalid_main_guard?: true
  main_guard?: MainGuardStamp
  not_main?: string | null
  // PR 준비 보고를 요구하지 않는 dispatch. --no-pr, 리뷰 행, 머지하지 않는 지시서에서 정한다.
  completion?: "none" | null
  // PR 을 여는 작업인지. 열린 PR 상한이 시작한 작업을 셀 때 쓴다(lib/launch/launch-queue.ts 의 opensPr). 옛 기록에는 없다
  opens_pr?: boolean
  // 열린 PR 상한을 --open-pr-ack 으로 넘긴 이유
  open_pr_ack?: string
  branch?: string | null
  // 띄울 때 준 --base. spec-lint 가 이 worker 가 고친 파일을 셀 때 쓴다. 주지 않았거나 옛 기록이면 없다
  base?: string
  // 기록할 때 base 와 갈라진 커밋. recordLaunch 가 채운다. base 가 squash 로 머지되고 지워진 뒤에도 worker 의 커밋만 가려낸다
  base_commit?: string
  dispatch: string
  work_id?: string
  task?: string | null
  terminal: string | null
  worktree: string
  run: string | null
  spec?: string | null
  lint_ack?: string | null
  agent?: string | null
  model?: string | null
  effort?: string | null
  effective?: Effective | null
  experiment?: string | null
  // 띄울 때 고른 계정 id(model-measurement 설계 「계정 기록」). 시스템 기본은 system-default, null 은 모름. 옛 기록에 없다
  account?: string | null
  // 검증 지시서를 띄우며 검증을 등록한 번호. 이어하기와 메인 교체도 그대로 넘긴다. 번호 없이 띄운 옛 기록을 이어 띄우면 앞 dispatch 를 적는다
  verification?: string
  // `orch worker resume` 이 이어 띄운 dispatch. from 은 옛 dispatch, session 은 이어 연 세션, at 은 연결한 시각이다.
  // 상주 루프가 얼마 동안 같은 세션의 다른 터미널을 찾는 데 쓴다(loop/steps/resume-twins.ts). notified 는 이미 알린 문제의 이름들이다.
  resumed?: { from: string; session: string; at: string; notified?: string[] }
  // 끝낸 후속 dispatch 가 받았지만 아직 전하지 못한 지시. 끝내기 전에 적고, 전했거나 알린 뒤 지운다
  undelivered?: Undelivered[]
}

// 같은 세션을 돌아 끝낸 후속 dispatch 하나. ending 은 끝내기와 뒤처리를 아직 확인하지 못했다는 표시다.
// close 는 worker-stop 으로 터미널까지 닫는 것(상주 루프), keep 은 worker-abandon 으로 dispatch 만 끝내고 터미널을 이어 쓰는 것(worker resume)이다.
// since 는 끝났는지 모르는 상태를 처음 본 시각, notified 는 그 상태가 오래가 메인에 알렸다는 표시다
export type Undelivered = { dispatch: string; task: string | null; terminal: string | null; spec: string | null; ending?: "close" | "keep"; since?: string; notified?: true }

const DIR = "launched-workers"

// 최신순 비교. 수정 시각이 큰 쪽이 앞이고, 같으면 dispatch id 가 큰 쪽이 앞이다(디렉터리 순서에 기대지 않는다).
function newerFirst(a: { at: number; name: string }, b: { at: number; name: string }): number {
  return b.at - a.at || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0)
}

const dirOf = (repo: string): StateFile => stateFile(repo, DIR)

function fileOf(repo: string, dispatch: string): StateFile | null {
  // dispatch id 가 경로 조각이 되므로 한 단계 이름일 때만 쓴다
  if (!/^[\w.-]+$/.test(dispatch) || dispatch.startsWith(".")) return null
  return stateFile(repo, DIR, `${dispatch}.json`)
}

export function recordLaunch(repo: string, launch: Launch): void {
  const file = fileOf(repo, launch.dispatch)
  if (!file) throw new Error(`dispatch id 를 파일 이름으로 쓸 수 없다: ${launch.dispatch}`)
  const forked = launch.base && !launch.base_commit && existsSync(join(launch.worktree, ".git")) ? git(launch.worktree, ["merge-base", `origin/${launch.base}`, "HEAD"]) : null
  if (forked?.code === 0 && forked.stdout.trim()) launch = { ...launch, base_commit: forked.stdout.trim() }
  file.write((path) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileAtomic(path, `${JSON.stringify({ ...launch, worktree: realPath(launch.worktree) })}\n`)
  })
}

function resumedOf(value: unknown): Pick<Launch, "resumed"> {
  if (typeof value !== "object" || value === null) return {}
  const { from, session, at, notified } = value as Record<string, unknown>
  if (typeof from !== "string" || typeof session !== "string" || typeof at !== "string") return {}
  const told = Array.isArray(notified) ? notified.filter((name): name is string => typeof name === "string") : []
  return { resumed: { from, session, at, ...(told.length ? { notified: told } : {}) } }
}

function undeliveredOf(value: unknown): Pick<Launch, "undelivered"> {
  const text = (x: unknown) => (typeof x === "string" && x ? x : null)
  const left = (Array.isArray(value) ? value : [])
    .filter((entry) => text(entry?.dispatch))
    .map(({ dispatch, task, terminal, spec, ending, since, notified }): Undelivered => ({
      dispatch,
      task: text(task),
      terminal: text(terminal),
      spec: text(spec),
      ...(ending === "close" || ending === "keep" ? { ending } : {}),
      ...(typeof since === "string" ? { since } : {}),
      ...(notified === true ? { notified } : {}),
    }))
  return left.length ? { undelivered: left } : {}
}

export function readLaunch(repo: string, dispatch: string): Launch | null {
  const file = fileOf(repo, dispatch)
  const saved = file && textOf(file)
  if (saved === null) return null
  try {
    const data: unknown = JSON.parse(saved)
    if (typeof data !== "object" || data === null) return null
    const v = data as Record<string, unknown>
    if (v.dispatch !== dispatch || typeof v.worktree !== "string") return null
    const text = (x: unknown) => (typeof x === "string" && x ? x : null)
    const stamp = v.main_guard as MainGuardStamp | undefined
    const invalidStamp =
      Object.hasOwn(v, "main_guard") &&
      (!stamp ||
        typeof stamp !== "object" ||
        Array.isArray(stamp) ||
        stamp.version !== 1 ||
        !(stamp.main === null || typeof stamp.main === "string") ||
        typeof stamp.caller_repo !== "string" ||
        typeof stamp.target_repo !== "string")
    const extras = {
      ...(invalidStamp || v.invalid_main_guard === true ? { invalid_main_guard: true as const } : stamp ? { main_guard: stamp } : {}),
      ...(typeof v.not_main === "string" ? { not_main: v.not_main } : {}),
      ...(typeof v.work_id === "string" ? { work_id: v.work_id } : {}),
      ...(typeof v.verification === "string" && v.verification ? { verification: v.verification } : {}),
      ...(typeof v.opens_pr === "boolean" ? { opens_pr: v.opens_pr } : {}),
      ...(typeof v.open_pr_ack === "string" && v.open_pr_ack ? { open_pr_ack: v.open_pr_ack } : {}),
      ...(typeof v.base === "string" && v.base ? { base: v.base } : {}),
      ...(typeof v.base_commit === "string" && v.base_commit ? { base_commit: v.base_commit } : {}),
      ...resumedOf(v.resumed),
      ...undeliveredOf(v.undelivered),
    }
    const raw = typeof v.effective === "object" && v.effective !== null ? (v.effective as Effective) : null
    const override = raw?.candidateOverride
    const candidateOverride =
      override && typeof override === "object" && typeof override.reason === "string" && override.reason.trim()
        ? {
            row: text(override.row),
            agent: text(override.agent),
            model: text(override.model),
            effort: text(override.effort),
            reason: override.reason,
            ...(override.from && typeof override.from === "object"
              ? {
                  from: {
                    agent: text(override.from.agent),
                    model: text(override.from.model),
                    effort: text(override.from.effort),
                    ...(typeof override.from.outsideReason === "string" ? { outsideReason: override.from.outsideReason } : {}),
                  },
                }
              : {}),
            ...(override.effortLimit !== undefined ? { effortLimit: text(override.effortLimit) } : {}),
          }
        : null
    const gen = raw?.generation
    const generation =
      gen && typeof gen === "object" && typeof gen.from === "string" && typeof gen.to === "string" ? { from: gen.from, to: gen.to, reason: typeof gen.reason === "string" ? gen.reason : "" } : null
    const turn = raw?.alternation
    const alternation =
      turn && typeof turn.grade === "string" && (turn.agent === "claude" || turn.agent === "codex") && typeof turn.reason === "string" && turn.from && typeof turn.from === "object"
        ? { grade: turn.grade, agent: turn.agent, reason: turn.reason, from: { agent: text(turn.from.agent), model: text(turn.from.model), effort: text(turn.from.effort) } }
        : null
    const effective = raw
      ? {
          agent: text(raw.agent),
          model: text(raw.model),
          effort: text(raw.effort),
          ...(candidateOverride ? { candidateOverride } : {}),
          ...(alternation ? { alternation } : {}),
          ...(generation ? { generation } : {}),
          ...(raw.modelId !== undefined ? { modelId: text(raw.modelId) } : {}),
          ...(raw.requested && typeof raw.requested === "object" ? { requested: { agent: text(raw.requested.agent), model: text(raw.requested.model), effort: text(raw.requested.effort) } } : {}),
          ...(Array.isArray(raw.selection_changes) ? { selection_changes: raw.selection_changes.filter((reason) => typeof reason === "string") } : {}),
          ...(raw.model_unverified === true ? { model_unverified: true as const } : {}),
        }
      : null
    return {
      ...extras,
      ...(v.completion === "none" ? { completion: "none" as const } : {}),
      dispatch,
      branch: text(v.branch),
      task: text(v.task),
      terminal: text(v.terminal),
      worktree: v.worktree,
      run: text(v.run),
      spec: text(v.spec),
      lint_ack: text(v.lint_ack),
      agent: text(v.agent),
      model: text(v.model),
      effort: text(v.effort),
      effective,
      experiment: text(v.experiment),
    }
  } catch {
    return null
  }
}

// 기록 파일은 있는데 읽지 못하거나 형식이 다른가. 기록이 없는 worker 와 구분한다
export function launchUnreadable(repo: string, dispatch: string): boolean {
  const file = fileOf(repo, dispatch)
  return file !== null && file.read(existsSync) && readLaunch(repo, dispatch) === null
}

export function forgetLaunch(repo: string, dispatch: string): void {
  const file = fileOf(repo, dispatch)
  file?.read((path) => rmSync(path, { force: true }))
}

export function saveUndelivered(repo: string, launch: Launch, entry: Undelivered): Launch {
  const saved = { ...launch, undelivered: [...(launch.undelivered ?? []).filter((other) => other.dispatch !== entry.dispatch), entry] }
  recordLaunch(repo, saved)
  return saved
}

export function dropUndelivered(repo: string, dispatch: string, ended: string): void {
  const launch = readLaunch(repo, dispatch)
  if (launch?.undelivered?.some((entry) => entry.dispatch === ended)) recordLaunch(repo, { ...launch, undelivered: launch.undelivered.filter((entry) => entry.dispatch !== ended) })
}

export function launchesAt(repo: string, worktree: string): Launch[] {
  const target = realPath(worktree)
  return dirOf(repo).read(() => {
    const found: Launch[] = []
    for (const name of namesIn(dirOf(repo))) {
      if (!name.endsWith(".json")) continue
      const launch = readLaunch(repo, name.slice(0, -".json".length))
      if (launch && (launch.worktree === target || launch.worktree === worktree)) found.push(launch)
    }
    return found
  })
}

// 이력 도입 전 ready Task 도 이어 띄울 수 있게 정리용 기록에서 가장 최근 dispatch 를 찾는다.
export function latestTaskLaunch(repo: string, task: string): Launch | null {
  return allLaunches(repo).find((launch) => launch.task === task) ?? null
}

// 저장소의 띄우기 기록만 최신순으로 읽는다. 우회 전용 하위 폴더는 worker 가 아니다.
export function allLaunches(repo: string): Launch[] {
  return dirOf(repo).read((dir) => {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return []
      throw e
    }
    return names
      .filter((name) => name.endsWith(".json"))
      .map((name) => ({ name, launch: readLaunch(repo, name.slice(0, -5)), at: statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
      .sort(newerFirst)
      .flatMap((row) => (row.launch ? [row.launch] : []))
  })
}
