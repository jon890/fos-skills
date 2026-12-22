// 설정 참고 파일(<orch 루트>/config.reference.jsonc)을 만들고 바꾼다. 설정 검사표(core/config-schema.ts)의 활성 키만 쓴다.
// 저장소의 실제 값은 쓰지 않는다. 기본값이 값이면 그 값을, 없음이나 계산되는 기본값이면 키를 주석으로 둔다.
//
// 갱신(refreshReference) 차례. 설정 파일 잠금(config.json.lock) 안에서 한다
//   1. orch 루트가 없으면 create 일 때만 만든다(ensure 가 .git/info/exclude 에 루트를 더한다). 아니면 no-root 로 끝낸다
//   2. 같은 이름의 파일에 표지가 없으면 사용자 파일로 보고 보존한다(kept-user). Git 이 추적하면 보존한다(kept-tracked)
//   3. 표지의 지문이 지금 번들과 같으면 쓰지 않는다(unchanged)
//   4. 임시 파일을 다 쓴 뒤 이름을 바꿔 교체한다(written). 실패하면 이전 파일이 그대로 남고 호출한 쪽이 이유를 알린다
//   보존과 실패는 지문과 함께 state/config-reference.json 에 남겨 진입점이 같은 지문으로 생성기를 거듭 띄우지 않게 한다
// 지문과 표지는 lib/config-reference-stamp.ts 가 정한다. 그 모듈은 zod 없이 진입점에서 돈다.
import { CONFIG_DETAILS } from "../../core/config-details.ts"
import { randomUUID } from "node:crypto"
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { activeKeys, KEYS, problems } from "../../core/config-schema.ts"
import type { DefaultInfo, KeyDoc } from "../../core/config-schema.ts"
import { REMOVED_CONFIG_KEYS, SECTIONS } from "../../core/config.ts"
import type { Section } from "../../core/config.ts"
import { isObject } from "../../core/json.ts"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { atomicWrite } from "../fs.ts"
import { git, mainCheckout } from "../git.ts"
import { ensure, ensureIgnored, orchDir, pathOf } from "../paths.ts"
import { markHeld, readStamp, referenceStamp, stampLine } from "../config-reference-stamp.ts"

export type RefreshStatus = "no-root" | "kept-user" | "kept-tracked" | "unchanged" | "written"

export function defaultText(info: DefaultInfo): string {
  if (info.kind === "value") return JSON.stringify(info.value)
  return `${info.kind === "none" ? "없음" : "계산"}(${info.note})`
}

function keyLines(key: string, keyDoc: KeyDoc, comma: boolean): string[] {
  const lines = [`    // ${keyDoc.text}`]
  for (const [field, info] of Object.entries(keyDoc.fields ?? {})) lines.push(`    //   ${field}: ${info.text}. 기본값 ${defaultText(info.default)}`)
  if (keyDoc.default.kind === "value") lines.push(`    ${JSON.stringify(key)}: ${JSON.stringify(keyDoc.default.value)}${comma ? "," : ""}`)
  else lines.push(`    // ${JSON.stringify(key)}: 기본값 ${defaultText(keyDoc.default)}`)
  return lines
}

export function renderReference(stamp: { stamp: string; version: string }): string {
  const keys = activeKeys()
  const lines = [
    stampLine(stamp),
    "// orch 설정 참고 파일이다. orch 가 설치된 플러그인의 기본값으로 만들고 갱신하므로 고치지 않는다.",
    "// 실제 설정(config.json)에는 기본값을 바꿀 키만 둔다. 값은 orch config set 으로 바꾸고, 지금 값과 출처는 orch config show --all 로 본다.",
    "// 주석으로 둔 키는 기본값이 없거나(없음) 저장소와 실행 환경에 따라 정해진다(계산).",
    "{",
  ]
  const sections = SECTIONS.filter((section) => keys.some((entry) => entry.section === section))
  sections.forEach((section, i) => {
    const rows = keys.filter((entry) => entry.section === section)
    lines.push(`  ${JSON.stringify(section)}: {`)
    rows.forEach((row, j) => {
      const later = rows.slice(j + 1).some((next) => next.doc.default.kind === "value")
      lines.push(...keyLines(row.key, row.doc, later))
    })
    lines.push(`  }${i < sections.length - 1 ? "," : ""}`)
  })
  lines.push("}", "")
  return lines.join("\n")
}

// JSONC 의 줄 주석을 지우고 JSON 으로 읽는다. 문자열 안의 // 는 남긴다. 테스트와 init 이 쓴다
export function parseReference(text: string): unknown {
  const stripped = text.split("\n").map((line) => {
    let quoted = false
    for (let i = 0; i < line.length; i++) {
      const c = line[i]
      if (c === "\\" && quoted) i++
      else if (c === '"') quoted = !quoted
      else if (!quoted && c === "/" && line[i + 1] === "/") return line.slice(0, i)
    }
    return line
  })
  return JSON.parse(stripped.join("\n"))
}

function tracked(repo: string, file: string): boolean {
  const top = mainCheckout(repo)
  return git(top, ["ls-files", "--error-unmatch", "--", file]).code === 0
}

