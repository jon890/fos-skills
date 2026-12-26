// orch 작업 폴더(from-workers/, data/, previews/)에서 휴지통으로 옮길 항목을 고른다. 이름 꼴과 지우는 때의 자세한 기준은 이 주석이,
// 폴더마다의 요약은 `orch paths --help`(lib/help/setup.ts)가 갖는다. 아래의 handoff/ 는 from-workers/ 의 옛 이름이다.
// 정기 정리(cleanup/steps/state.ts)와 `orch cleanup handoff`(handoff 와 previews)가 쓴다. specs 줄은 cleanup/steps/specs.ts 가 본다.
//
// handoff/ 의 이름 꼴은 `pr-<번호>/` 와 `pending/<워크트리 이름>/` 두 가지다. 바로 아래 항목과 pending 바로 아래 항목만 본다.
//     - `pr-<번호>/`: 그 PR 이 MERGED·CLOSED 면 `pr-closed`. OPEN 이나 상태를 모르면 남긴다
//     - `pending/<워크트리 이름>/`: 그 이름의 워크트리가 있으면 남긴다. 없고 days 일 넘게 바뀌지 않았으면 `stale`.
//       워크트리 목록을 읽지 못하면(null) 남긴다
//     - 두 꼴 밖의 이름: 이름에 `pr-<번호>` 가 있고 그 PR 이 MERGED·CLOSED 면 기한 없이 `pr-closed`. 번호가 여럿이면 모두 그래야 한다.
//       그 밖에는 days 일 넘게 바뀌지 않았으면 `nonconforming`. 옛 정리가 `pr-<번호>` 만 봐서 `pr-565-review-…`,
//       `plan-…-preview.html` 같은 이름이 쌓였다(2026-11-24)
//     - host.keep 의 이름은 어떤 이유로도 옮기지 않는다. 부르는 쪽이 옮기지 않은 지식 파일이 있으면 `knowledge` 를 넘긴다
//       (lib/records/knowledge-harvest.ts 의 harvestKeep). 이 파일은 지식 모듈을 import 하지 않는다(docs/features/knowledge/knowledge-harvest/design.md 결정 DECISION10)
//     - liveSpecHold 가 이유를 내면 부르는 쪽이 남긴다. worker 지시서의 다른 첨부는 worker 폴더로 복사하지만 from-workers 의 파일은
//       worker 가 고쳐 돌려줄 수 있어 원본을 가리킨 채 둔다(lib/launch/worker-spec-copy.ts). 그래서 읽는 중인 원본을 옮기지 않는다
// data/ 의 이름 꼴은 `data/<보드 항목 id>/` 다.
//     - 진행·대기·결정 필요 항목과 이름이 같거나 사용 중인 승인 미리보기가 들어 있는 폴더는 남긴다.
//       나머지 폴더는 days 일 넘게 바뀌지 않았으면 `data-stale`. 보호 이름을 읽지 못하면(null) 폴더를 남긴다
//       공개 지식의 처리 기록(`knowledge-public-repo/`)은 부르는 쪽이 보호 이름에 늘 넣는다
//     - 폴더가 아닌 항목은 days 일 넘게 바뀌지 않았으면 `nonconforming`
// previews/ 는 previewCandidates 한 판정을 두 정리(정기 정리, orch cleanup handoff)가 함께 쓴다. Run 과 상관없이 본다.
//     1. 카드마다 지키는지 정한다. 열린 카드, 닫힌 지 graceMs 가 안 된 카드, 누른 지 folderDays 가 안 된 approved·revise 카드가 지킨다.
//        누른 지 folderDays 가 지난 approved·revise 카드는 닫힌 카드이고 대기 시간이 없다(expired). 확인 단계를 거치지 않은 카드가
//        미리보기를 기한 없이 붙잡았다(2026-12-11 카드 17장 가운데 7장)
//     2. 지키는 카드가 가리키는 이름, .keep 의 이름, 끝나지 않은 보드 항목이 주인인 이름(liveItemOf)은 남긴다.
//        보드 파일 본문 검색은 쓰지 않는다. 끝난 항목의 이름이 보드에 남아 그 폴더를 계속 지켰다(2026-12-11)
//     3. 남은 이름 가운데 닫힌 카드가 그 안을 가리키는 폴더는 기한 없이 `approval-closed`, 그 밖에 folderDays 넘게 바뀌지 않은
//        파일과 폴더는 `preview-stale` 이다. 보드를 읽지 못하면(statuses 가 null) 후보를 내지 않는다
//     4. 만료 카드는 미리보기가 어디 있든 모두 돌려준다. 같은 id 로 다시 올린 카드의 앞 기록은 이미 처리한 답이라 뺀다.
//        호출한 쪽이 폴더를 옮긴 뒤 옮기기에 실패한 폴더를 가리키지 않는 카드를 닫는다
//     확인을 통과한 직후에는 코디네이터가 그 폴더의 본문으로 등록하므로 닫힌 카드도 graceMs 동안 지킨다.
//     끝나지 않은 보드 항목이 주인인 폴더는 카드가 모두 닫혔어도 옮기지 않는다. 카드 하나가 승인돼도 그 항목의
//     발표 자료나 보고서는 아직 쓰는 중일 수 있다(2026-12-07 doing 항목의 previews/<항목 id>/ 가 승인 카드가 닫힌 뒤 옮겨졌다)
// 폴더는 안의 가장 늦은 수정 시각으로 본다. 심볼릭 링크와 파일·폴더가 아닌 것은 건드리지 않는다.

