// 워크트리 없는 지시서 (저장소마다 리뷰 흔적 뒤에 한 번. --specs-dir 를 줬을 때):
//     워크트리가 먼저 지워지면 worktrees.ts 의 워크트리 순회가 그 지시서를 만나지 못해 쌓인다. --specs-dir 바로 아래 .md 가운데
//     spec-common.md 를 뺀 지시서마다 아래로 정한다.
//       - 지시서의 브랜치를 읽지 못하면(파일 읽기 실패, 틀린 프론트매터, 백틱 없는 `브랜치:` 줄) 기한과 상관없이 남긴다.
//         브랜치가 없는 것과 다르다. 살아 있는 브랜치의 지시서일 수 있다
//       - 그 브랜치를 쓰는 워크트리가 있거나, 열린 PR 이 있거나, PR 조회가 실패하면 남긴다
//       - 줄의 브랜치마다 PR 이 있고 모두 MERGED 면 바로 옮긴다. 같은 이름의 로컬 브랜치가 있으면 끝점이 머지된 PR 의 headRefOid 와 같아야 하고,
//         배포 뒤 할 일(followups.json)에 그 PR 의 끝나지 않은 항목이 없어야 한다. 그 파일을 읽지 못하면 남긴다. PR 본문의 기능 완료 근거 글은 보지 않는다
//       - 그 밖(`브랜치:` 줄이 없거나, PR 이 없거나, 닫힌 PR 뿐이거나 섞였다)은 마지막 수정 뒤 cleanup.specs_days(기본 3)일이 지나면 옮긴다.
//         머지된 PR 이 하나라도 있으면 그 PR 의 배포 뒤 할 일을 먼저 보고, 남았으면 남긴다
//       - 옮길 후보가 생기면 그때 한 번 모든 Run 의 살아 있는 dispatch 지시서(args.allLiveSpecs)를 읽는다. 이 Run 의 것(args.liveSpecs)과 합쳐
//         어느 Run 이든 살아 있는 dispatch 가 가리키는 지시서는 남긴다. 둘 중 하나라도 읽지 못하면 옮기지 않는다.
//         다른 Run 의 worker 가 같은 워크트리에서 브랜치를 바꿔 다음 PR 을 하는 동안 옛 브랜치는 머지되고 워크트리가 없어 보인다
//       - orch 루트 안이다(deleteSpecs)
//     물을 브랜치의 PR 은 판정하기 전에 한 번에 묶어 읽는다(askedBranches). 묶음으로 읽지 못한 이름만 하나씩 읽는다.
//     옮기기 전 `워크트리 없는 지시서 판정 <경로>: <근거>` 한 줄을 낸다.
//     남기는 이유는 `워크트리 없는 지시서 남김 <경로>: <이유>` 로 낸다(기한 안이라 남기는 지시서는 줄 없이 남긴다)
//
import type { Args, Log, Pr, Sweep } from "./shared.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { branchTip, prefetchHeads, prList } from "./prs.ts"
import { allLiveSpecPaths, branchesOf, branchUnreadable, deleteSpecs, specCandidates, specsOnBranch } from "../../lib/spec/spec.ts"
import { basename, dirname, join, resolve } from "node:path"
import { launchesAt, allLaunches } from "../../lib/launch/launched.ts"
import { launchWaits } from "../../lib/launch/launch-queue.ts"
import { readText, truthy } from "./shared.ts"
import { readdirSync, statSync } from "node:fs"
import { unfinishedClouds } from "../../lib/cloud/records.ts"
import { loadConfig } from "../../lib/config.ts"
import { readKeys } from "../../core/config-zone.ts"
import { peekFollowups } from "../../lib/advance/followups.ts"
import { inside, realPath } from "../../lib/fs.ts"
import { mainCheckout } from "../../lib/git.ts"
import { unsuccessfulEnd } from "../../lib/worker/worker-state.ts"
import { allWorkers, runWorkers, workerWorktree, type WorkerRow } from "../../lib/cleanup/ownership.ts"

// 띄우기를 기다리거나 클라우드에서 끝나지 않은 작업의 지시서. 클라우드 작업에는 dispatch 가 없어 살아 있는 지시서 목록에 나오지 않는다
export function queuedSpecPaths(repo: string): string[] {
  const waiting = launchWaits(repo).flatMap((row) => (row.spec && !row.outcome ? [realPath(resolve(row.cwd, row.spec))] : []))
  return [...waiting, ...unfinishedClouds(repo).map((row) => realPath(row.spec))]
}

