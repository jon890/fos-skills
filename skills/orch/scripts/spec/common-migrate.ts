// 저장소에 복사해 둔 옛 공통 지시서를 저장소 고유 규칙만 든 파일로 정리한다. 기본은 미리보기이고 아무것도 쓰지 않는다.
// 사용법: orch spec common-migrate [--repo DIR] [--file FILE] [--apply --confirm <지문>]
// --file 은 지시서의 common 이 별도 위치를 가리킬 때 그 공통 지시서를 정리한다. 상대 경로는 현재 폴더 기준이다.
//   미리보기가 낸 지문을 --confirm 으로 줘야 적용한다. 지문은 사본, 설정, 틀의 내용으로 만들어 그 사이 하나라도 바뀌면 맞지 않는다.
// 분류(설계의 「정리 명령」 표): keep 이 붙은 규칙, 스킬이 없앤 규칙 가운데 문장이 다른 것, 모르는 줄이 하나라도 있는 항목은 남긴다.
//   이름이 붙은 지금 규칙은 문장이 달라도 지우고(최신 문장을 쓴다) 지워질 문장을 MIGRATE-CHANGED 로 보인다.
//   설정에 이미 있는 값과 사본에서 읽은 값이 다르면 두 값을 MIGRATE-BLOCKED 로 보이고 적용을 막는다.
//   지난 틀의 문장은 common-history.json 이다. 틀의 Git 이력에서 한 번 뽑았고, 사본이 더 생기지 않아 갱신하지 않는다.
// 출력: MIGRATE-REMOVE/CHANGED/KEEP 줄, MIGRATE-VALUE 설정으로 옮길 값, MIGRATE-NEW 새로 받는 규칙, MIGRATE-MISSING 빠진 값, MIGRATE-BLOCKED 막는 이유,
//   합친 문서, MIGRATE-FINGERPRINT, 마지막에 MIGRATE-PREVIEW/APPLIED/UNCHANGED/STALE.
// 적용은 설정 잠금, 저장소 파일 잠금 순서로 잡고(orch init --apply 와 같다) 원본 보관, 설정, 저장소 파일 순서로 쓴다.
//   중간에 끝나면 정리 표시가 없어 계속 정리 안 함이고, 다시 부르면 남은 일을 한다.
// 종료 코드: 0 적용할 수 있는 미리보기, 적용함, 바꿀 것 없음. 1 막는 이유가 있거나 지문이 맞지 않는다. 2 인자나 파일 오류.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { writeFileAtomic } from "../../../../modules/kit/atomic-write.ts"
import { lineKinds } from "../../../../modules/kit/code-fence.ts"
import { COMMON_VALUES, type CommonValueName, type CommonValues } from "../core/config-keys.ts"
import { readKeys } from "../core/config-zone.ts"
import { isObject } from "../core/json.ts"
import { expandArgs } from "../lib/args.ts"
import { loadConfig } from "../lib/config.ts"
import { atomicWrite, real } from "../lib/fs.ts"
import { mainCheckout } from "../lib/git.ts"
import { ensure, pathOf, requireMigrated } from "../lib/paths.ts"
import { stateFile } from "../lib/state-layout.ts"
import { shQuote } from "../lib/py.ts"
import {
  commonFile,
  commonState,
  commonTemplate,
  compose,
  missingText,
  ownMark,
  readCommonDocument,
  readMaybe,
  slotValues,
  trackedFiles,
  valueDefaults,
  withoutEmptyHeadings,
  type MissingValue,
} from "../lib/spec/common-document.ts"
import { CONDITIONAL_RULES, nameIssues, outsideFences, RULE_NAMES, ruleMarks, splitRuleLines, topItems, type TopItem } from "../lib/spec/common-rules.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { SPEC_HELP } from "../lib/help/spec.ts"
import { withFileLock } from "../../../../modules/file-lock.ts"

const HELP = SPEC_HELP["spec common-migrate"]
const USAGE = usageLine(HELP)

// ---- 문장 비교 --------------------------------------------------------------------------------------------------

const SLOT = /\{\{([A-Z_]+)\}\}/g

// 목록 기호, 들여쓰기, 이름 표시는 저장소의 문맥이라 비교에서 뺀다
const sentence = (line: string): string =>
  line
    .replace(/<!--\s*orch-rule:.*?-->/g, "")
    .trim()
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .trim()

