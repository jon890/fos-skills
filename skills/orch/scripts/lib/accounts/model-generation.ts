// 모델 이름의 계열과 세대를 읽고, 설치된 Codex CLI 의 모델 목록에서 같은 계열의 새 세대를 찾는다.
// 계약은 docs/features/routing/model-auto-routing/spec.md(REQ1~REQ5)와 design.md 다.
//
// 이름 꼴:
//     codex   `gpt-<세대>-<계열>`. 세대는 점으로 나눈 숫자다(`gpt-6.2-sol` 은 계열 sol, 세대 6.2). 꼴이 다르면(`codex-auto-review`) 계열이 없다
//     claude  `claude-<계열>-<세대>`(`claude-fable-5-2`) 이거나 계열 이름만(`fable`). 계열은 CLAUDE_FAMILIES 다
// 세대 비교는 숫자 조각을 앞에서부터 본다. 6.2 > 6.1 > 6 이다.
//
// 모델 목록: `codex debug models` 의 JSON(models[].slug, visibility, description, supported_reasoning_levels[].effort). CODEX_BIN 으로 실행 파일을 바꾼다.
//     한 프로세스 안에서는 실행 파일과 계정마다 한 번만 부른다. 목록에 보이는 모델은 visibility 가 `list` 인 것이다.
//     Orca 가 새 Codex worker 에 쓸 홈을 CODEX_HOME 으로 준다(worker-account.ts). 조회에 실패하면 모델 목록도 읽지 않는다.
//     ORCH_WORKER_CODEX_HOME 으로 테스트의 홈을 정할 수 있다(빈 값이면 부른 셸 그대로).
//     현재 세대는 목록에 보이고 설명이 `Legacy` 나 `Previous generation` 으로 시작하지 않는 것이다(스펙 REQ1).
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { machineDir } from "../machine/machine.ts"
import { selectedCodexAccount } from "./worker-account.ts"
import { run } from "../proc.ts"

// 이름 맞추기와 계열, 세대 비교는 core/model-names.ts 가 소유한다. 이 파일은 그대로 다시 내보낸다
export { CLAUDE_FAMILIES, compareGeneration, parseModel, sameFamily, type ModelName } from "../../core/model-names.ts"
import { compareGeneration, outOfCandidates, parseModel } from "../../core/model-names.ts"

export type CodexModel = { slug: string; visibility: string | null; description: string; efforts: string[] }
export type CodexList = { models: CodexModel[]; failure: null } | { models: null; failure: string }

export function isCurrent(model: CodexModel): boolean {
  return model.visibility === "list" && !/^(legacy|previous generation)\b/i.test(model.description.trim())
}

const cache = new Map<string, CodexList>()

export function codexBin(): string {
  return process.env.CODEX_BIN || "codex"
}

export function parseCodexModels(stdout: string): CodexList {
  let list: unknown
  try {
    list = (JSON.parse(stdout) as { models?: unknown }).models
  } catch {
    return { models: null, failure: "의 출력이 JSON 이 아니었" }
  }
  if (!Array.isArray(list)) return { models: null, failure: "의 models 목록을 읽지 못했" }
  const models: CodexModel[] = []
  for (const raw of list as Record<string, unknown>[]) {
    if (!raw || typeof raw.slug !== "string" || !Array.isArray(raw.supported_reasoning_levels)) continue
    const efforts = raw.supported_reasoning_levels.map((level) => (level as { effort?: unknown })?.effort).filter((effort): effort is string => typeof effort === "string")
    models.push({ slug: raw.slug, visibility: typeof raw.visibility === "string" ? raw.visibility : null, description: typeof raw.description === "string" ? raw.description : "", efforts })
  }
  return { models, failure: null }
}

// home 은 CODEX_HOME 으로 줄 폴더다. null 이면 부른 셸의 환경 그대로다(ORCH_WORKER_CODEX_HOME 이 빈 값일 때뿐). failure 면 어느 계정인지 모른다
export type WorkerHome = { home: string | null; failure: string | null }
let workerHome: WorkerHome | null = null

// Orca 가 새 Codex worker 에 쓸 계정의 홈.
//     관리 계정(activeAccountId)이면 ORCA_CODEX_ACCOUNTS(없으면 ~/Library/Application Support/Orca/codex-accounts) 아래 <id>/home 이다.
//     system(activeAccountId 가 null)이면 Codex 의 기본 홈(ORCH_SYSTEM_CODEX_HOME, 없으면 ~/.codex)이다. 부른 셸에 남은 CODEX_HOME 을 쓰지 않는다.
//     계정을 조회하지 못했거나 관리 계정의 홈이 없으면 failure 다. 그때 모델 목록은 읽지 못한 것으로 본다
export function workerCodexHome(): WorkerHome {
  const fixed = process.env.ORCH_WORKER_CODEX_HOME
  if (fixed !== undefined) return { home: fixed || null, failure: null }
  if (workerHome) return workerHome
  const { home, failure } = selectedCodexAccount()
  workerHome = { home, failure }
  return workerHome
}