// 진행 중이거나 띄우기를 기다리는 모든 Run 의 지시서. 하나라도 읽지 못하면 null 이다
export function liveOrQueuedSpecs(repo: string): Set<string> | null {
  try {
    const live = allLiveSpecPaths()
    return live === null ? null : new Set([...live, ...queuedSpecPaths(repo)])
  } catch {
    return null
  }
}

// 워크트리가 사라진 뒤에도 dispatch 와 띄우기 기록으로 다시 쓸 지시서를 찾는다.
export async function unsuccessfulSpecPaths(repo: string, specsDir: string, run: string | null): Promise<Set<string>> {
  const rows = run === null ? await allWorkers() : await runWorkers(run)
  const root = realPath(mainCheckout(repo))
  const launches = allLaunches(repo).filter((launch) => run === null || launch.run === run || launch.run === null)
  const worktreeByDispatch = new Map<string, string>()
  const recorded = new Set<string>()
  for (const launch of launches) {
    const worktree = realPath(launch.worktree)
    worktreeByDispatch.set(launch.dispatch, worktree)
    recorded.add(worktree)
  }
  const groups = new Map<string, WorkerRow[]>()
  for (const row of rows) {
    const worktree = workerWorktree(row) ?? worktreeByDispatch.get(String(row.dispatchId))
    if (!worktree || (!recorded.has(worktree) && !inside(worktree, root))) continue
    const group = groups.get(worktree) ?? []
    group.push(row)
    groups.set(worktree, group)
  }
  const kept = new Set<string>()
  const unsuccessful = new Set([...groups].filter(([, group]) => unsuccessfulEnd(group)).map(([worktree]) => worktree))
  for (const worktree of unsuccessful) {
    for (const spec of specCandidates({ specsDir, name: basename(worktree) }).specs) kept.add(realPath(spec))
  }
  const branches = new Set<string>()
  for (const launch of launches) {
    if (!unsuccessful.has(worktreeByDispatch.get(launch.dispatch) ?? "")) continue
    if (launch.spec) kept.add(realPath(launch.spec))
    if (launch.branch) branches.add(launch.branch)
  }
  for (const branch of branches) for (const spec of specsOnBranch(specsDir, branch)) kept.add(realPath(spec))
  return kept
}

// 지시서가 다른 브랜치를 적지 않았는지. 적은 지시서는 그 브랜치의 PR 이 남았을 수 있어 뒤의 「워크트리 없는 지시서」 가 브랜치를 모두 보고 정한다
function onlyBranch(spec: string, branch: string): boolean {
  return branchesOf(readText(spec) ?? "").every((other) => other === branch)
}

// 지시서와 PR 본문 파일을 휴지통(trash)으로 옮긴다. 잘못 옮겨도 되살릴 수 있게 바로 지우지 않는다. live 는 살아 있는 dispatch 의 지시서 실경로 집합이고 null 이면 둘 다 남긴다.
// root 는 지시서 폴더 실경로의 부모다. 지시서와 PR 본문은 그 아래에 있어 lib/spec/spec.ts 의 「orch 루트 밖」 에 걸리지 않는다.
export function deleteSpecFiles(specsDir: string | null, name: string, apply: boolean, log: Log, live: Set<string> | null, branch: string, pr: Pr | null, trash: string): void {
  if (!specsDir) return
  const prNumber = pr && truthy(pr.number) ? pr.number : undefined
  const { specs: named, prBodies } = specCandidates({ specsDir, name, branch, prNumber })
  const specs = [...new Set([...named, ...specsOnBranch(specsDir, branch)])].filter((spec) => onlyBranch(spec, branch))
  deleteSpecs({ root: dirname(realPath(specsDir)), specs, prBodies, live, mode: { trash }, apply, log: (line) => log(`  ${line}`) })
}

// 이 Run 과 모든 Run 의 살아 있는 dispatch 지시서를 합친다. 어느 쪽이든 읽지 못하면 null 이라 지시서를 옮기지 않는다.
// 모든 Run 조회는 cli.ts 가 한 번만 하고 결과를 함께 쓴다. 옮길 후보가 있을 때만 부른다
export async function liveSpecsAllRuns(args: Args): Promise<Set<string> | null> {
  if (args.liveSpecs === null) return null
  const all = await (args.allLiveSpecs ?? allLiveSpecPaths)()
  return all === null ? null : new Set([...args.liveSpecs, ...all])
}