type Pattern = { expression: RegExp; slots: { name: string; quoted: boolean }[]; size: number }
type Known = { exact: Set<string>; patterns: Pattern[] }

function knownSentences(template: string): Known {
  const history = JSON.parse(readFileSync(new URL("./common-history.json", import.meta.url), "utf8")) as { lines: string[] }
  const exact = new Set<string>()
  const patterns: Pattern[] = []
  for (const text of new Set([...splitRuleLines(template), ...history.lines].map(sentence))) {
    if (!text) continue
    exact.add(text)
    const slots = [...text.matchAll(SLOT)].map((match) => ({ name: match[1], quoted: text[match.index - 1] === "`" && text[match.index + match[0].length] === "`" }))
    const parts = text.split(/\{\{[A-Z_]+\}\}/)
    const size = parts.join("").trim().length
    // 칸만 있는 줄은 어떤 문장과도 맞아 비교에 쓰지 않는다
    if (slots.length === 0 || size === 0) continue
    patterns.push({ expression: new RegExp(`^${parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("(.+?)")}$`), slots, size })
  }
  return { exact, patterns: patterns.sort((a, b) => b.size - a.size) }
}

// 백틱으로 감싼 칸에 채워져 있던 글. 명령 하나면 그대로, 설명이 섞여 백틱이 여러 번 나오면 바깥 백틱까지 붙인 글이다.
// 합칠 때 백틱으로 시작하는 값은 다시 감싸지 않아 사본과 같은 글이 된다. 첫 백틱까지만 읽으면 뒤의 설명을 잃는다
function quotedValue(value: string): string {
  const padded = /^` (.+) `$/.exec(value)
  if (padded) return padded[1]
  return value.includes("`") && !value.startsWith("`") ? `\`${value}\`` : value
}

// 틀의 문장이면 그 줄에 채워져 있던 값, 아니면 null 이다
function matchKnown(line: string, known: Known): Record<string, string> | null {
  const text = sentence(line)
  for (const { expression, slots } of known.patterns) {
    const found = expression.exec(text)
    if (found) return Object.fromEntries(slots.map(({ name, quoted }, index) => [name, quoted ? quotedValue(found[index + 1].trim()) : found[index + 1].trim()]))
  }
  return known.exact.has(text) ? {} : null
}

// ---- 계획 -------------------------------------------------------------------------------------------------------

export type Row = { no: number; text: string }
export type MigrationPlan = {
  file: string
  state: "copy" | "own" | "absent"
  remove: Row[]
  // 지우는 줄 가운데 지난 틀에도 없는 문장. 저장소가 고쳤거나 추가한 것이다
  changed: Row[]
  keep: Row[]
  values: CommonValues
  added: Row[]
  missing: MissingValue[]
  blocked: string[]
  warnings: string[]
  text: string
  own: string
  fingerprint: string
}