// 실패는 `<실행 파일> debug models <failure>다` 로 읽히는 조각이다(model-check 의 경고 문장)
export function readCodexModels(bin = codexBin(), worker: WorkerHome = workerCodexHome()): CodexList {
  if (worker.failure) return { models: null, failure: `를 부르지 않았다. ${worker.failure}` }
  const cacheKey = `${bin}\0${worker.home ?? ""}`
  const hit = cache.get(cacheKey)
  if (hit) return hit
  const done = run([bin, "debug", "models"], { timeoutMs: 30_000, maxBuffer: 64 * 1024 * 1024, ...(worker.home ? { env: { CODEX_HOME: worker.home } } : {}) })
  const list: CodexList = done.code !== 0 ? { models: null, failure: `가 종료 코드 ${done.code} 로 끝났` } : parseCodexModels(done.stdout)
  cache.set(cacheKey, list)
  return list
}

// 테스트가 실행 파일을 바꾼 뒤 다시 읽게 한다
export function forgetCodexModels(): void {
  cache.clear()
  workerHome = null
}

// 같은 계열에서 목록에 보이고 effort 를 지원하는 모델 가운데 세대가 가장 높은 것. 없으면 null 이다
export function newestOfFamily(slug: string, effort: string | null, models: CodexModel[]): CodexModel | null {
  const name = parseModel(slug)
  if (!name || name.provider !== "codex") return null
  let best: { model: CodexModel; generation: number[] } | null = null
  for (const model of models) {
    const other = parseModel(model.slug)
    if (!other || other.provider !== "codex" || other.family !== name.family || model.visibility !== "list") continue
    if (effort && !model.efforts.includes(effort)) continue
    if (!best || compareGeneration(other.generation, best.generation) > 0) best = { model, generation: other.generation! }
  }
  return best?.model ?? null
}

export type Generation = { from: string; to: string; reason: string }
export type Choice = { kind: "upgrade" | "kept" | "fallback"; generation: Generation }

// 「계열의 지금 세대」 를 고르는 하나뿐인 기준이다. 띄울 때(codexGeneration), 직접 고른 옛 세대 판정(pinnedCheck), 낡은 표 행 알림(staleRows)이 함께 쓴다.
//     upgrade   목록의 현재 세대(isCurrent) 가운데 같은 계열에서 그 effort 를 지원하는 가장 높은 세대가 적힌 모델보다 높다. 그 세대로 바꾼다
//     kept      더 높은 현재 세대가 있지만 그 effort 를 지원하지 않고, 적힌 모델은 받을 수 있다. 바꾸지 않고 이유를 남긴다(to 는 from 과 같다)
//     fallback  적힌 모델을 이 계정이 받지 못한다(목록에 없거나 effort 미지원). 받을 수 있는 같은 계열 최신으로 그 띄우기만 바꾼다(스펙 REQ4)
// 현재 세대가 아닌(Previous generation, Legacy) 더 높은 세대로는 올리지 않는다. 표와 띄우기가 같은 세대를 고르게 하려는 것이다
export function chooseGeneration(slug: string, effort: string | null, models: CodexModel[]): Choice | null {
  const name = parseModel(slug)
  if (!name || name.provider !== "codex") return null
  const current = models.filter(isCurrent)
  const up = (m: CodexModel | null) => !!m && compareGeneration(parseModel(m.slug)!.generation, name.generation) > 0
  const target = newestOfFamily(slug, effort, current)
  if (up(target)) return { kind: "upgrade", generation: { from: slug, to: target!.slug, reason: "같은 계열 새 세대" } }
  const accepted = models.some((m) => m.slug === slug && m.visibility === "list" && (!effort || m.efforts.includes(effort)))
  if (!accepted) {
    const fallback = newestOfFamily(slug, effort, models)
    return fallback ? { kind: "fallback", generation: { from: slug, to: fallback.slug, reason: `${slug} 를 이 계정이 받지 못해 이 띄우기만 옛 세대로 띄웠다` } } : null
  }
  const newest = newestOfFamily(slug, null, current)
  if (up(newest)) return { kind: "kept", generation: { from: slug, to: slug, reason: `${newest!.slug} 가 effort ${effort ?? "기본"} 를 지원하지 않아 ${slug} 그대로 띄웠다` } }
  return null
}