// 그 워크트리에 launch-worker 가 준 지시서(lib/launch/launched.ts 의 기록)를 휴지통으로 옮긴다. 이름 규칙에 기대지 않는다.
// live 에 든 지시서(살아 있는 dispatch 가 쓴다)와 orch 루트 밖의 지시서는 남긴다. 지시서 폴더를 받지 않았으면 하지 않는다
export function trashLaunchedSpecs(repo: string, specsDir: string | null, path: string, branch: string, apply: boolean, log: Log, live: Set<string> | null, trash: string): void {
  if (!specsDir) return
  const specs = [...new Set(launchesAt(repo, path).flatMap((launch) => (launch.spec ? [launch.spec] : [])))].filter((spec) => onlyBranch(spec, branch))
  if (specs.length === 0) return
  deleteSpecs({ root: dirname(realPath(specsDir)), specs, prBodies: [], live, mode: { trash }, apply, log: (line) => log(`  ${line}`) })
}

// 머지된 PR 의 배포 뒤 할 일(followups.json)이 끝나지 않았거나 그 파일을 읽지 못하면 지시서를 남긴다. 남기면 true 다.
// PR 본문의 기능 완료 근거 글은 보지 않는다(사용자 결정 2026-11-24)
export function specsKept(s: Sweep, pr: Pr | null): boolean {
  const { repo, specsDir, log } = s
  if (!specsDir || pr?.state !== "MERGED") return false
  const pending = followupPending(repo, pr)
  if (pending) log(`  지시서 남김: ${pending}`)
  return pending !== null
}

// PR 이 머지되지 않은 워크트리의 가장 최근 dispatch 가 성공으로 끝나지 않았으면(띄우기 실패, 멈춤, 실패 보고, 버림) 지시서를 남긴다. 남기면 true 다.
// 같은 지시서로 다시 띄우게 하려는 것이다. 워크트리가 없어진 뒤에는 「워크트리 없는 지시서」 의 기한(cleanup.specs_days)을 따른다
export function unsuccessfulKept(s: Sweep, rows: WorkerRow[]): boolean {
  if (!s.specsDir) return false
  const ended = unsuccessfulEnd(rows)
  if (ended) s.log(`  지시서 남김: dispatch ${ended.dispatch} 가 ${ended.why}(${ended.detail}). 워크트리는 치우고, 다시 띄울 때 같은 지시서를 쓴다`)
  return ended !== null
}

function followupPending(repo: string, pr: Pr): string | null {
  try {
    return peekFollowups(repo).some((f) => f.pr === Number(pr.number) && !f.done_at) ? `PR #${pr.number} 의 배포 뒤 할 일이 남았다` : null
  } catch (e) {
    return `PR #${pr.number} 의 배포 뒤 할 일을 읽지 못했다: ${(e as Error).message.replace(/\s+/g, " ")}`
  }
}

// 판정이 PR 을 물을 브랜치. 브랜치를 읽지 못한 지시서는 묻지 않고, 워크트리가 남은 브랜치를 만나면 그 지시서의 판정이 끝나므로 그 앞까지만 묻는다.
// 판정은 지시서를 다시 읽는다. 그사이 바뀐 지시서의 이름은 prList 가 하나씩 읽는다
function askedBranches(files: readonly string[], checkedOut: ReadonlySet<string>): string[] {
  return files.flatMap((file) => {
    const text = readText(file)
    if (text === null || branchUnreadable(text)) return []
    const branches = branchesOf(text)
    const end = branches.findIndex((branch) => checkedOut.has(branch))
    return end < 0 ? branches : branches.slice(0, end)
  })
}