// 사본의 줄마다 지울지 정한다. 모르는 것은 남긴다
function classify(copy: string, known: Known): { drop: Set<number>; items: TopItem[]; unclosed: number; spilled: number[] } {
  const lines = splitRuleLines(copy)
  const kinds = lineKinds(lines)
  const items = topItems(copy)
  // 닫지 않은 코드 블록은 파일 끝까지 이어진다. 그 블록이 든 항목은 뒤의 저장소 글까지 품으므로 지우지 않는다. 없으면 -1
  const unclosed = kinds.at(-1) === "code" || kinds.at(-1) === "open" ? kinds.lastIndexOf("open") : -1
  // 항목이 품은 들여쓰지 않은 줄(코드 블록 안). 닫는 줄을 잘못 쓰면 뒤 블록의 닫는 줄까지 저장소 글이 앞 항목에 들어가므로, 이런 항목은 지우지 않고 알린다
  const spilled: number[] = []
  const isKnown = (index: number) => lines[index].trim() === "" || matchKnown(lines[index], known) !== null
  const drop = new Set<number>()
  const span = (head: number, end: number) => Array.from({ length: end - head }, (_, offset) => head + offset)
  const marks = ruleMarks(copy)
  for (const item of items) {
    if (unclosed >= item.head && unclosed < item.end) continue
    const rows = span(item.head, item.end)
    const own = marks.filter((mark) => mark.no - 1 >= item.head && mark.no - 1 < item.end)
    const current = item.name !== null && RULE_NAMES.includes(item.name)
    // 한 항목에 이름이 둘 이상이거나 뒤꼬리를 읽지 못하면 남겨서 막는다
    const clear = own.length === 1 && !own[0].keep && !own[0].error
    if (current ? clear : own.every((mark) => !mark.keep) && (item.name !== null || own.length === 0) && rows.every(isKnown)) {
      const spill = rows.slice(1).find((row) => /^\S/.test(lines[row]))
      if (spill === undefined) for (const row of rows) drop.add(row)
      else spilled.push(spill)
    }
  }
  // 항목 밖의 줄. 제목과 주석은 한 줄씩, 나머지는 문단이나 코드 블록마다 본다. 여는 줄만 지워져 코드 블록이 깨지지 않게 하려는 것이다
  const inItem = (index: number) => items.some((item) => index >= item.head && index < item.end)
  for (let index = 0; index < lines.length;) {
    if (inItem(index) || lines[index].trim() === "") {
      index++
      continue
    }
    const single = /^#{1,6}\s/.test(lines[index]) || /^<!--.*-->\s*$/.test(lines[index])
    let end = index + 1
    if (kinds[index] === "open") {
      while (kinds[end] === "code") end++
      if (kinds[end] === "close") end++
    } else if (!single) while (end < lines.length && lines[end].trim() !== "" && !inItem(end) && kinds[end] === "text" && !/^(?:#{1,6}\s|<!--)/.test(lines[end])) end++
    const rows = span(index, end)
    if (rows.every(isKnown)) for (const row of rows) drop.add(row)
    index = end
  }
  return { drop, items, unclosed, spilled }
}

export function planMigration(repo: string, opts: { file?: string; template?: string } = {}): MigrationPlan {
  const main = mainCheckout(repo)
  const config = loadConfig(main)
  const file = opts.file ?? commonFile(main, config)
  const template = opts.template ?? commonTemplate()
  const raw = readMaybe(file)
  if (opts.file && raw === null) throw new Error(`공통 지시서 파일이 없다: ${file}`)
  const state = commonState(raw)
  const configured = readKeys(config, "worker", ["common"]).common
  const base: MigrationPlan = { file, state, remove: [], changed: [], keep: [], values: {}, added: [], missing: [], blocked: [], warnings: [], text: "", own: "", fingerprint: "" }
  if (state !== "copy") {
    const done = readCommonDocument(main, { file, template })
    return { ...base, text: done.text, missing: done.missing, blocked: done.errors, warnings: done.warnings }
  }

  const copy = raw!
  const known = knownSentences(template)
  const lines = splitRuleLines(copy)
  const { drop, items, unclosed, spilled } = classify(copy, known)

  // 값. 지울 줄에서만 읽는다. 남는 줄의 값은 그 줄과 함께 남는다
  const found = new Map<string, Set<string>>()
  const put = (slot: string, value: string) => {
    if (value && !/\{\{[A-Z_]+\}\}/.test(value)) found.set(slot, (found.get(slot) ?? new Set()).add(value))
  }
  for (const index of drop) for (const [slot, value] of Object.entries(matchKnown(lines[index], known) ?? {})) put(slot, value)
  // 칸만 있는 틀의 줄(서버 접속 규칙)은 바로 앞 틀 항목에 맞는 사본 항목의 다음 항목에서만 찾는다
  const templateItems = topItems(template)
  const at = templateItems.findIndex((item) => /^\{\{REMOTE_ACCESS_RULE\}\}$/.test(sentence(item.lines[0])))
  const before = sentence(templateItems[at - 1]?.lines[0] ?? "")
  items.forEach((item, index) => {
    const next = items[index + 1]
    if (!before || sentence(item.lines[0]) !== before || !next || next.name !== null || next.lines.length > 1 || drop.has(next.head)) return
    const value = sentence(next.lines[0])
    put("REMOTE_ACCESS_RULE", value)
    // 설정에 다른 값이 있으면 사본의 문장을 남긴다. 같은 값은 앞선 적용이 중간에 끝나 이미 옮긴 것이다
    if (configured.remote_access === undefined || configured.remote_access === value) drop.add(next.head)
  })

  const blocked: string[] = []
  if (unclosed >= 0) blocked.push(`${unclosed + 1}줄: 코드 블록이 닫히지 않아 어디까지가 예시인지 알 수 없다. 여는 줄과 같은 글자로 같은 길이 이상인 줄을 넣어 닫는다`)
  for (const row of spilled) blocked.push(`${row + 1}줄: 앞 항목의 코드 블록 안에 들여쓰지 않은 줄이 있어 저장소의 글인지 알 수 없다. 앞 코드 블록의 닫는 줄을 바로잡거나, 예시면 들여쓴다`)
  const defaults = valueDefaults(trackedFiles(main))
  const now = slotValues(main, config, configured)
  const values: CommonValues = {}
  const unset: CommonValueName[] = []
  // 원격 접속 규칙은 값이 다르면 위에서 사본의 문장을 남겨 잃지 않는다. 그 밖의 값은 줄째 지워지므로 어느 쪽을 쓸지 정하기 전에는 막는다
  const bare = (value: unknown) => String(value).replace(/^`|`$/g, "")
  for (const name of Object.keys(COMMON_VALUES) as CommonValueName[]) {
    const candidates = [...(found.get(COMMON_VALUES[name]) ?? [])]
    const set = configured[name]
    if (set !== undefined) {
      const others = candidates.filter((value) => bare(value) !== bare(set))
      if (name !== "remote_access" && others.length)
        blocked.push(
          `값 ${name}: 설정의 값(${set})과 사본의 값(${others.join(" / ")})이 다르다. 사본의 값을 쓰려면 orch config set worker.common.${name} "<값>" --repo ${shQuote(main)} 로 설정을 고치고, 설정의 값을 쓰려면 사본의 그 값을 설정과 같게 고친다`,
        )
      continue
    }
    if (candidates.length !== 1) unset.push(name)
    else if (candidates[0] !== defaults[name]) values[name] = candidates[0]
  }
  const same = (slot: string, a: string, b: string) => a === b || (slot === "REPO" && real(a) === real(b))
  for (const slot of ["REPO", "BASE"] as const) {
    for (const value of found.get(slot) ?? []) {
      const mine = value.replace(/^`|`$/g, "")
      const want = now[slot]
      if (typeof want === "string" && !same(slot, mine, want))
        blocked.push(`사본의 ${slot === "REPO" ? "저장소 경로" : "기준 브랜치"}(${mine})가 orch 가 읽은 값(${want})과 다르다. 맞는 쪽으로 고친다`)
    }
  }

  // 이름 문제는 남는 줄만 본다. 줄 번호가 사본과 같도록 지운 줄은 빈 줄로 둔다
  const rest = lines.map((line, index) => (drop.has(index) ? "" : line))
  for (const { no, message } of nameIssues(rest.join("\n")).errors) blocked.push(`${no}줄: ${message}`)

  // 아래에 남는 줄이 없는 틀의 제목은 이미 지웠다. 남는 줄이 있으면 그 제목을 되살린다
  const visible = outsideFences(lines)
  let depth = 7
  for (let index = lines.length - 1; index >= 0; index--) {
    const heading = /^(#{1,6})\s/.exec(visible[index])?.[1].length
    if (!heading) {
      if (rest[index].trim() !== "") depth = 7
      continue
    }
    const below = withoutEmptyHeadings(lines.map((line, row) => (row === index ? line : rest[row])).slice(index))
    if (heading < depth && below[0] === lines[index]) {
      drop.delete(index)
      rest[index] = lines[index]
      depth = heading
    }
  }
  const left = lines.filter((_, index) => !drop.has(index))
  const leftKinds = lineKinds(left)
  const body = left
    .filter((line, index, all) => leftKinds[index] === "code" || line.trim() !== "" || (index > 0 && all[index - 1].trim() !== ""))
    .join("\n")
    .trim()
  const own = body ? `\n${body}\n` : ""
  const slots = slotValues(main, config, { ...configured, ...values })
  const merge = (over: Record<string, null> = {}) => compose({ template, own: `${ownMark()}\n${own}`, values: { ...slots, ...over }, repo: main })
  const composed = merge()

  // 합친 문서에 쓰이는 칸만 막는다. 바꿔 쓴 규칙에만 있던 칸은 정하지 않아도 된다
  const used = (name: CommonValueName) => merge({ [COMMON_VALUES[name]]: null }).missing.some((row) => row.name === name)
  for (const name of unset) {
    if (composed.missing.some((row) => row.name === name) || !used(name)) continue
    const candidates = [...(found.get(COMMON_VALUES[name]) ?? [])]
    const why = candidates.length ? `사본에 후보가 여럿이다(${candidates.join(" / ")})` : "사본에서 값의 자리를 찾지 못했다"
    blocked.push(`값 ${name}: ${why}. 기본값(${defaults[name]})을 쓰려면 그 글을, 아니면 이 저장소의 값을 orch config set worker.common.${name} "<값>" --repo ${shQuote(main)} 로 정한다`)
  }
  const row = (index: number): Row => ({ no: index + 1, text: lines[index] })
  const pick = (test: (index: number) => boolean) => lines.flatMap((line, index) => (line.trim() !== "" && test(index) ? [row(index)] : []))
  const heads = new Set(items.map((item) => sentence(item.lines[0])))
  const fits = (name: string, head: string) => items.some((item) => item.name === name) || heads.has(sentence(head)) || lines.some((line) => sentence(line) === sentence(head))
  return {
    ...base,
    remove: pick((index) => drop.has(index)),
    changed: pick((index) => drop.has(index) && matchKnown(lines[index], known) === null && !found.get("REMOTE_ACCESS_RULE")?.has(sentence(lines[index]))),
    keep: pick((index) => !drop.has(index)),
    values,
    added: templateItems
      .filter((item) => (!Object.hasOwn(CONDITIONAL_RULES, item.name!) || CONDITIONAL_RULES[item.name!](main)) && !fits(item.name!, item.lines[0]) && matchedSlots(item.lines[0], lines) === false)
      .map((item) => ({ no: item.head + 1, text: item.lines[0] })),
    missing: composed.missing,
    blocked: [...blocked, ...missingText(composed.missing)],
    warnings: composed.warnings,
    text: composed.text,
    own,
    fingerprint: createHash("sha256")
      .update(JSON.stringify([realpathSync(file), copy, readMaybe(pathOf("config", main)), template]))
      .digest("hex")
      .slice(0, 16),
  }
}

// 칸이 든 틀의 첫 줄이 사본의 어느 줄과 맞는가
function matchedSlots(head: string, lines: string[]): boolean {
  const text = sentence(head)
  const parts = text.split(/\{\{[A-Z_]+\}\}/)
  if (parts.length === 1 || parts.join("").trim() === "") return parts.length > 1
  const expression = new RegExp(`^${parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+?")}$`)
  return lines.some((line) => expression.test(sentence(line)))
}

// ---- 적용 -------------------------------------------------------------------------------------------------------

function writeConfig(file: string, values: CommonValues): void {
  const before = readMaybe(file)
  const config = (before === null ? {} : JSON.parse(before)) as Record<string, unknown>
  const worker = isObject(config.worker) ? config.worker : {}
  const common = isObject(worker.common) ? worker.common : {}
  const text = `${JSON.stringify({ ...config, worker: { ...worker, common: { ...common, ...values } } }, null, 2)}\n`
  if (before !== null) return atomicWrite(realpathSync(file), text)
  writeFileAtomic(file, text)
}

export type Writes = { config: typeof writeConfig; file: typeof atomicWrite }

// 지문이 맞고 막는 이유가 없을 때만 쓴다. 쓰지 않았으면 backup 이 null 이다. writes 는 테스트가 중간 실패를 만드는 자리다
export function applyMigration(repo: string, confirm: string, opts: { file?: string; writes?: Writes } = {}): { plan: MigrationPlan; backup: string | null; stale: boolean } {
  const main = mainCheckout(repo)
  const writes = opts.writes ?? { config: writeConfig, file: atomicWrite }
  const first = planMigration(main, opts)
  if (first.state !== "copy") return { plan: first, backup: null, stale: false }
  const lockedFile = realpathSync(first.file)
  const config = ensure("config", main)
  return withFileLock(config, () =>
    withFileLock(lockedFile, () => {
      const plan = planMigration(main, opts)
      if (plan.fingerprint !== confirm || realpathSync(plan.file) !== lockedFile) return { plan, backup: null, stale: true }
      if (plan.state !== "copy" || plan.blocked.length) return { plan, backup: null, stale: false }
      // 이름과 내용은 common-rules.schema.ts 가 정의한다
      const saved = stateFile(main, "common-rules", `${new Date().toISOString().replace(/[:.]/g, "-")}-spec-common.md`)
      saved.write((path) => {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, readFileSync(lockedFile), { flag: "wx" })
      })
      const backup = String(saved)
      if (Object.keys(plan.values).length) writes.config(config, plan.values)
      writes.file(lockedFile, `${ownMark(backup)}\n${plan.own}`)
      return { plan, backup, stale: false }
    }),
  )
}

// ---- 출력 -------------------------------------------------------------------------------------------------------

function print(plan: MigrationPlan): void {
  const rows = (label: string, list: Row[]) => list.forEach(({ no, text }) => console.log(`${label} ${no}줄: ${text}`))
  rows("MIGRATE-REMOVE", plan.remove)
  rows("MIGRATE-CHANGED", plan.changed)
  rows("MIGRATE-KEEP", plan.keep)
  for (const [name, value] of Object.entries(plan.values)) console.log(`MIGRATE-VALUE worker.common.${name} ${JSON.stringify(value)}`)
  for (const { text } of plan.added) console.log(`MIGRATE-NEW ${text}`)
  for (const { name } of plan.missing) console.log(`MIGRATE-MISSING ${name}`)
  for (const warning of plan.warnings) console.log(`MIGRATE-WARN ${warning}`)
  if (plan.text) console.log(`---- 합친 문서 ----\n${plan.text}---- 합친 문서 끝 ----`)
  for (const reason of plan.blocked) console.log(`MIGRATE-BLOCKED ${reason}`)
}

export function main(argv: string[]): number {
  let values
  try {
    const options = { repo: { type: "string" }, file: { type: "string" }, apply: { type: "boolean" }, confirm: { type: "string" }, help: { type: "boolean", short: "h" } } as const
    values = parseArgs({ args: expandArgs(argv, options), options }).values
    if (values.confirm !== undefined && !values.apply) throw new Error("--confirm 은 --apply 와 함께 쓴다")
  } catch (e) {
    process.stderr.write(`${USAGE}\ncommon-migrate: ${(e as Error).message}\n`)
    return 2
  }
  if (values.help) {
    console.log(renderHelp(HELP))
    return 0
  }
  const repo = mainCheckout(resolve(values.repo ?? process.cwd()))
  if (!requireMigrated(repo, "common-migrate", null)) return 2
  try {
    const file = values.file === undefined ? undefined : resolve(values.file)
    const opts = { file }
    const result = values.apply ? applyMigration(repo, values.confirm ?? "", opts) : { plan: planMigration(repo, opts), backup: null, stale: false }
    const { plan, backup } = result
    const at = `--repo ${shQuote(repo)}`
    print(plan)
    if (plan.state !== "copy") {
      console.log(`MIGRATE-UNCHANGED ${plan.file}: ${plan.state === "own" ? "이미 정리했다" : "저장소 파일이 없어 정리할 사본이 없다"}`)
      return plan.blocked.length ? 1 : 0
    }
    if (backup) {
      console.log(`MIGRATE-APPLIED ${plan.file}`)
      console.log(`원본을 보관했다: ${backup}`)
      console.log("되돌릴 때는 아래를 차례로 실행한 뒤 스킬을 이전 버전으로 내린다.")
      console.log(`  orch config unset worker.common ${at}`)
      console.log(`  cp ${shQuote(backup)} ${shQuote(plan.file)}`)
      return 0
    }
    console.log(`MIGRATE-FINGERPRINT ${plan.fingerprint}`)
    if (result.stale) console.log(`MIGRATE-STALE 지문이 없거나 맞지 않아 아무것도 쓰지 않았다. 위 새 미리보기를 확인한다`)
    if (plan.blocked.length) console.log("위 MIGRATE-BLOCKED 를 풀어야 적용할 수 있다")
    else console.log(`남길 줄을 확인했으면 적용한다: orch spec common-migrate ${at}${file ? ` --file ${shQuote(file)}` : ""} --apply --confirm ${plan.fingerprint}`)
    console.log(`MIGRATE-PREVIEW ${plan.file}`)
    return result.stale || plan.blocked.length ? 1 : 0
  } catch (e) {
    process.stderr.write(`common-migrate: ${(e as Error).message}\n`)
    return 2
  }
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2))
