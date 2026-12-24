// orch init 의 판정. 근거 값(lib/setup/init-evidence.ts 가 모은다)으로 제안을 만들고, 확인 파일을 검사해 적용할 변경을 정한다.
// 파일과 프로세스를 다루지 않는다. 설계는 docs/features/orch/orch-onboarding/design.md 의 「저장소 조사와 적용」 과 「실패와 일관성」 이다.
//
// 필수 확인값은 기준 브랜치, 필수 CI 체크, 검증 명령 셋이다. 상태는 넷이다.
//   ready   제안이 하나다. choice proposed 로 받을 수 있다
//   choose  후보가 여럿이거나 근거끼리 다르다. 사용자가 input 으로 고를 때까지 적용하지 않는다
//   hold    근거를 읽지 못했다. input 이나 keep 을 받을 때까지 보류한다
//   none    CI 가 없다(추적하는 워크플로도, 저장소 규칙의 필수 체크도 없다). choice none 으로 확인받는다
// 정리 후보는 리터럴 기본값과 같은 명시 값, 생략과 같은 명시 null, 읽지 않는 옛 키다. 짝 규칙이 있는 키와 계산되는 기본값은 내지 않는다.
// 지운 키(REMOVED_CONFIG_KEYS)는 핸들러로 옮겨야 해 지우지 않고 조치만 안내한다.

import { createHash } from "node:crypto"
import { REMOVED_CONFIG_KEYS, SECTIONS } from "./config.ts"
import type { Section } from "./config.ts"
import { distinctPaths } from "./config-edit.ts"
import { COMMON_VALUES } from "./config-keys.ts"
import { KEYS, PAIRS, problems } from "./config-schema.ts"
import type { Problem } from "./config-schema.ts"
import { isObject, jsonEqual } from "./json.ts"
import { DEFAULT_STEP_LINES } from "./milestones.ts"

export const CONFIRM_FORMAT = "orch-init-confirm/1"

export type Source = { value: string; evidence: string[] }
export type ChecksLookup = { kind: "found"; names: string[]; base: string } | { kind: "plan-limited"; base: string } | { kind: "failed"; error: string }
export type Workflow = { file: string; jobs: string[]; review: boolean }
export type Evidence = {
  workdir: string
  repo: string
  orchRoot: string
  config: { exists: boolean; raw?: unknown; error?: string }
  originBase: string | null
  checks: ChecksLookup
  workflows: Workflow[]
  // 검증 명령 후보. 추적 파일에서 읽은 문자열이고 실행하지 않는다
  commands: Source[]
  // 저장소의 공통 지시서 파일 상태, 설정(worker.common)의 검증 명령, 포맷 명령을 정했는지
  spec: { state: "own" | "absent" | "copy"; command: string | null; format: boolean }
  state: { config: string; spec: string }
}

export type ItemKey = "base_branch" | "required_checks" | "verify_command"
export type Status = "ready" | "choose" | "hold" | "none"
export type Item = {
  key: ItemKey
  title: string
  status: Status
  current: unknown
  // 키를 생략했을 때 orch 가 쓰는 값. 고른 값이 이것과 같고 지금 값이 없으면 설정에 쓰지 않는다
  fallback: unknown
  proposed: unknown
  candidates: Source[]
  note: string
}
export type Change = { op: "set"; path: string; value: unknown } | { op: "unset"; path: string }
export type Suggestion = { topic: string; text: string; evidence: string[]; change?: Change }
export type Cleanup = { path: string; value: unknown; reason: string }
export type Manual = { path: string; action: string }
export type Proposal = {
  workdir: string
  repo: string
  orchRoot: string
  items: Item[]
  suggestions: Suggestion[]
  cleanup: Cleanup[]
  manual: Manual[]
  problems: Problem[]
  configError: string | null
  state: { config: string; spec: string }
}