// specs.ts 파일 맨 위 설명의 「워크트리 없는 지시서」. 판정 근거는 옮기기 전 한 줄로 낸다
async function sweepStaleSpecs(repo: string, args: Args, checkedOut: Set<string>, specsDir: string | null, log: Log, specsDays: number, now: number): Promise<void> {
  if (!specsDir) return
  const dir: string = specsDir
  let names: string[] = []
  try {
    names = readdirSync(dir)
      .filter((name) => name.endsWith(".md") && name !== "spec-common.md")
      .sort()
  } catch {
    return
  }
  let live: Set<string> | null | undefined
  const trash = async (file: string, proof: string) => {
    if (live === undefined) live = await liveSpecsAllRuns(args)
    if (live === null) {
      log(`워크트리 없는 지시서 남김 ${file}: 모든 Run 의 살아 있는 dispatch 지시서를 읽지 못했다`)
      return
    }
    if (live.has(realPath(file))) {
      log(`워크트리 없는 지시서 남김 ${file}: 살아 있는 dispatch 가 가리킨다`)
      return
    }
    log(`워크트리 없는 지시서 판정 ${file}: ${proof}`)
    deleteSpecs({ root: dirname(realPath(specsDir)), specs: [file], prBodies: [], live, mode: { trash: args.trash }, apply: args.apply, log: (line) => log(`  ${line}`) })
  }
  const old = (file: string) => {
    try {
      return statSync(file).mtimeMs < now - specsDays * 86_400_000
    } catch {
      return false
    }
  }
  const files = names.map((name) => join(dir, name))
  prefetchHeads(repo, askedBranches(files, checkedOut))
  for (const file of files) {
    const text = readText(file)
    const unreadable = text === null ? "파일을 읽지 못했다" : branchUnreadable(text)
    if (text === null || unreadable) {
      log(`워크트리 없는 지시서 남김 ${file}: 지시서의 브랜치를 읽지 못했다(${unreadable}). 고치거나, 쓰지 않으면 직접 지운다`)
      continue
    }
    const branches = [...new Set(branchesOf(text))]
    const proofs: string[] = []
    let keep = ""
    // 열린 PR 에도 머지에도 속하지 않는다(브랜치 줄 없음, PR 없음, 닫힌 PR 뿐). 기한이 지나야 옮긴다
    let orphan = branches.length === 0 ? "`브랜치:` 줄이 없다" : ""
    const mergedPrs: Pr[] = []
    for (const branch of branches) {
      if (checkedOut.has(branch)) {
        keep = `브랜치 ${branch} 의 워크트리가 남아 있다`
        break
      }
      const listed = prList(repo, branch)
      const prs = listed.prs.filter((p) => !truthy(p.isCrossRepository) && p.headRefName === branch)
      if (!listed.ok) keep = `브랜치 ${branch} 의 PR 조회 실패`
      else if (prs.some((p) => p.state === "OPEN")) keep = `브랜치 ${branch} 에 열린 PR 이 있다`
      if (keep) break
      // PR 목록은 만든 시각 역순이라 맨 앞이 최신이다. 배포 뒤 할 일은 가장 최근에 머지된 PR 기준으로 본다.
      // 옛 CLOSED PR 과 새 MERGED PR 이 섞여도 머지된 PR 의 배포 뒤 할 일을 먼저 본다(머지된 PR 이 없을 때만 기한 판정으로 간다)
      const merged = prs.filter((p) => p.state === "MERGED")
      if (merged.length === 0) {
        orphan ||= prs.length === 0 ? `브랜치 ${branch} 의 PR 이 없다` : `브랜치 ${branch} 의 PR 이 닫혔다`
        continue
      }
      if (merged.length < prs.length) orphan ||= `브랜치 ${branch} 에 닫힌 PR 이 섞였다`
      const pr = merged[0]
      // 같은 이름을 다시 쓴 로컬 브랜치가 머지된 끝점과 다르면 새 작업이다
      const tip = branchTip(repo, branch)
      if (tip && truthy(pr.headRefOid) && tip !== String(pr.headRefOid)) {
        keep = `로컬 브랜치 ${branch} 의 끝점이 머지된 PR 과 다르다`
        break
      }
      mergedPrs.push(pr)
      proofs.push(`브랜치 ${branch} PR #${pr.number} MERGED`)
    }
    if (keep) {
      log(`워크트리 없는 지시서 남김 ${file}: ${keep}`)
      continue
    }
    const pending = mergedPrs.map((pr) => followupPending(repo, pr)).find((why) => why !== null)
    if (pending) {
      log(`워크트리 없는 지시서 남김 ${file}: ${pending}`)
      continue
    }
    if (orphan) {
      if (old(file)) await trash(file, `${[...proofs, orphan].join(", ")}, ${specsDays}일 넘게 바뀌지 않았다`)
      continue
    }
    await trash(file, `${proofs.join(", ")}, 그 브랜치의 워크트리 없음`)
  }
}

export async function cleanupSpecs(ctx: StepContext, state: StepState): Promise<StepResult> {
  // 값 꼴(Number() 로 0 이상)과 기본값은 키 정의 표(core/config-keys.ts 의 CLEANUP)가 정한다
  const days = readKeys(loadConfig(ctx.repo), "cleanup", ["specs_days"]).specs_days
  await sweepStaleSpecs(ctx.repo, ctx.args, state.remaining, state.specsDir, ctx.log, days, Date.now())
  return {}
}
