// 코디네이터의 큐도 자동 머지와 같은 번호 순서를 쓴다. base 의 번호 검사는 머지 전 조건 표(core/merge-readiness.ts)가 한다.
// migrations.out_of_order 가 true 면 번호로 순서를 바꾸거나 묶지 않는다. 입력 순서와 --chain 만 지킨다.
// files 가 100개면 lib/pr/pr-files.ts 가 나머지를 다시 읽는다. 3000개에서 잘리면 같은 함수가 git diff 로 전체를 읽는다.
// 다시 읽지 못하면 그 PR 을 머지하지 않는다.
import { autoMergeConfig, migrationOf, queueOrder, watchedDirs } from "../../lib/pr/auto-merge.ts"
import type { Migration, QueueItem } from "../../lib/pr/auto-merge.ts"
import { loadConfig } from "../../lib/config.ts"
import { github } from "../../lib/github/port.ts"
import { completePullFiles } from "../../lib/pr/pr-files.ts"
import { addedPaths, pullRequestFiles } from "../../lib/pr/reservations.ts"
import type { HeadRead } from "../../lib/queue/head-facts.ts"
import { fetchFacts } from "./head-facts.ts"
import { restFiles, restPr, restRepo } from "./rest.ts"
import { Usage } from "./model.ts"
import type { StepState } from "./model.ts"
import { out } from "./runtime.ts"

function migrationDirs(repo: string): Record<string, string[]> {
  const config = loadConfig(repo)
  if (!config.migrations) return {}
  const { dirs, watch } = autoMergeConfig(config)
  return watchedDirs(dirs, watch)
}

function migrations(files: unknown, dirs: Record<string, string[]>): Migration[] {
  return addedPaths(files).flatMap((path) => {
    const found = migrationOf(path, dirs)
    return found ? [found] : []
  })
}

// 순서 제약을 합쳐 위상 정렬한다. 수동 묶음은 유지하고, 자동 묶음과 모순되면 시작 전에 거절한다.
export function orderedMigrations(items: QueueItem[], manual: number[][]): { order: number[]; chains: number[][] } {
  const automatic = queueOrder(items)
  if (automatic.order.length !== items.length) throw new Usage("마이그레이션 모듈 사이의 번호 순서가 모순된다. PR 을 나누거나 번호를 다시 받는다")
  const chains = [...manual, ...automatic.chains]
  const edges = new Map(automatic.order.map((pr) => [pr, new Set<number>()]))
  for (const chain of chains) for (let i = 1; i < chain.length; i++) edges.get(chain[i - 1])!.add(chain[i])
  const order: number[] = []
  const remaining = new Set(automatic.order)
  while (remaining.size) {
    const next = automatic.order.find((pr) => remaining.has(pr) && ![...remaining].some((before) => edges.get(before)!.has(pr)))
    if (next === undefined) throw new Usage("--chain 과 마이그레이션 번호 순서가 모순된다. 낮은 번호 PR 이 먼저 오도록 묶음을 고친다")
    order.push(next)
    remaining.delete(next)
  }
  // select.ts 는 PR 하나를 묶음 하나에만 둔다. 겹치는 자동·수동 묶음을 합친다.
  const groups: Set<number>[] = []
  for (const chain of chains) {
    const merged = new Set(chain)
    for (let i = groups.length - 1; i >= 0; i--) {
      if (![...groups[i]].some((pr) => merged.has(pr))) continue
      for (const pr of groups.splice(i, 1)[0]) merged.add(pr)
    }
    groups.push(merged)
  }
  return { order, chains: groups.map((group) => order.filter((pr) => group.has(pr))) }
}

type Slug = { current: { slug: string; host: string } | null }

// 큐 인자 하나의 PR 이 더한 마이그레이션. 읽지 못하면 Usage 다. seen 은 큐의 PR 을 한 번에 읽은 값이고, 파일을 다 읽지 못한 PR 만 따로 읽는다
function readItem(state: StepState, item: string, i: number, dirs: Record<string, string[]>, slug: Slug, seen?: HeadRead): QueueItem {
  const pr = Number(item.split(":")[0])
  const files = seen?.facts?.files
  if (seen?.state === "MERGED") return { pr, readyAt: new Date(i).toISOString(), migrations: [] }
  if (files) return { pr, readyAt: new Date(i).toISOString(), migrations: migrations(pullRequestFiles(files), dirs) }
  const now = restPr(state, String(pr))
  const listed = now && now.state !== "MERGED" ? restFiles(state, String(pr)) : []
  const read = now && listed ? { ok: true as const, value: { state: now.state, files: listed } } : github().pulls.view(pr, "files,state", { cwd: state.repoDir })
  if (!read.ok) throw new Usage(`#${pr} 마이그레이션 파일을 읽지 못했다`)
  const data = read.value as { files: unknown; state: string }
  if (data.state === "MERGED") return { pr, readyAt: new Date(i).toISOString(), migrations: [] }
  // REST 목록은 이미 전체다. gh pr view 의 목록만 잘렸는지 본다
  const completed = listed && now ? { ok: true as const, files: data.files } : completePullFiles(state.repoDir, { number: pr, files: data.files }, slug)
  if (!completed.ok) throw new Usage(`#${pr} 마이그레이션 파일을 읽지 못했다: ${completed.error}`)
  return { pr, readyAt: new Date(i).toISOString(), migrations: migrations(completed.files, dirs) }
}

function readItems(state: StepState, dirs: Record<string, string[]>): QueueItem[] {
  const slug: Slug = { current: null }
  const numbers = [...new Set(state.o.items.map((item) => Number(item.split(":")[0])))]
  const seen = fetchFacts(state, restRepo(state), numbers)
  return state.o.items.map((item, i) => readItem(state, item, i, dirs, slug, seen?.get(Number(item.split(":")[0]))))
}

// 이 큐의 PR 가운데 마이그레이션을 더하는 것이 있는가. 읽지 못하면 Usage 다
export function addsMigration(state: StepState): boolean {
  const dirs = migrationDirs(state.repoDir)
  return Object.keys(dirs).length > 0 && readItems(state, dirs).some((item) => item.migrations.length > 0)
}

export function orderQueueMigrations(state: StepState): void {
  const dirs = migrationDirs(state.repoDir)
  if (!Object.keys(dirs).length || autoMergeConfig(loadConfig(state.repoDir)).outOfOrder) return
  const items = readItems(state, dirs)
  const result = orderedMigrations(
    items,
    state.o.chains.map((chain) => chain.map(Number)),
  )
  const byPr = new Map(state.o.items.map((item) => [Number(item.split(":")[0]), item]))
  const ordered = result.order.map((pr) => byPr.get(pr)!)
  if (ordered.some((item, i) => item !== state.o.items[i])) out(`QUEUE-ORDER ${result.order.join(" ")}: 마이그레이션 번호가 낮은 PR 부터, --chain 순서를 지켜 머지한다`)
  state.o.items = ordered
  state.o.chains = result.chains.map((chain) => chain.map(String))
}