export function fingerprint(text: string | null): string {
  return text === null ? "missing" : `sha256:${createHash("sha256").update(text).digest("hex")}`
}

const HEAVY_TOOLS: ReadonlyArray<{ word: RegExp; pattern: string; name: string }> = [
  { word: /(?:^|[\s/])(?:\.\/)?gradlew?\b/, pattern: "\\bgradlew?\\b", name: "Gradle" },
  { word: /\bplaywright\b/, pattern: "\\bplaywright\\b", name: "Playwright" },
  { word: /(?:^|[\s/])(?:\.\/)?mvnw?\b/, pattern: "\\bmvnw?\\b", name: "Maven" },
]

function body(raw: unknown, section: Section): Record<string, unknown> {
  const config = isObject(raw) ? raw : {}
  return isObject(config[section]) ? config[section] : {}
}

function baseItem(ev: Evidence, raw: unknown): Item {
  const current = body(raw, "finish").base_branch
  const known = typeof current === "string" && current ? current : null
  const candidates: Source[] = []
  if (ev.originBase) candidates.push({ value: ev.originBase, evidence: ["origin/HEAD"] })
  if (known && known !== ev.originBase) candidates.push({ value: known, evidence: ["config.json 의 finish.base_branch"] })
  else if (known) candidates[0].evidence.push("config.json 의 finish.base_branch")
  const status: Status = candidates.length === 1 ? "ready" : candidates.length === 0 ? "hold" : "choose"
  const note =
    status === "hold"
      ? "origin/HEAD 를 읽지 못했다. git remote set-head origin --auto 뒤 다시 보거나 브랜치를 직접 입력한다"
      : status === "choose"
        ? "origin/HEAD 와 설정이 다르다. worker 워크트리는 origin/HEAD 에서 만든다. 고른 브랜치가 다르면 git remote set-head origin <브랜치> 로 맞춘다"
        : "worker 워크트리와 PR base 가 이 브랜치를 쓴다"
  return { key: "base_branch", title: "기준 브랜치", status, current: current ?? null, fallback: ev.originBase, proposed: status === "ready" ? candidates[0].value : null, candidates, note }
}

function checksItem(ev: Evidence, raw: unknown): Item {
  const current = body(raw, "queue").required
  const jobs: Source[] = ev.workflows.flatMap((flow) => flow.jobs.map((job) => ({ value: job, evidence: [flow.file] })))
  const item = (status: Status, proposed: unknown, candidates: Source[], note: string, fallback: unknown = null): Item => ({
    key: "required_checks",
    title: "필수 CI 체크",
    status,
    current: current ?? null,
    fallback,
    proposed,
    candidates,
    note,
  })
  if (ev.checks.kind === "failed") return item("hold", null, jobs, `GitHub 규칙을 읽지 못했다: ${ev.checks.error}. 체크 이름을 직접 입력하거나 현재 값을 유지한다`)
  if (ev.checks.kind === "plan-limited") return item("hold", null, jobs, "요금제 제한으로 GitHub 규칙을 읽지 못했다(무료 플랜의 비공개 저장소). 체크 이름을 직접 입력하거나 현재 값을 유지한다")
  const names = ev.checks.names
  const rules: Source = { value: names.join(", "), evidence: [`GitHub 규칙(rules/branches/${ev.checks.base})`] }
  if (names.length > 0) {
    if (current !== undefined && !sameNames(listOf(current), names)) {
      return item(
        "choose",
        null,
        [rules, { value: listOf(current).join(", "), evidence: ["config.json 의 queue.required"] }],
        "GitHub 규칙과 설정이 다르다. 하나를 골라 입력한다. CI 없음으로 확인하면 지금 값도 지운다",
        names,
      )
    }
    return item("ready", names, [rules], "설정에 적지 않으면 GitHub 규칙을 그대로 따른다", names)
  }
  if (current !== undefined)
    return item(
      "choose",
      null,
      [{ value: listOf(current).join(", "), evidence: ["config.json 의 queue.required"] }, ...jobs],
      "GitHub 규칙에 필수 체크가 없다. 지금 값을 유지하거나 고친다. CI 없음으로 확인하면 지금 값도 지운다",
    )
  if (ev.workflows.length === 0) return item("none", null, [], "추적하는 워크플로와 GitHub 규칙의 필수 체크가 모두 없다. CI 가 없다고 확인받으면 queue.allow_no_checks 를 켠다")
  return item("choose", null, jobs, "GitHub 규칙에 필수 체크가 없다. 워크플로의 job 이름은 후보일 뿐이다. 필수로 볼 이름을 입력하거나 CI 없음으로 확인받는다")
}