// 띄울 Codex 모델의 세대(스펙 REQ2, REQ4). to 가 from 과 같으면 바꾸지 않고 이유만 남긴다. 판정은 chooseGeneration 이다
export function codexGeneration(slug: string, effort: string | null, models: CodexModel[]): Generation | null {
  return chooseGeneration(slug, effort, models)?.generation ?? null
}

// Claude 는 모델 목록을 내는 명령이 없다. 계열 이름(`fable`)으로 넘기면 Claude Code 가 그 계열의 최신 모델로 띄운다(스펙 REQ5, 근거는 design.md)
export function claudeGeneration(slug: string): Generation | null {
  const name = parseModel(slug)
  if (!name || name.provider !== "claude" || name.generation === null) return null
  return { from: slug, to: name.family, reason: "계열 이름으로 최신" }
}

export type StaleRow = { row: string; from: string; to: string }

// 후보 표(4칸)는 `codex` `모델` `effort` 조합을 후보 칸에 쓴다. 기본 브랜치에 옛 등급 표(5칸)가 남아 있으면 그 꼴로 읽는다.
function occurrences(line: string): { slug: string; effort: string | null }[] {
  const cells = line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim())
  if (cells.length === 4) {
    return [...cells[2].matchAll(/`codex` `(gpt-[^`]+)` `([^`]+)`/g)].map(([, slug, effort]) => ({ slug, effort: effort === "기본" ? null : effort }))
  }
  if (cells.length !== 5) return []
  if (cells[0] === "`security-review`") return []
  if (!cells[2].includes("`codex`")) {
    return [...cells[4].matchAll(/`(gpt-[^`]+)`\s+`([^`]+)`/g)].map(([, slug, effort]) => ({ slug, effort: effort === "기본" ? null : effort }))
  }
  const efforts = [...cells[4].matchAll(/`([^`]+)`/g)].map((m) => (m[1] === "기본" ? null : m[1]))
  return [...cells[3].matchAll(/`([^`]+)`/g)].map((m, k) => ({ slug: m[1], effort: efforts[k] ?? efforts[0] ?? null })).filter((at) => at.slug.startsWith("gpt-"))
}

// 모델 표(「## 모델」 절)에서 옛 세대를 가리키는 행(스펙 REQ3). 띄울 때와 같은 기준(chooseGeneration)이 새 세대로 올리는 자리만 낸다.
// 그 effort 를 지원하지 않는 새 세대(kept)와 목록에 없는 표의 모델(fallback)은 표를 바꿀 근거가 아니라 내지 않는다.
// 표는 루프가 고치지 않는다. 코디네이터가 이 결과를 보고 PR 로 고친다
export function staleRows(table: string, models: CodexModel[]): StaleRow[] {
  const found: StaleRow[] = []
  let section = ""
  for (const line of table.split("\n")) {
    if (/^#{1,6} /.test(line)) {
      section = line
      continue
    }
    if (section !== "## 모델" || !line.startsWith("|")) continue
    const row = line.split("|")[1]?.trim().replace(/^`|`$/g, "") ?? ""
    for (const at of occurrences(line)) {
      const choice = chooseGeneration(at.slug, at.effort, models)
      if (choice?.kind === "upgrade" && !found.some((f) => f.row === row && f.from === at.slug && f.to === choice.generation.to)) found.push({ row, from: at.slug, to: choice.generation.to })
    }
  }
  return found
}

// 끝에 붙은 날짜(`claude-haiku-4-5-20251001`)는 세대가 아니다. 떼지 않으면 같은 세대의 날짜 id 가 새 세대로 읽힌다
function claudeName(id: string): { id: string; family: string; generation: number[] } | null {
  const plain = id.replace(/-\d{8}$/, "")
  const name = parseModel(plain)
  return name?.provider === "claude" && name.generation ? { id: plain, family: name.family, generation: name.generation } : null
}

export type NewerClaude = { family: string; from: string; to: string }

// 실제로 쓴 모델 ID 들 가운데 지금 세대(current)보다 새 세대를 계열마다 하나(가장 높은 것) 낸다.
// 비교 후보가 아닌 계열(outOfCandidates), 지금 세대 값이 없는 계열, 꼴이 다른 ID, 같거나 낮은 세대는 내지 않는다
export function newerClaude(used: readonly string[], current: Readonly<Record<string, string>>): NewerClaude[] {
  const best = new Map<string, NewerClaude & { generation: number[] }>()
  for (const raw of used) {
    const name = claudeName(raw)
    if (!name || outOfCandidates({ agent: "claude", model: name.id })) continue
    const from = current[name.family]
    const now = from ? claudeName(from) : null
    if (!now || compareGeneration(name.generation, now.generation) <= 0) continue
    const had = best.get(name.family)
    if (!had || compareGeneration(name.generation, had.generation) > 0) best.set(name.family, { family: name.family, from, to: name.id, generation: name.generation })
  }
  return [...best.values()].map(({ family, from, to }) => ({ family, from, to }))
}

