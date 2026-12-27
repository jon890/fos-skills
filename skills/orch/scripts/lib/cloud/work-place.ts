// 출근 모드가 켜져 있는 동안 지시서를 클라우드와 맥 가운데 어디서 먼저 시작할지 정한다. 띄우기(worker/launch-worker.ts), 대기 목록(syncWorkPlaces), 시작 직전 확인(dispatch.ts)이 함께 쓴다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「출근한 동안의 기본값」.
//
// `cloud` 칸이 없는 지시서를 `cloud: true` 처럼 다룬다. 맡길 수 없는 지시서를 막는 확인(cloudSpecProblems, cloudOrderNotices)을 그대로 거치고, 걸리면 막지 않고 맥으로 보낸다.
// 본문은 클라우드 세션에 없는 경로(spec-lint.ts 의 CLOUD_LOCAL)만 본다. `브라우저` 같은 낱말로 짐작하지 않는다. 맥에서만 되는 일은 지시서에 `cloud: false` 를 적는다.
import { readFileSync } from "node:fs"
import { CLOUD_LOCAL } from "../../spec/spec-lint.ts"
import { handlerFile } from "../coordinator/events.ts"
import { defaultBase } from "../git.ts"
import { clearCloud, editLaunchWaits, launchWaits, type LaunchWait } from "../launch/launch-queue.ts"
import { clockText, workSplit } from "../machine/work-mode.ts"
import { readSpecFrontmatter, type FrontmatterRead } from "../spec/spec-frontmatter.ts"
import { cloudOrderNotices, cloudSpecProblems, codexEnabled } from "./gate.ts"
import { cloudOff } from "./records.ts"

// at 은 켜진 구간이다. auto 면 지시서에 표시가 없어 출근 모드가 골랐다
export type WorkPlace = { cloud: true; at: number; auto: boolean; reason: string } | { cloud: false; reason: string }

// 출근 모드가 꺼져 있거나 회사 저장소를 알 수 없으면(목록이 비었거나 설정이 틀렸다) null 이다. 그때는 지금처럼 지시서의 표시만 본다
export function workPlace(repo: string, spec: FrontmatterRead, now = Date.now()): WorkPlace | null {
  const split = workSplit(now)
  if (!split) return null
  const mac = (reason: string): WorkPlace => ({ cloud: false, reason })
  const off = cloudOff(repo)
  if (off) return mac(off.reason)
  if (spec.format !== "frontmatter") return mac("프론트매터가 없거나 형식이 틀린 지시서다")
  const { meta } = spec
  const { at, until } = split.mode
  if (meta.cloud) return { cloud: true, at, auto: false, reason: `지시서에 cloud: ${meta.cloud} 가 있다` }
  if (meta.cloud === false) return mac("지시서에 cloud: false 가 있다")
  if (handlerFile("before-launch", repo)) return mac("before-launch 핸들러가 있는 저장소는 맥에서만 띄운다")
  if (meta.worker.agent === "codex" && !codexEnabled(repo)) return mac("이 저장소의 cloud.codex.enabled 가 꺼져 있다")
  const lines = spec.body.split("\n")
  const [problem] = [...cloudSpecProblems(meta), ...cloudOrderNotices({ ...meta, cloud: true }, lines, defaultBase(repo) ?? "main")]
  if (problem) return mac(problem.text)
  const local = lines.map((line) => CLOUD_LOCAL.exec(line)?.[1]).find((path) => path !== undefined)
  if (local) return mac(`본문의 ${local} 는 클라우드 세션에 없는 경로다`)
  return { cloud: true, at, auto: true, reason: `출근 모드(${clockText(until)} 까지)라 cloud 칸이 없는 지시서를 클라우드에서 먼저 시작한다` }
}

function specOf(file: string): FrontmatterRead | null {
  try {
    return readSpecFrontmatter(readFileSync(file, "utf8"))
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
  const change = (row: LaunchWait): { place: "맥" | "클라우드"; reason: string } | null => {
    if (!open(row)) return null
    const spec = specOf(row.spec!)
    const auto = row.workAt !== undefined && Boolean(row.cloud || row.cloudPending) && !(spec?.format === "frontmatter" && spec.meta.cloud)
    if (at === undefined) return auto ? { place: "맥", reason: "출근 모드가 꺼져 맥의 차례를 기다린다" } : null
    // 앞 구간에서 적은 표시는 띄우기를 다시 거치지 않고 이어 쓴다. 되돌아온 항목과 만들어 둔 워크트리를 쓰는 항목은 맥에 둔다
    if (!mark || !spec || row.cloudReturned !== undefined || row.worktree !== undefined || (!auto && (row.cloud || row.cloudPending))) return null
    const place = workPlace(repo, spec, now)
    return place?.cloud && place.auto ? { place: "클라우드", reason: place.reason } : null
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
        if (!row.cloud) row.cloudPending = true
      }
      log(`WORK-PLACE ${row.id} ${to.place} ${to.reason}`)
    }
  })
}