function replace(file: string, text: string, rename: typeof renameSync): void {
  if (existsSync(file)) return atomicWrite(file, text, rename)
  const temporary = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, text, { flag: "wx" })
    rename(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function refreshReference(repo: string, opts: { scriptsDir: string; create?: boolean; rename?: typeof renameSync }): { status: RefreshStatus; file: string } {
  const file = pathOf("reference", repo)
  if (!existsSync(orchDir(repo))) {
    if (!opts.create) return { status: "no-root", file }
    ensure("config", repo)
  }
  return withFileLock(pathOf("config", repo), () => {
    const found = readStamp(file)
    if (found.kind === "foreign") return { status: "kept-user" as const, file }
    const stamp = referenceStamp(opts.scriptsDir)
    if (tracked(repo, file)) {
      markHeld(repo, stamp.stamp, "kept")
      return { status: "kept-tracked" as const, file }
    }
    if (found.kind === "ours" && found.stamp === stamp.stamp) return { status: "unchanged" as const, file }
    ensureIgnored(repo)
    try {
      replace(file, renderReference(stamp), opts.rename ?? renameSync)
    } catch (e) {
      markHeld(repo, stamp.stamp, "failed")
      throw e
    }
    markHeld(repo, stamp.stamp, null)
    return { status: "written" as const, file }
  })
}

// 보존한 파일을 알리는 한 줄. 갱신하지 않은 이유와 할 일이다
export function keptMessage(status: RefreshStatus, file: string): string | null {
  if (status === "kept-user") return `orch: ${file} 는 orch 가 만든 참고 파일이 아니라 보존한다. 지우면 다음 orch 실행이 참고 파일을 만든다`
  if (status === "kept-tracked") return `orch: ${file} 를 Git 이 추적해 갱신하지 않는다. git rm --cached 로 추적을 풀면 다음 orch 실행이 갱신한다`
  return null
}

// ---- orch config show --all 의 행 -------------------------------------------------------------------------------
//
// 절마다 검사표의 선언 순서로 키를 보인다. 옛 설정은 값이 있을 때만 행이 되고, 모르는 키와 지운 키도 값이 있으면 행이 된다.
// 재정의 여부는 JSON 키가 있는지로 정한다. 기본값과 같은 값도 재정의다. 생략은 `(생략)`, 명시한 null 은 `null` 뒤에 그 키의 null 뜻(nullNote)을 붙인다.
// 키별 검사에서 틀린 값은 현재 값 뒤에 이유를 붙인다.
export type ShowRow = { key: string; current: string; default: string; override: string; text: string }

function fieldDefaults(keyDoc: KeyDoc): string {
  const pairs = Object.entries(keyDoc.fields ?? {})
    .filter(([, info]) => info.default.kind === "value")
    .map(([name, info]) => `${name} ${defaultText(info.default)}`)
  return pairs.length ? `. 하위 키 기본값: ${pairs.join(", ")}` : ""
}

// 절이나 키를 고른 조회에 덧붙이는 긴 설명. 전체 표는 짧게 둔다
function longText(section: Section, key: string, keyDoc: KeyDoc): string {
  const detail = CONFIG_DETAILS[`${section}.${key}`]
  const fields = Object.entries(keyDoc.fields ?? {}).map(([name, info]) => `${name}: ${info.text}(기본값 ${defaultText(info.default)})`)
  return [keyDoc.text, detail, fields.length ? `하위 키. ${fields.join(" / ")}` : ""].filter(Boolean).join(". ")
}

export function showAllRows(raw: unknown, only?: Section, onlyKey?: string): ShowRow[] {
  const config = isObject(raw) ? raw : {}
  const found = problems(raw)
  const rows: ShowRow[] = []
  for (const section of SECTIONS) {
    if (only !== undefined && section !== only) continue
    const body = isObject(config[section]) ? config[section] : {}
    const has = (key: string) => Object.hasOwn(body, key)
    const reason = (key: string) => {
      const path = `${section}.${key}`
      const own = found.filter((problem) => problem.kind === "value" && (problem.path === path || problem.path.startsWith(`${path}.`) || problem.path.startsWith(`${path}[`)))
      return own.length ? ` (잘못된 값: ${own.map((problem) => problem.reason).join("; ")})` : ""
    }
    for (const [key, check] of Object.entries(KEYS[section])) {
      if (onlyKey !== undefined && key !== onlyKey) continue
      const keyDoc = check.doc
      const legacy = keyDoc.status === "legacy"
      if (legacy && !has(key) && onlyKey === undefined) continue
      rows.push({
        key: `${section}.${key}`,
        current: has(key) ? `${JSON.stringify(body[key])}${body[key] === null && keyDoc.nullNote ? ` (${keyDoc.nullNote})` : ""}${reason(key)}` : "(생략)",
        default: legacy ? "-" : defaultText(keyDoc.default),
        override: has(key) ? (legacy ? "옛 설정" : "재정의") : "-",
        text: legacy ? keyDoc.text : only === undefined ? `${keyDoc.text}${fieldDefaults(keyDoc)}` : longText(section, key, keyDoc),
      })
    }
    for (const key of Object.keys(body)) {
      if (Object.hasOwn(KEYS[section], key) || (onlyKey !== undefined && key !== onlyKey)) continue
      const removed = REMOVED_CONFIG_KEYS.find((entry) => entry.section === section && entry.key === key)
      rows.push({
        key: `${section}.${key}`,
        current: JSON.stringify(body[key]),
        default: "-",
        override: removed ? "옛 설정" : "모르는 키",
        text: removed
          ? `orch 5.2.0 에서 지운 설정이다. orch doctor migrate-hooks --apply 로 ${removed.event} 핸들러에 옮긴다`
          : "orch 가 모르는 키다. 오타면 이름을 고치고, 아니면 orch config unset 으로 지운다",
      })
    }
  }
  return rows
}

export function showAllTable(rows: ShowRow[]): string {
  const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ")
  const lines = ["| 설정 키 | 현재 값 | 기본값 | 재정의 여부 | 설명 |", "| --- | --- | --- | --- | --- |"]
  for (const row of rows) lines.push(`| ${[row.key, row.current, row.default, row.override, row.text].map(cell).join(" | ")} |`)
  return `${lines.join("\n")}\n`
}