import { DEFAULT_FOLDER_DAYS } from "../../core/config-keys.ts"
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"
import { applyExpire, pressExpired } from "../../core/approvals.ts"
import type { Approval } from "../../core/approvals.ts"
import { updateApprovals } from "../board/approvals.ts"
import { inside, realPath } from "../fs.ts"
import { NAMES } from "../paths.ts"

export type RetentionReason = "pr-closed" | "stale" | "nonconforming" | "data-stale" | "approval-closed" | "preview-stale"
export type RetentionCandidate = { path: string; rel: string; reason: RetentionReason; pr: number | null }
export type HandoffHost = {
  now: number
  days: number
  // 번호마다 PR 상태(OPEN, MERGED, CLOSED). 모르는 번호는 빼고 돌려준다
  prStates: (numbers: number[]) => Map<number, string>
  // 살아 있는 워크트리의 폴더 이름. 읽지 못하면 null
  worktrees: Set<string> | null
  // 바로 아래에서 남길 이름. 없으면 빈 집합이다
  keep?: ReadonlySet<string>
}
export type PreviewHost = {
  now: number
  // 카드가 닫힌 뒤 이만큼 지나야 옮긴다. 확인 직후 등록할 시간을 남긴다
  graceMs: number
  // 카드가 지키지 않는 미리보기를 이만큼(일) 바뀌지 않으면 옮긴다. 누른 카드도 이만큼 지나면 닫힌 카드로 본다(cleanup.folder_days)
  folderDays: number
  // 승인 파일이 다른 루트에 있어 다른 저장소의 카드가 섞여 있다. 이 저장소 previews 밖을 가리키는 카드는 누구 것인지 몰라 닫지 않는다
  sharedApprovals?: boolean
}
// 만료 카드와 그 카드가 가리키는 previews/ 바로 아래 이름
export type ExpiredCard = { entry: Approval; names: string[] }
export type PreviewResult = {
  candidates: RetentionCandidate[]
  // 끝나지 않은 보드 항목이 지켜 후보에서 뺀 것. 호출한 쪽이 까닭을 알린다
  live: { path: string; rel: string; id: string; status: unknown }[]
  expired: ExpiredCard[]
}
export type DataHost = {
  now: number
  days: number
  // 진행·대기·결정 필요 항목과 사용 중인 승인 미리보기가 지키는 폴더 이름. 판정할 수 없으면 null
  protectedNames: ReadonlySet<string> | null
}

