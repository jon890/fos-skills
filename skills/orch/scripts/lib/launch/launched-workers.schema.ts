// store/workers/launched-workers/<dispatch>.json 의 형식. 읽고 쓰는 곳은 lib/launch/launched.ts 다.
import type { Generation } from "../accounts/model-generation.ts"

export const STORED = {
  path: "store/workers/launched-workers/<dispatch>.json",
  summary: "코디네이터가 띄운 worker 의 터미널, 워크트리, 지시서, 실행 설정을 dispatch 마다 적는다.",
  cleanup:
    "`cleanup.state_days` 가 지났고 dispatch 가 끝났고 워크트리가 없고 브랜치에 열린 PR 이 없으면 휴지통으로 옮긴다. 브랜치 칸이 없는 옛 기록은 PR 을 확인하지 않고 옮긴다. 메인을 넘겨받으며 새 dispatch 로 옮긴 worker 의 옛 기록과, 이어 띄우다 끝낸 같은 세션의 후속 dispatch 기록은 바로 지운다.",
}

// 모델 선택 표의 행과 다른 조합으로 띄운 이유. 지시서가 표 밖의 조합을 골랐거나, 사용 한도나 훅이 조합을 대체했을 때 있다
export type CandidateOverride = {
  // 모델 선택 표의 행 이름
  row: string | null
  // 고른 조합. 대체했으면 대체한 조합이다
  agent: string | null
  model: string | null
  effort: string | null
  // 그 이유. 비어 있으면 읽을 때 candidateOverride 전체를 버린다
  reason: string
  // 지시서가 고른 effort 가 표와 다를 때 표에 적힌 effort
  effortLimit?: string | null
  // 한도나 훅이 대체하기 전의 조합. outsideReason 은 지시서가 그 조합을 표 밖에서 고른 이유다
  from?: { agent: string | null; model: string | null; effort: string | null; outsideReason?: string }
}

// 옛 교대가 남긴 기록. 새 띄우기는 쓰지 않고, 앞서 띄운 worker 의 이어하기와 재시도가 처음 선택을 찾을 때만 읽는다
export type Alternation = { grade: string; agent: "claude" | "codex"; reason: string; from: NonNullable<CandidateOverride["from"]> }

// 실제 실행 조합
export type Effective = {
  agent?: string | null
  model?: string | null
  effort?: string | null
  candidateOverride?: CandidateOverride
  alternation?: Alternation
  // 띄울 때 바꾼 모델 세대(lib/accounts/model-generation.ts)
  generation?: Generation
  // Claude 를 계열 이름으로 띄웠을 때 세션 기록에서 읽은 실제 모델 ID. 읽지 못했으면 null
  modelId?: string | null
  // 내부 배정과 한도 판정 전 지시서와 대조해 확인한 요청 조합
  requested?: NonNullable<CandidateOverride["from"]>
  // 실행 조합이 요청과 달라진 이유 목록
  selection_changes?: string[]
  // 배정 기록은 있지만 실제 모델을 확인하지 못했다. 모델별 실측과 비용 계산에 요청 모델이 들어가는 것을 막는다
  model_unverified?: true
}

// 띄울 때 메인을 확인한 표지(orch-main-coordinator 스펙 REQ11~13). 이 칸이 없는 옛 기록과 main 이 null 인 기록은 원래 Run 의 그 worker 에만 쓰기 제한의 예외다
export type MainGuardStamp = {
  version: 1
  // 대상 저장소의 메인 Run. 메인이 없을 때 띄웠거나 예외로 띄웠으면 null
  main: string | null
  // 명령을 부른 저장소의 주 checkout
  caller_repo: string
  // 대상 저장소의 주 checkout
  target_repo: string
}