// 모델 표(「## 모델」 절)에서 그 계열의 to 보다 낮은 세대를 가리키는 행 이름. 후보 칸의 모양이 바뀌어도 읽게 백틱 안의 ID 만 본다
export function claudeRows(table: string, to: string): string[] {
  const target = claudeName(to)
  if (!target) return []
  const rows: string[] = []
  let section = ""
  for (const line of table.split("\n")) {
    if (/^#{1,6} /.test(line)) {
      section = line
      continue
    }
    if (section !== "## 모델" || !line.startsWith("|")) continue
    const row = line.split("|")[1]?.trim().replace(/^`|`$/g, "") ?? ""
    const old = [...line.matchAll(/`(claude-[^`]+)`/g)].some(([, id]) => {
      const name = claudeName(id)
      return !!name && name.family === target.family && compareGeneration(name.generation, target.generation) < 0
    })
    if (old && !rows.includes(row)) rows.push(row)
  }
  return rows
}

// 머신의 모델 감지 기록(loop/model-watch.ts 의 model-watch.json)이 마지막으로 읽은 목록. 없으면 빈 목록이다
export function knownModels(file = join(machineDir(), "model-watch.json")): CodexModel[] {
  try {
    const raw = (JSON.parse(readFileSync(file, "utf8")) as { models?: unknown }).models
    return Array.isArray(raw) ? raw.filter((m): m is CodexModel => !!m && typeof m.slug === "string" && Array.isArray(m.efforts)) : []
  } catch {
    return []
  }
}

export type PinCheck = { kind: "outdated"; message: string } | { kind: "kept"; generation: Generation } | { kind: "none"; warning: string | null }

const higher = (a: CodexModel | null, slug: string) => !!a && compareGeneration(parseModel(a.slug)!.generation, parseModel(slug)!.generation) > 0

// 지시서가 `후보 밖:` 으로 직접 고른 Codex 모델을 판정한다(스펙 REQ23, DECISION30).
//     outdated  worker 계정 목록에 같은 계열의 그 effort 를 지원하는 새 세대가 있다. 목록을 읽지 못했어도 감지 기록(knownModels)이 그런 새 세대를 알면 같다
//     kept      더 높은 세대를 알지만(목록이나 감지 기록) 그 계정이 받지 못하거나 그 effort 를 지원하지 않는다. 옛 세대를 그대로 띄우고 이유를 남긴다
//     none      더 높은 세대를 모른다. 목록을 읽지 못했으면 warning 에 이유가 있다
// remote 면 이 머신의 목록은 원격 계정의 것이 아니라 보지 않는다(읽지 못한 것과 같다)
export function pinnedCheck(agent: string | null, model: string | null, effort: string | null, opts: { remote?: boolean; known?: CodexModel[]; worker?: WorkerHome } = {}): PinCheck {
  const name = parseModel(model)
  if (agent !== "codex" || !model || !name || name.provider !== "codex") return { kind: "none", warning: null }
  const known = (opts.known ?? knownModels()).filter(isCurrent)
  const list = opts.remote ? ({ models: null, failure: "원격 worker 라 이 머신의 목록을 쓰지 않았" } as CodexList) : readCodexModels(undefined, opts.worker)
  const outdated = (to: string, why: string) => ({
    kind: "outdated" as const,
    message: `MODEL-OUTDATED ${model} → ${to}${why}\n지시서를 새 세대로 고친다. \`후보 밖:\` 으로 옛 세대를 고를 수 있는 것은 worker 계정이 새 세대를 받지 못할 때뿐이다`,
  })
  if (list.failure === null) {
    const choice = chooseGeneration(model, effort, list.models)
    if (choice?.kind === "upgrade") return outdated(choice.generation.to, "")
    if (choice?.kind === "kept") return { kind: "kept", generation: choice.generation }
    const recorded = newestOfFamily(model, null, known)
    if (higher(recorded, model)) return { kind: "kept", generation: { from: model, to: model, reason: `worker 계정 목록에 ${recorded!.slug} 가 없어 직접 고른 세대 그대로 띄웠다` } }
    return { kind: "none", warning: null }
  }
  const recorded = newestOfFamily(model, effort, known)
  if (higher(recorded, model)) return outdated(recorded!.slug, ` (모델 목록을 읽지 못했지만 감지 기록에 ${recorded!.slug} 가 있다)`)
  return { kind: "none", warning: `MODEL-CHECK-SKIP 직접 고른 ${model} 이 낡았는지 확인하지 못했다: ${codexBin()} debug models ${list.failure}다` }
}