const DAY_MS = 86_400_000
const PR_DIR = /^pr-([1-9]\d*)$/
const PR_NUMBER = /(?:^|[^a-z0-9])pr-([1-9]\d*)(?![0-9])/gi

function kind(path: string): "file" | "dir" | null {
  try {
    const stat = lstatSync(path)
    return stat.isFile() ? "file" : stat.isDirectory() ? "dir" : null
  } catch {
    return null
  }
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir).sort()
  } catch {
    return []
  }
}

// 폴더면 안의 가장 늦은 수정 시각이다. 링크는 따라가지 않는다
export function newestMtime(path: string): number {
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    return Number.POSITIVE_INFINITY
  }
  let newest = stat.mtimeMs
  if (stat.isDirectory()) for (const name of list(path)) newest = Math.max(newest, newestMtime(join(path, name)))
  return newest
}

function prNumbersOf(name: string): number[] {
  return [...name.matchAll(PR_NUMBER)].map((m) => Number(m[1]))
}

// 후보가 딸린 모든 PR. 이름에 번호가 여럿이면 pr 은 그 첫 번호다
export function prsOf(candidate: RetentionCandidate): number[] {
  return candidate.pr === null ? [] : prNumbersOf(basename(candidate.path))
}

export function handoffCandidates(dir: string, host: HandoffHost): RetentionCandidate[] {
  if (kind(dir) !== "dir") return []
  const cutoff = host.now - host.days * DAY_MS
  const stale = (path: string) => newestMtime(path) < cutoff
  const found: RetentionCandidate[] = []
  const owned: { path: string; name: string; prs: number[]; conforming: boolean }[] = []

  for (const name of list(dir)) {
    if (host.keep?.has(name)) continue
    const path = join(dir, name)
    const type = kind(path)
    if (!type) continue
    if (name === "pending" && type === "dir") {
      if (!host.worktrees) continue
      for (const child of list(path)) {
        const entry = join(path, child)
        if (kind(entry) && !host.worktrees.has(child) && stale(entry)) found.push({ path: entry, rel: `pending/${child}`, reason: "stale", pr: null })
      }
      continue
    }
    const exact = type === "dir" ? PR_DIR.exec(name) : null
    const prs = prNumbersOf(name)
    if (prs.length) owned.push({ path, name, prs, conforming: exact !== null })
    else if (stale(path)) found.push({ path, rel: name, reason: "nonconforming", pr: null })
  }

  if (owned.length) {
    const states = host.prStates([...new Set(owned.flatMap(({ prs }) => prs))])
    for (const { path, name, prs, conforming } of owned) {
      const closed = prs.every((n) => ["MERGED", "CLOSED"].includes(states.get(n) ?? ""))
      if (closed) found.push({ path, rel: name, reason: "pr-closed", pr: prs[0] })
      else if (!conforming && stale(path)) found.push({ path, rel: name, reason: "nonconforming", pr: prs[0] })
    }
  }
  return found.sort((a, b) => a.rel.localeCompare(b.rel))
}

