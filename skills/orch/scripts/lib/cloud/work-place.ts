// 출근 모드가 켜져 있는 동안 지시서를 클라우드와 맥 가운데 어디서 먼저 시작할지 정한다. 띄우기(worker/launch-worker.ts), 대기 목록(syncWorkPlaces), 시작 직전 확인(dispatch.ts)이 함께 쓴다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「출근한 동안의 기본값」.
//
// `cloud` 칸이 없는 지시서를 `cloud: true` 처럼 다룬다. 맡길 수 없는 지시서를 막는 확인(cloudSpecProblems, cloudOrderNotices)을 그대로 거치고, 걸리면 막지 않고 맥으로 보낸다.
// 경로는 실제로 보낼 완성된 글(outgoing.ts)에서 본다. `브라우저` 같은 낱말로 짐작하지 않는다. 맥에서만 되는 일은 지시서에 `cloud: false` 를 적는다.
import { sameWorker } from "../../core/model-names.ts"
import { handlerFile } from "../coordinator/events.ts"
import { readLive } from "../folder-paths.ts"
import { defaultBase } from "../git.ts"
import { clearCloud, editLaunchWaits, fitCloud, launchWaits, type LaunchWait } from "../launch/launch-queue.ts"
import type { ModelSwap } from "../launch/launch-wait-row.ts"
import { clockText, workSplit } from "../machine/work-mode.ts"
import { withDirectReads } from "../machine/work-repo.ts"
import { readSpecFrontmatter, type FrontmatterRead, type SpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { commonRefOf, readCommonDocument } from "../spec/common-document.ts"
import { cloudOrderNotices, cloudSpecProblems, cloudStage, codexOff, prBaseOf } from "./gate.ts"
import { claudeAdvice, swapCodex } from "./model-pick.ts"
import { localPath, localReason, outgoingText } from "./outgoing.ts"
import { cloudOff, swapText } from "./records.ts"

// at 은 켜진 구간이다. auto 면 지시서에 표시가 없어 출근 모드가 골랐다.
// swap 은 Codex 클라우드를 쓸 수 없는 저장소의 Codex 지시서를 대신 맡을 Claude 이고, advice 는 Claude 지시서에 권할 다른 모델이다
export type WorkPlace = { cloud: true; at: number; auto: boolean; reason: string; swap?: ModelSwap; advice?: string } | { cloud: false; reason: string }

const withSwap = (meta: SpecFrontmatter, swap: ModelSwap | undefined): SpecFrontmatter => (swap ? { ...meta, worker: { ...meta.worker, ...swap.to } } : meta)

// 이 자리에서 시작할 때의 지시서 값. 모델을 바꿔 시작하면 worker 가 바뀐 값이다. 파일에서 읽은 값을 그대로 쓰면 띄운 모델과 기록이 어긋난다
export const placedMeta = (meta: SpecFrontmatter, place: WorkPlace | null): SpecFrontmatter => withSwap(meta, place?.cloud ? place.swap : undefined)

// 클라우드에서 먼저 시작한다고 알리는 글
export const cloudText = ({ reason, swap, advice }: Extract<WorkPlace, { cloud: true }>): string =>
  [reason, ...(swap ? [`모델을 바꾼다: ${swapText(swap)}`] : []), ...(advice ? [advice] : [])].join(". ")

// 출근 모드가 꺼져 있거나 회사 저장소를 알 수 없으면(목록이 비었거나 설정이 틀렸다) null 이다. 그때는 지금처럼 지시서의 표시만 본다
// file 은 spec 을 읽은 지시서다. 공통 지시서를 찾는 데 쓴다
export function workPlace(repo: string, file: string, spec: FrontmatterRead, now = Date.now()): WorkPlace | null {
  const split = workSplit(now)
  if (!split) return null
  const mac = (reason: string): WorkPlace => ({ cloud: false, reason })
  const off = cloudOff(repo)
  if (off) return mac(off.reason)
  if (spec.format !== "frontmatter") return mac("프론트매터가 없거나 형식이 틀린 지시서다")
  const { at, until } = split.mode
  const advised = () => {
    const advice = claudeAdvice(repo, spec)
    return advice ? { advice } : {}
  }
  if (spec.meta.cloud) return { cloud: true, at, auto: false, reason: `지시서에 cloud: ${spec.meta.cloud} 가 있다`, ...advised() }
  if (spec.meta.cloud === false) return mac("지시서에 cloud: false 가 있다")
  if (handlerFile("before-launch", repo)) return mac("before-launch 핸들러가 있는 저장소는 맥에서만 띄운다")
  const closed = spec.meta.worker.agent === "codex" ? codexOff(repo) : null
  const swapped = closed === null ? null : swapCodex(repo, spec)
  if (swapped && "kept" in swapped) return mac(`${closed}. ${swapped.kept}`)
  const swap = swapped ? { ...swapped.swap, reason: `${closed}. ${swapped.swap.reason}` } : undefined
  // 맡길 수 있는지와 보낼 글은 실제로 띄울 에이전트로 본다
  const meta = withSwap(spec.meta, swap)
  const lines = spec.body.split("\n")
  const main = defaultBase(repo) ?? "main"
  const [problem] = [...cloudSpecProblems(meta), ...cloudOrderNotices({ ...meta, cloud: true }, lines, main)]
  if (problem) return mac(problem.text)
  const common = readCommonDocument(repo, { file: commonRefOf(file, repo) })
  if (common.errors.length > 0) return mac(`공통 지시서: ${common.errors[0]}`)
  const base = prBaseOf(meta) ?? main
  const text = outgoingText(repo, {
    auto: true,
    id: "",
    meta,
    // 문서가 기준 브랜치에 있는지는 시작 직전에 본다. 여기서 원격을 읽으면 기다리는 항목마다 틱을 늦춘다
    docs: cloudStage(meta) ? { spec: meta.loop.spec!, design: meta.loop.spec! } : null,
    title: spec.title ?? meta.branch ?? "",
    body: spec.body,
    common: common.text,
    base,
    defaultBranch: main,
    issue: null,
    ...(meta.worker.agent === "codex" ? { codex: { slug: "", start: "" } } : {}),
  })
  const local = localPath(text, repo)
  if (local) return mac(localReason(local))
  const reason = `출근 모드(${clockText(until)} 까지)라 cloud 칸이 없는 지시서를 클라우드에서 먼저 시작한다`
  return { cloud: true, at, auto: true, reason, ...(swap ? { swap } : advised()) }
}

export const NO_CLOUD = "지시서에 cloud 표시가 없거나 형식이 틀렸다"
export const MODEL_MOVED = "준비하는 사이 띄울 모델이 바뀌었다. 새 모델로 다시 준비한다"

// 시작 직전의 판정 하나. 지금 지시서와 설정으로 클라우드에서 시작할지와 띄울 모델을 정한다. 고를 때(dispatch.ts 의 ready)와 자리를 잡을 때, 보내기 직전(sendRefusal)이 함께 쓴다.
// auto 면 지시서에 표시가 없어 출근 모드가 골랐고, meta 의 worker 는 실제로 띄울 값이다
export type StartChoice = { ok: true; auto: boolean; meta: SpecFrontmatter; swap?: ModelSwap } | { ok: false; reason: string }

export function startChoice(repo: string, file: string, spec: FrontmatterRead, now: number): StartChoice {
  if (spec.format !== "frontmatter") return { ok: false, reason: NO_CLOUD }
  if (spec.meta.cloud) return { ok: true, auto: false, meta: spec.meta }
  const place = workPlace(repo, file, spec, now)
  if (!place?.cloud) return { ok: false, reason: place?.reason ?? NO_CLOUD }
  return { ok: true, auto: true, meta: placedMeta(spec.meta, place), swap: place.swap }
}

// 준비해 둔 글을 이제 클라우드로 보내지 않을 이유. 준비하는 사이 지시서나 모드가 바뀌었을 수 있어 자리를 잡기 직전과 보내기 직전에 본다. 지시서에 cloud 를 직접 적은 작업도 같다.
// 출근 모드가 고른 작업은 시작할 곳과 모델을 다시 정한다. 그 사이 Codex 클라우드나 routing.pins 를 고쳐 모델이 달라졌으면 MODEL_MOVED 이고, 부른 쪽이 항목을 남겨 다음 틱에 새로 준비한다.
// text 는 준비할 때 읽은 지시서이고 meta 의 worker 는 그때 정한 모델이다. 한 글자라도 바뀌었으면 옛 본문을 보내지 않는다. 머신 공용 잠금 안에서도 부르므로 원격을 읽지 않는다
export function sendRefusal(repo: string, file: string, { text, auto, meta }: { text: string; auto: boolean; meta: Pick<SpecFrontmatter, "worker"> }, now: number): string | null {
  let current: string
  try {
    current = readLive(file)
  } catch {
    return "지시서를 읽지 못했다"
  }
  if (macOnly(file)) return "지시서에 cloud: false 가 있다"
  if (current !== text) return "준비하는 사이 지시서가 바뀌었다"
  if (auto && !workSplit(now)) return "시작하기 전에 출근 모드가 꺼졌다"
  if (auto) {
    const choice = startChoice(repo, file, readSpecFrontmatter(text), now)
    if (!choice.ok) return choice.reason
    if (!sameWorker(choice.meta.worker, meta.worker)) return MODEL_MOVED
  }
  // 보내면 되돌릴 수 없어 이 틱이 앞서 읽은 원격도, 설정이 같은 다른 워크트리의 답도 쓰지 않는다
  return withDirectReads(() => cloudOff(repo))?.reason ?? null
}

// 지금 지시서가 맥에서만 하는 일이라고 적었는지
export function macOnly(file: string | null): boolean {
  const spec = file === null ? null : specOf(file)
  return spec?.format === "frontmatter" && spec.meta.cloud === false
}

function specOf(file: string): FrontmatterRead | null {
  try {
    return readSpecFrontmatter(readLive(file))
  } catch {
    return null
  }
}

// 이미 기다리던 항목을 지금의 출근 모드에 맞춘다. 상주 루프가 클라우드 시작과 맥 재시도 앞에서 부른다.
//   켜졌다  맡길 수 있는 항목에 cloudPending 을 적는다. 띄우기를 다시 거쳐 이슈와 맡음을 확인한 뒤 클라우드의 차례에 든다. 켜진 구간마다 한 번만 적는다
//   꺼졌다  출근 모드가 적은 표시를 지워 맥의 차례로 돌린다
// mark 가 false 면 새로 적지 않는다. 클라우드에서 시작할 루프가 없는 저장소다
export async function syncWorkPlaces(repo: string, log: (line: string) => void, { now = Date.now(), mark = true }: { now?: number; mark?: boolean } = {}): Promise<void> {
  const at = workSplit(now)?.mode.at
  const open = (row: LaunchWait) => row.command === "launch" && row.spec !== null && !row.outcome && !row.held && !row.cloudOnly && row.claimedAt === undefined && row.workAt !== at
  const change = (row: LaunchWait): { place: "맥"; reason: string } | { place: "클라우드"; reason: string; agent: string; swap?: ModelSwap } | null => {
    if (!open(row)) return null
    const spec = specOf(row.spec!)
    const auto = row.workAt !== undefined && Boolean(row.cloud || row.cloudPending) && !(spec?.format === "frontmatter" && spec.meta.cloud)
    if (at === undefined) return auto ? { place: "맥", reason: "출근 모드가 꺼져 맥의 차례를 기다린다" } : null
    // 앞 구간에서 적은 표시는 띄우기를 다시 거치지 않고 이어 쓴다. 되돌아온 항목과 만들어 둔 워크트리를 쓰는 항목은 맥에 둔다
    if (!mark || spec?.format !== "frontmatter" || row.cloudReturned !== undefined || row.worktree !== undefined || (!auto && (row.cloud || row.cloudPending))) return null
    const place = workPlace(repo, row.spec!, spec, now)
    return place?.cloud && place.auto ? { place: "클라우드", reason: cloudText(place), agent: placedMeta(spec.meta, place).worker.agent, swap: place.swap } : null
  }
  if (!launchWaits(repo).some(change)) return
  await editLaunchWaits(repo, (rows) => {
    for (const row of rows) {
      const to = change(row)
      if (!to) continue
      if (to.place === "맥") {
        clearCloud(row)
        delete row.workAt
      } else {
        row.workAt = at
        fitCloud(row, to.agent, to.swap)
        if (!row.cloud) row.cloudPending = true
      }
      log(`WORK-PLACE ${row.id} ${to.place} ${to.reason}`)
    }
  })
}