// 이름의 순서와 겹침은 필수 체크의 뜻을 바꾸지 않는다
const sameNames = (a: unknown[], b: unknown[]): boolean => a.every((name) => b.includes(name)) && b.every((name) => a.includes(name))

function listOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((name): name is string => typeof name === "string" && name !== "")
  return typeof value === "string" ? value.split(",").filter((name) => name) : []
}

function verifyItem(ev: Evidence): Item {
  const candidates = ev.commands
  const current = ev.spec.command
  const status: Status = candidates.length === 1 ? "ready" : candidates.length === 0 ? "hold" : "choose"
  const where = ev.spec.state === "copy" ? " 옛 공통 지시서 사본이 남아 있다. orch spec common-migrate 로 정리해야 worker 를 새로 띄운다." : ""
  const note =
    status === "hold"
      ? "저장소에서 검증 명령 후보를 찾지 못했다. 명령을 직접 입력하거나 현재 값을 유지한다"
      : status === "choose"
        ? "후보가 여럿이다. 모듈마다 다르면 고른 모듈의 명령만, 둘 이상이면 && 로 이은 한 줄을 입력한다"
        : "후보 명령은 실행하지 않았다. 직접 실행할 수 있는 명령인지 확인받는다"
  return { key: "verify_command", title: "검증 명령", status, current, fallback: null, proposed: status === "ready" ? candidates[0].value : null, candidates, note: note + where }
}

function suggestions(ev: Evidence, raw: unknown): Suggestion[] {
  const out: Suggestion[] = []
  const heavy = body(raw, "heavy")
  const hitsOf = (tool: (typeof HEAVY_TOOLS)[number]) => ev.commands.filter((command) => tool.word.test(command.value))
  const tools = HEAVY_TOOLS.filter((tool) => hitsOf(tool).length > 0)
  const fresh = heavy.exclusive === undefined
  // 도구마다 따로 내면 같은 키의 변경이 겹쳐 모두 받을 수 없다. 새로 둘 때는 한 제안에 도구를 모두 담는다
  for (const group of fresh && tools.length > 0 ? [tools] : tools.map((tool) => [tool])) {
    out.push({
      topic: "무거운 검사",
      text: `${group.map((tool) => tool.name).join(", ")} 검사가 후보에 있다. 같은 맥에서 겹쳐 돌리지 않으려면 heavy.exclusive 에 정규식을 둔다${fresh ? "" : "(이미 heavy.exclusive 가 있다)"}`,
      evidence: [...new Set(group.flatMap(hitsOf).map((hit) => `\`${hit.value}\``))],
      ...(fresh ? { change: { op: "set" as const, path: "heavy.exclusive", value: group.map((tool) => tool.pattern) } } : {}),
    })
  }
  const review = body(raw, "queue").auto_review
  const bots = isObject(review) && Array.isArray(review.trusted_bots) ? review.trusted_bots.map((bot) => (isObject(bot) ? String(bot.login) : String(bot))) : []
  const flows = ev.workflows.filter((flow) => flow.review)
  if (bots.length > 0) out.push({ topic: "리뷰 봇", text: `이미 믿는 봇: ${bots.join(", ")}`, evidence: ["config.json 의 queue.auto_review.trusted_bots"] })
  if (flows.length > 0) {
    const checks = flows.flatMap((flow) => flow.jobs)
    const change: Change | undefined = review === undefined && checks.length > 0 ? { op: "set", path: "queue.auto_review", value: { review_checks: checks } } : undefined
    out.push({
      topic: "리뷰 봇",
      text: `리뷰 워크플로가 있다. 그 체크의 success 를 리뷰로 인정하려면 queue.auto_review.review_checks 에 둔다. 봇 영수증을 믿게 하는 trusted_bots 는 사용자에게 따로 확인받아 changes 에 적는다`,
      evidence: flows.map((flow) => flow.file),
      ...(change ? { change } : {}),
    })
  }
  if (!ev.spec.format) {
    out.push({
      topic: "공통 지시서 값",
      text: "포맷 명령(format_command)을 정하지 않았다. 확인 파일의 spec_values 에 명령을 적고, 없으면 false 로 둔다. 비어 있으면 worker 를 처음 띄울 때 막힌다",
      evidence: ["config.json 의 worker.common"],
    })
  }
  const steps = body(raw, "board").steps
  out.push({
    topic: "보드 단계",
    text: steps === undefined ? `기본 단계를 쓴다: ${DEFAULT_STEP_LINES.join(" / ")}` : `설정한 단계를 쓴다: ${JSON.stringify(steps)}`,
    evidence: [steps === undefined ? "기본값" : "config.json 의 board.steps"],
  })
  return out
}