// dispatch 와 worktree 밖의 칸은 모르면 null 이거나 없다
export type Launch = {
  // 저장하지 않는다. 읽은 main_guard 의 형식이 깨졌을 때만 있다. 깨진 새 표지를 옛 worker 로 간주하지 않는다
  invalid_main_guard?: true
  // 처음 띄운 소유 예외를 후속과 재개에도 그대로 넘긴다
  main_guard?: MainGuardStamp
  // --not-main 으로 우회해 띄운 이유. 우회 기록은 `not-main/` 에 따로 있다(lib/coordinator/not-main.schema.ts)
  not_main?: string | null
  // PR 준비 보고를 요구하지 않는 dispatch. --no-pr, 리뷰 행, 머지하지 않는 지시서에서 정한다
  completion?: "none" | null
  // PR 을 여는 작업인지. 열린 PR 상한이 시작한 작업을 셀 때 쓴다(lib/launch/launch-queue.ts 의 opensPr). 옛 기록과 후속 지시의 기록에는 없다
  opens_pr?: boolean
  // 열린 PR 상한을 --open-pr-ack 으로 넘긴 이유
  open_pr_ack?: string
  // 워크트리와 지시서가 정리된 뒤에도 질문의 PR 종료를 확인할 때 쓴다. 옛 기록에는 없을 수 있다
  branch?: string | null
  // 띄울 때 준 --base. spec-lint 가 이 worker 가 고친 파일을 셀 때 쓴다. 주지 않았거나 옛 기록이면 없다
  base?: string
  // 기록할 때 base 와 갈라진 커밋. recordLaunch 가 채운다. base 가 squash 로 머지되고 지워진 뒤에도 worker 의 커밋만 가려낸다
  base_commit?: string
  // 파일 이름과 같아야 한다. 다시 띄우기(--retry-of), `--terminal` 이어 쓰기, 후속 지시는 새 dispatch 라 새 파일이 생긴다
  dispatch: string
  // 최초 배정의 열쇠(lib/launch/work-assignments.schema.ts)
  work_id?: string
  // Orca Task id
  task?: string | null
  // 코디네이터가 띄운 터미널. 정리가 사람이 넘겨받은 터미널과 구분하는 근거다
  terminal: string | null
  // 워크트리의 실경로
  worktree: string
  run: string | null
  // 그 dispatch 에 준 지시서의 절대경로. 한 워크트리에 쓴 지시서(첫 지시서, 이어받기, 충돌 해소, 후속)는 그 워크트리를 가리키는 기록들의 spec 이다
  spec?: string | null
  // spec-lint 가 막을 발견을 냈는데 --lint-ack 으로 넘기고 띄운 이유
  lint_ack?: string | null
  // agent, model, effort 는 launch-worker 와 worker resume 이 함께 적는다. Orca 가 그 dispatch 의 실행 설정을 모르므로 다음 resume 이 이 값으로 같은 에이전트를 다시 띄운다
  agent?: string | null
  model?: string | null
  effort?: string | null
  effective?: Effective | null
  // 지시서가 가리킨 실험 이름
  experiment?: string | null
  // 띄울 때 고른 계정 id(model-measurement 설계의 계정 기록 절). 시스템 기본은 system-default 다. 모르면 칸을 두지 않고, 옛 기록에도 없다.
  // 저장된 값이 null, 빈 글자, 글이 아닌 값이어도 모름이다. parseLaunch 는 모름을 null 로 채우지 않고 칸을 뺀다
  account?: string | null
  // 검증 지시서를 띄우며 검증을 등록한 번호. 이어하기와 메인 교체도 그대로 넘긴다. 번호 없이 띄운 옛 기록을 이어 띄우면 앞 dispatch 를 적는다
  verification?: string
  // `orch worker resume` 이 이어 띄운 dispatch. from 은 옛 dispatch, session 은 이어 연 세션, at 은 연결한 시각이다.
  // 상주 루프가 얼마 동안 같은 세션의 다른 터미널을 찾는 데 쓴다(loop/steps/resume-twins.ts). notified 는 이미 알린 문제의 이름들이다
  resumed?: { from: string; session: string; at: string; notified?: string[] }
  // 끝낸 후속 dispatch 가 받았지만 아직 전했다고 확인하지 못한 지시. 끝내기 전에 적고, 전했거나 알린 뒤 지운다. 보냈지만 갔는지 모르는 것도 알릴 때까지 남는다
  undelivered?: Undelivered[]
}

// 같은 세션을 돌아 끝낸 후속 dispatch 하나
export type Undelivered = {
  dispatch: string
  task: string | null
  terminal: string | null
  // 그 dispatch 가 받은 지시서의 경로
  spec: string | null
  // 끝내기와 뒤처리를 아직 확인하지 못했다는 표시. close 는 worker-stop 으로 터미널까지 닫는 것(상주 루프),
  // keep 은 worker-abandon 으로 dispatch 만 끝내고 터미널을 이어 쓰는 것(worker resume)이다
  ending?: "close" | "keep"
  // 끝났는지 모르는 상태를 처음 본 시각
  since?: string
  // since 와 함께 있으면 끝났는지 모르는 상태가 오래가 메인에 알렸다는 표시다.
  // since 없이 있으면 남은 worker 에게 보냈지만 갔는지 모른다는 표시다(lib/launch/session-twins.ts 의 forwardSpec). 다시 보내지 않고, 확인하라는 알림만 보낼 때까지 다시 한다
  notified?: true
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

// 파일 이름의 dispatch 와 다르거나 worktree 가 문자열이 아니면 null 이고, 읽는 쪽은 기록이 없는 것으로 본다. 그 밖의 칸은 형식이 다르면 null 이거나 빠진다
export function parseLaunch(value: unknown, dispatch: string): Launch | null {
  if (typeof value !== "object" || value === null) return null
  const v = value as Record<string, unknown>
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
    ...(typeof v.account === "string" && v.account ? { account: v.account } : {}),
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
}