// 진행 중인 지시서가 가리켜 옮기지 않을 이유. 없으면 빈 문자열이다. live 는 진행 중이거나 띄우기를 기다리는 지시서 경로이고 읽지 못했으면 null 이다.
// 지시서 본문의 `from-workers/<이름>` 을 찾으므로 절대 경로, 상대 경로, `$(orch paths root)/…` 꼴이 모두 맞는다
export function liveSpecHold(candidate: Pick<RetentionCandidate, "path" | "rel">, live: ReadonlySet<string> | null): string {
  if (live === null) return "진행 중인 지시서 목록을 읽지 못했다"
  const rel = `${NAMES["from-workers"]}/${candidate.rel}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const mention = new RegExp(`(?<![\\w-])${rel}(?![\\w-]|\\.\\w)`)
  const root = realPath(candidate.path)
  for (const spec of live) {
    let text = ""
    try {
      text = readFileSync(spec, "utf8")
    } catch {
      // 지워진 지시서는 경로만 본다
    }
    if (inside(realPath(spec), root) || mention.test(text)) return `진행 중인 지시서 ${basename(spec)} 가 가리킨다`
  }
  return ""
}

export function dataCandidates(dir: string, host: DataHost): RetentionCandidate[] {
  if (kind(dir) !== "dir") return []
  const cutoff = host.now - host.days * DAY_MS
  const found: RetentionCandidate[] = []
  for (const name of list(dir)) {
    const path = join(dir, name)
    const type = kind(path)
    if (type === "dir") {
      if (host.protectedNames && !host.protectedNames.has(name) && newestMtime(path) < cutoff) found.push({ path, rel: name, reason: "data-stale", pr: null })
    } else if (type === "file" && newestMtime(path) < cutoff) {
      found.push({ path, rel: name, reason: "nonconforming", pr: null })
    }
  }
  return found
}

const CLOSED = new Set<Approval["state"]>(["used", "declined", "cancelled", "replaced"])

// 카드가 닫힌 뒤 미리보기를 옮기기까지 기다리는 시간. 확인(approval check)을 통과한 코디네이터가 그 폴더의 본문으로 등록할 시간이다
export const PREVIEW_GRACE_MS = 30 * 60_000
// cleanup.folder_days 의 기본값. 카드가 지키지 않는 미리보기와 누른 카드의 기한이다
export const FOLDER_DAYS = DEFAULT_FOLDER_DAYS

// 카드가 가리키는 미리보기 파일이 든 previews/ 바로 아래 이름과, 그 이름 안(어느 깊이든)에 파일이 있는지(nested).
// 지키는 판정과 옮길 후보 판정이 함께 쓰는 한 곳이다. 심볼릭 링크는 어디에 있든(파일, 미리보기 폴더, 중간 폴더,
// previews 폴더 자체) 판정을 흐리므로, 파일 경로는 링크를 풀기 전 꼴, 부모만 푼 꼴, 끝까지 푼 꼴을 모두 보고
// previews 폴더도 받은 경로와 실경로를 모두 본다. 어느 조합이든 겹치는 이름은 모두 낸다. 애매하면 더 많이 내서 남기는 쪽이 된다
function previewNames(dir: string, path: string): Map<string, boolean> {
  const roots = [...new Set([resolve(dir), realPath(dir)])]
  const files = [...new Set([resolve(path), join(realPath(dirname(path)), basename(path)), realPath(path)])]
  const names = new Map<string, boolean>()
  for (const root of roots) {
    for (const file of files) {
      if (!file.startsWith(root + sep)) continue
      const parts = file.slice(root.length + 1).split(sep)
      names.set(parts[0], (names.get(parts[0]) ?? false) || parts.length > 1)
    }
  }
  return names
}

// 카드가 가리키는 이름. HTML 로 만든 카드는 원문(source)도 지킨다. 원문이 옮겨지면 check 가 미리보기가 바뀐 것으로 본다
function cardNames(dir: string, preview: NonNullable<Approval["preview"]>): Map<string, boolean> {
  const names = previewNames(dir, preview.path)
  if (preview.source) for (const [name, nested] of previewNames(dir, preview.source.path)) names.set(name, (names.get(name) ?? false) || nested)
  return names
}

type Hold = "hold" | "closed"

// 카드가 그 미리보기를 지키는지(머리 주석의 previews/ 1). 닫힌 시각이 없거나 읽지 못하는 닫힌 카드는 지킨다
function holdOf(entry: Approval, host: PreviewHost): Hold {
  if (pressExpired(entry, host.now, host.folderDays)) return "closed"
  if (!CLOSED.has(entry.state) || !entry.closedAt) return "hold"
  const closedAt = Date.parse(entry.closedAt)
  return !Number.isFinite(closedAt) || host.now - closedAt < host.graceMs ? "hold" : "closed"
}

// 사용 중인 미리보기 파일이 들어 있는 data/ 직계 폴더 이름을 모은다
export function heldDataFolderNames(dir: string, entries: readonly Approval[], host: PreviewHost): Set<string> {
  const held = new Set<string>()
  for (const entry of entries) {
    if (!entry.preview || holdOf(entry, host) !== "hold") continue
    for (const [name, nested] of cardNames(dir, entry.preview)) {
      if (nested) held.add(name)
    }
  }
  return held
}

// <폴더>/.keep 에 한 줄에 하나씩 적은 남길 이름. 파일이 없으면 빈 집합이다.
// 있는데 읽지 못하면 던진다. 빈 집합으로 보면 남기라고 적은 이름까지 옮긴다
export function keepNames(dir: string): Set<string> {
  let text: string
  try {
    text = readFileSync(join(dir, ".keep"), "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return new Set()
    throw e
  }
  return new Set(
    text
      .split(/\r\n|[\n\r\u2028\u2029]/)
      .map((line) => line.trim().replace(/(.)\/+$/, "$1"))
      .filter((line) => line)
      // 폴더 이름의 한글이 NFC 인지 NFD 인지는 만든 도구마다 다르다
      .flatMap((line) => [line, line.normalize("NFC"), line.normalize("NFD")]),
  )
}

// previews/ 의 옮길 후보와 만료 카드(머리 주석의 previews/). keep 은 .keep 의 이름, statuses 는 보드 항목 id 별 상태다.
// 보드를 읽지 못하면 statuses 는 null 이고 후보를 내지 않는다. 링크가 아닌 진짜 파일과 폴더만 옮긴다(kind 는 링크를 따라가지 않는다)
export function previewCandidates(dir: string, entries: readonly Approval[], statuses: ReadonlyMap<unknown, unknown> | null, keep: ReadonlySet<string>, host: PreviewHost): PreviewResult {
  const held = new Set<string>()
  const closed = new Set<string>()
  const expired: ExpiredCard[] = []
  for (const entry of entries) {
    const names = entry.preview ? cardNames(dir, entry.preview) : new Map<string, boolean>()
    const hold = holdOf(entry, host)
    // 미리보기가 없는 카드(command)는 미리보기 정리와 상관없어 닫지 않는다
    // 공유 승인 파일에서는 이 저장소 previews 안의 미리보기를 가진 카드만 이 저장소의 보존 기간으로 닫는다
    if (entry.preview && pressExpired(entry, host.now, host.folderDays) && !entries.some((e) => e.id === entry.id && e.version > entry.version) && (names.size > 0 || !host.sharedApprovals))
      expired.push({ entry, names: [...names.keys()] })
    for (const [name, nested] of names) {
      if (hold === "hold") held.add(name)
      else if (nested) closed.add(name)
    }
  }
  const result: PreviewResult = { candidates: [], live: [], expired }
  if (statuses === null || (kind(dir) !== "dir" && kind(realPath(dir)) !== "dir")) return result
  const cutoff = host.now - host.folderDays * DAY_MS
  for (const name of list(dir)) {
    if (name === ".keep" || held.has(name) || keep.has(name)) continue
    const path = join(dir, name)
    const type = kind(path)
    if (!type) continue
    const reason = closed.has(name) && type === "dir" ? "approval-closed" : newestMtime(path) < cutoff ? "preview-stale" : null
    if (!reason) continue
    const id = liveItemOf(name, statuses)
    if (id !== null) result.live.push({ path, rel: name, id, status: statuses.get(id) })
    else result.candidates.push({ path, rel: name, reason, pr: null })
  }
  return result
}

// 승인 파일을 다른 저장소와 함께 쓰면(host.sharedApprovals) previewCandidates 는 이 저장소 previews 안의 미리보기를 가진 카드만 만료 대상으로 낸다.
// 누른 뒤 기한이 지난 카드를 닫고 카드마다 `APPROVAL-EXPIRED <카드 id> <Run> <제목>` 줄을 낸다(두 미리보기 정리가 함께 쓴다).
// failed 는 옮기지 못한 previews/ 바로 아래 이름이다. 그 이름을 가리키는 카드는 닫지 않는다. 파일이 그대로라 다음 정리가 다시 시도한다.
// apply 가 아니면 카드를 바꾸지 않고 줄만 낸다. 잠금 안에서 다시 판정하므로 그 사이 확인을 통과한 카드는 닫지 않는다
export function expireApprovals(repo: string, expired: readonly ExpiredCard[], failed: ReadonlySet<string>, days: number, apply: boolean, log: (line: string) => void): void {
  const targets = expired.filter(({ names }) => !names.some((name) => failed.has(name))).map(({ entry }) => entry)
  if (!targets.length) return
  const line = (entry: Approval) => log(`APPROVAL-EXPIRED ${entry.id} ${entry.run} ${entry.title.replace(/\s+/g, " ").trim()}`)
  if (!apply) {
    targets.forEach(line)
    return
  }
  const only = new Set(targets.map(({ id, version }) => `${id}@${version}`))
  try {
    updateApprovals(repo, (file, now) => {
      const next = applyExpire(file, now, days, only)
      return { file: next.file, result: next.expired }
    }).forEach(line)
  } catch (e) {
    log(`승인 카드를 닫지 못했다: ${(e as Error).message.replace(/\s+/g, " ")}`)
  }
}

// 이름의 주인인 끝나지 않은 보드 항목의 id. 없으면 null 이다.
// 주인은 이름이 항목 id 와 같거나 `<id>-…`, `<id>.…`, `<id>_…` 로 시작하는 항목이다(`<id>-report.md` 같은 보고서 이름).
// 상태가 done 이면 끝난 항목이다. 그 밖의 상태(doing, wait, todo 등)와 상태 칸이 비어 있는 항목은 살아 있다고 본다.
// 이름이 어느 항목과도 맞지 않으면 null 이다. 그때는 다른 판정이 옮길지 정한다
export function liveItemOf(name: string, statuses: ReadonlyMap<unknown, unknown>): string | null {
  for (const [id, status] of statuses) {
    if (typeof id !== "string" || !id || status === "done") continue
    if (name === id || (name.startsWith(id) && /^[-._]/.test(name.slice(id.length)))) return id
  }
  return null
}

function taken(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

// <trash>/<폴더>/<rel> 로 옮긴다. 같은 이름이 있으면 번호를 붙인다. 폴더도 옮긴다
export function moveRetained(candidate: RetentionCandidate, trash: string, folder: string): string {
  const base = join(trash, folder, candidate.rel)
  let target = base
  for (let n = 2; taken(target); n += 1) target = `${base}.${n}`
  mkdirSync(dirname(target), { recursive: true })
  try {
    renameSync(candidate.path, target)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e
    cpSync(candidate.path, target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true })
    rmSync(candidate.path, { recursive: true })
  }
  return target
}

export function reasonText(candidate: RetentionCandidate, days: number): string {
  switch (candidate.reason) {
    case "pr-closed":
      return `PR #${candidate.pr} 이 머지되거나 닫혔다`
    case "stale":
      return `그 워크트리가 없고 ${days}일 넘게 바뀌지 않았다`
    case "data-stale":
      return `보호 대상이 아니고 ${days}일 넘게 바뀌지 않았다`
    case "approval-closed":
      return "그 폴더를 가리키는 승인 카드가 모두 쓰였거나 닫혔다"
    case "preview-stale":
      return `그 미리보기를 지키는 승인 카드가 없고 ${days}일 넘게 바뀌지 않았다`
    default:
      return `정한 이름 꼴 밖이고 ${days}일 넘게 바뀌지 않았다`
  }
}