// 정리 후보와 직접 조치. 키별 검사에서 틀린 값은 문제로만 보인다
function cleanupOf(raw: unknown, found: Problem[]): { cleanup: Cleanup[]; manual: Manual[] } {
  const cleanup: Cleanup[] = []
  const manual: Manual[] = []
  if (!isObject(raw)) return { cleanup, manual }
  for (const section of SECTIONS) {
    if (!isObject(raw[section])) continue
    const own = raw[section] as Record<string, unknown>
    const paired = new Set((PAIRS[section] ?? []).flatMap((pair) => pair.keys))
    for (const [key, value] of Object.entries(own)) {
      const path = `${section}.${key}`
      const removed = REMOVED_CONFIG_KEYS.find((entry) => entry.section === section && entry.key === key)
      if (removed) {
        manual.push({ path, action: `orch 5.2.0 에서 지운 설정이다. orch doctor migrate-hooks --apply 로 ${removed.event} 핸들러에 옮긴다. 지우기만 하면 동작을 잃는다` })
        continue
      }
      if (!Object.hasOwn(KEYS[section], key) || found.some((problem) => problem.path === path || problem.path.startsWith(`${path}.`) || problem.path.startsWith(`${path}[`))) continue
      const doc = KEYS[section][key].doc
      if (doc.status === "legacy") cleanup.push({ path, value, reason: `옛 설정이다. ${doc.text}` })
      else if (paired.has(key)) continue
      else if (value === null && doc.nullNote === "생략과 같다") cleanup.push({ path, value, reason: "명시한 null 은 생략과 같다" })
      else if (doc.default.kind === "value" && jsonEqual(value, doc.default.value)) cleanup.push({ path, value, reason: "기본값과 같다. 지우면 플러그인의 새 기본값을 따른다" })
    }
  }
  return { cleanup, manual }
}

export function propose(ev: Evidence): Proposal {
  const raw = ev.config.error ? {} : (ev.config.raw ?? {})
  const found = ev.config.error ? [] : problems(raw)
  const { cleanup, manual } = cleanupOf(raw, found)
  return {
    workdir: ev.workdir,
    repo: ev.repo,
    orchRoot: ev.orchRoot,
    items: [baseItem(ev, raw), checksItem(ev, raw), verifyItem(ev)],
    suggestions: suggestions(ev, raw),
    cleanup,
    manual,
    problems: found.filter((problem) => problem.kind !== "removed"),
    configError: ev.config.error ?? null,
    state: ev.state,
  }
}

// ---- 확인 파일 ----------------------------------------------------------------------------------------------

export type Choice = "proposed" | "input" | "keep" | "none" | null
export type ConfirmItem = { status: Status; current: unknown; fallback: unknown; proposed: unknown; choice: Choice; value: unknown }
export type Confirm = {
  format: string
  repo: string
  orch_root: string
  state: { config: string; spec: string }
  required: Record<ItemKey, ConfirmItem>
  changes: Change[]
  // 공통 지시서의 값. 이름은 worker.common 의 키이고 false 는 해당 없음이다
  spec_values?: Record<string, string | false>
}

// 초안. choice 는 비워 두고, 사용자가 확인한 뒤 코디네이터가 채운다. 제안의 기타 변경은 changes 에 넣지 않는다
export function confirmDraft(proposal: Proposal): Confirm {
  const required = Object.fromEntries(
    proposal.items.map((item) => [
      item.key,
      {
        status: item.status,
        current: item.current,
        fallback: item.fallback,
        proposed: item.proposed,
        choice: null,
        value: null,
      },
    ]),
  ) as Record<ItemKey, ConfirmItem>
  return { format: CONFIRM_FORMAT, repo: proposal.repo, orch_root: proposal.orchRoot, state: proposal.state, required, changes: [] }
}

export type Plan = {
  changes: Change[]
  skipped: string[]
  notes: string[]
}

const CHOICES: ReadonlyArray<Exclude<Choice, null>> = ["proposed", "input", "keep", "none"]

// 확인 파일을 읽어 적용할 계획을 만든다. 형식 오류는 errors 에 모은다
export function planOf(input: unknown, where: { repo: string; orchRoot: string }): { plan: Plan; errors: string[] } {
  const errors: string[] = []
  const plan: Plan = { changes: [], skipped: [], notes: [] }
  if (!isObject(input)) return { plan, errors: ["확인 파일의 최상위는 객체여야 한다"] }
  if (input.format !== CONFIRM_FORMAT) errors.push(`format 은 ${CONFIRM_FORMAT} 이어야 한다`)
  if (input.repo !== where.repo) errors.push(`확인 파일의 저장소(${String(input.repo)})가 지금 저장소(${where.repo})와 다르다`)
  if (input.orch_root !== where.orchRoot) errors.push(`확인 파일의 orch 루트(${String(input.orch_root)})가 지금 루트(${where.orchRoot})와 다르다`)
  if (!isObject(input.state) || typeof input.state.config !== "string" || typeof input.state.spec !== "string") errors.push("state 에 config 와 spec 지문이 있어야 한다")
  const required = isObject(input.required) ? input.required : {}
  const titles: Record<ItemKey, string> = { base_branch: "기준 브랜치", required_checks: "필수 CI 체크", verify_command: "검증 명령" }
  for (const key of Object.keys(titles) as ItemKey[]) {
    const item = required[key]
    if (!isObject(item)) {
      errors.push(`required.${key} 가 없다`)
      continue
    }
    const choice = item.choice as Choice
    if (choice !== null && !CHOICES.includes(choice as Exclude<Choice, null>)) {
      errors.push(`required.${key}.choice 는 ${CHOICES.join(", ")}, null 중 하나다`)
      continue
    }
    if (choice === null) {
      plan.skipped.push(`${titles[key]}: 고르지 않아 적용하지 않았다`)
      continue
    }
    if (choice === "keep") continue
    if (choice === "proposed" && item.status !== "ready") {
      errors.push(`required.${key}: 상태가 ${String(item.status)} 라 proposed 를 받지 않는다. input 으로 값을 준다`)
      continue
    }
    if (choice === "none" && key !== "required_checks") {
      errors.push(`required.${key}: none 은 필수 CI 체크에만 쓴다`)
      continue
    }
    const value = choice === "proposed" ? item.proposed : item.value
    const current = item.current ?? undefined
    if (key === "base_branch") {
      if (typeof value !== "string" || !/^[\w./-]+$/.test(value) || value.startsWith("-") || value.includes("..") || value.endsWith("/") || value.endsWith(".lock")) {
        errors.push("required.base_branch.value 는 브랜치 이름이어야 한다")
        continue
      }
      if (!(current === undefined && value === item.fallback) && value !== current) plan.changes.push({ op: "set", path: "finish.base_branch", value })
      if (item.fallback !== value)
        plan.notes.push(
          `${typeof item.fallback === "string" ? `worker 워크트리는 origin/HEAD(${item.fallback}) 에서 만든다` : "origin/HEAD 를 읽지 못했다. worker 워크트리는 그 브랜치에서 만든다"}. git remote set-head origin ${value} 로 맞춘다`,
        )
    } else if (key === "required_checks") {
      if (choice === "none") {
        plan.changes.push({ op: "set", path: "queue.allow_no_checks", value: true })
        // 남겨 두면 저장소에 없는 체크를 계속 기다린다. changes 에 같은 키가 있으면 그쪽을 따른다
        const given = Array.isArray(input.changes) && input.changes.some((change) => isObject(change) && change.path === "queue.required")
        if (current !== undefined && !given) plan.changes.push({ op: "unset", path: "queue.required" })
        continue
      }
      const names = Array.isArray(value) ? value : typeof value === "string" ? value.split(",").map((name) => name.trim()) : null
      if (!names || names.length === 0 || !names.every((name) => typeof name === "string" && name !== "")) {
        errors.push("required.required_checks.value 는 체크 이름 목록이어야 한다")
        continue
      }
      const same = (other: unknown): boolean => Array.isArray(other) && sameNames(names, other)
      if (!(current === undefined ? same(item.fallback) : same(current))) plan.changes.push({ op: "set", path: "queue.required", value: names })
    } else {
      if (typeof value !== "string" || !value.trim() || /[\r\n`]/.test(value)) {
        errors.push("required.verify_command.value 는 백틱 없는 한 줄 명령이어야 한다(공통 지시서에서 백틱으로 감싼다)")
        continue
      }
      if (value.trim() !== current) plan.changes.push({ op: "set", path: "worker.common.verify_command", value: value.trim() })
    }
  }
  const changes = Array.isArray(input.changes) ? input.changes : input.changes === undefined ? [] : null
  if (changes === null) errors.push("changes 는 목록이어야 한다")
  for (const [i, change] of (changes ?? []).entries()) {
    if (
      !isObject(change) ||
      typeof change.path !== "string" ||
      !/^[a-z_]+\.[^.]+(?:\.[^.]+)*$/.test(change.path) ||
      !["set", "unset"].includes(change.op as string) ||
      (change.op === "set" && !Object.hasOwn(change, "value"))
    ) {
      errors.push(`changes[${i}] 는 { op: set, path, value } 나 { op: unset, path } 여야 한다`)
      continue
    }
    plan.changes.push(change.op === "set" ? { op: "set", path: change.path, value: change.value } : { op: "unset", path: change.path })
  }
  if (input.spec_values !== undefined) {
    const names = Object.keys(COMMON_VALUES).filter((name) => name !== "verify_command")
    if (
      !isObject(input.spec_values) ||
      !Object.entries(input.spec_values).every(([name, v]) => names.includes(name) && (v === false || (typeof v === "string" && v.trim() !== "" && !/[\r\n]/.test(v))))
    )
      errors.push(`spec_values 는 ${names.join(", ")} 에서 한 줄 문자열이나 false 로 가는 객체여야 한다`)
    else for (const [name, value] of Object.entries(input.spec_values)) plan.changes.push({ op: "set", path: `worker.common.${name}`, value })
  }
  try {
    distinctPaths(plan.changes.map((change) => change.path.split(".")))
  } catch (e) {
    errors.push((e as Error).message)
  }
  return { plan, errors }
}

// ---- 출력 --------------------------------------------------------------------------------------------------

const STATUS_WORD: Record<Status, string> = { ready: "제안", choose: "선택 필요", hold: "보류", none: "CI 없음 확인" }
const show = (value: unknown) => (value === null || value === undefined ? "없음" : typeof value === "string" ? value : JSON.stringify(value))

export function renderProposal(proposal: Proposal): string {
  const lines = [
    `INIT-PROPOSAL ${proposal.workdir}`,
    `설정을 쓸 orch 루트: ${proposal.orchRoot}`,
    "조사 중 찾은 명령은 실행하지 않았고, 설정과 공통 지시서도 쓰지 않았다.",
    "",
    "## 먼저 확인할 값",
    "",
  ]
  for (const item of proposal.items) {
    lines.push(`- ${item.title} [${STATUS_WORD[item.status]}] 지금 값: ${show(item.current)}${item.proposed !== null ? `, 제안: ${show(item.proposed)}` : ""}`)
    item.candidates.forEach((candidate, i) => lines.push(`  ${i + 1}. \`${candidate.value}\` (근거: ${candidate.evidence.join(", ")})`))
    lines.push(`  ${item.note}`)
  }
  lines.push("", "## 기본값을 바꾸는 제안", "")
  for (const s of proposal.suggestions) {
    lines.push(`- ${s.topic}: ${s.text} (근거: ${s.evidence.join(", ")})`)
    if (s.change) lines.push(`  확인받으면 changes 에 넣는다: ${JSON.stringify(s.change)}`)
  }
  if (proposal.cleanup.length > 0) {
    lines.push("", "## 정리 후보", "", '고른 것만 changes 에 { "op": "unset", "path": ... } 로 넣는다.')
    for (const c of proposal.cleanup) lines.push(`- ${c.path} = ${JSON.stringify(c.value)}: ${c.reason}`)
  }
  if (proposal.manual.length > 0) {
    lines.push("", "## 직접 조치할 옛 설정", "", "아래 키는 지우거나 바꾸지 않는다. 다른 설정 변경은 그대로 적용된다.")
    for (const m of proposal.manual) lines.push(`- ${m.path}: ${m.action}`)
  }
  if (proposal.configError || proposal.problems.length > 0) {
    lines.push("", "## 설정 문제", "")
    if (proposal.configError) lines.push(`- config.json 을 읽지 못했다: ${proposal.configError}. 파일을 고치기 전에는 설정 변경을 적용하지 않는다`)
    for (const p of proposal.problems) lines.push(`- ${p.path}: ${p.reason}`)
    if (proposal.problems.length > 0) lines.push("오류가 있는 동안 config.json 에는 위 경로를 고치거나 지우는 변경만 적용한다.")
  }
  lines.push(
    "",
    "## 다음 할 일",
    "",
    "1. 먼저 확인할 값을 근거와 함께 사용자에게 확인받는다. 나머지는 기본값을 따르고, 제안과 정리 후보는 사용자가 고른 것만 적용한다. 믿는 리뷰 봇(trusted_bots)은 따로 확인받는다.",
    '2. orch init --out "$(orch paths tmp)/init-confirm.json" 으로 확인 파일 초안을 만들고 확인받은 값만 채운다. 채우는 법은 orch init --help 에 있다.',
    "3. orch init --apply <파일> 로 적용한다. 그 사이 설정이나 공통 지시서가 바뀌면 적용하지 않고 새 제안을 낸다.",
    "4. 값으로 적을 수 없는 저장소 절차는 .orch/overlay.md 에, 정한 시점에 돌릴 명령은 .orch/hooks/ 에 둔다. 나누는 기준은 orch config --help 에 있다.",
  )
  return `${lines.join("\n")}\n`
}
