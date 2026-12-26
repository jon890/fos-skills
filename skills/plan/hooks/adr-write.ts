#!/usr/bin/env node
// 방금 쓰거나 고친 ADR 에 남길 조건과 형식 위반을 알리는 PostToolUse 훅이다. 편집을 막지 않는다.
//
// 루트 .claude/plan-overlay.md 에 `ADR 작성 안내` 를 한다로 적은 저장소에서만 일한다(사용자 결정 2026-12-26).
// 값의 뜻과 형식은 references/monorepo.md 의 「오버레이가 지정하는 경로 값」 이 소유한다.
//
// 입력: 표준 입력의 훅 JSON. tool_input.file_path(없으면 tool_response.filePath)와 session_id 를 읽는다
// 출력: 알릴 것이 있을 때만 hookSpecificOutput.additionalContext 를 담은 JSON 한 줄
//   - 남길 조건: 기준 브랜치에 없던 현행 ADR 일 때. 글은 technical-design 의 adr-rules.md 「남길 조건」 절을 그대로 읽는다.
//     같은 세션에서 같은 파일에는 한 번만 보인다. 보였다는 표시는 임시 폴더의 빈 파일이다
//   - 형식 위반과 경고: adr-docs.ts 의 check 와 doc-forms.ts 가 낸 것 가운데 그 파일의 것. 새 규칙을 여기에 만들지 않는다
// 종료 코드: 늘 0 이다. 입력이나 저장소를 읽지 못하거나 검사기를 부르지 못하면 아무것도 내지 않는다
//
// 편집마다 도는 훅이라 파일 이름, 오버레이, ADR 폴더 순서로 보고 아니면 바로 끝낸다.
// 검사기(adr-docs.ts)는 켠 저장소의 ADR 일 때만 읽는다. 그래서 위쪽 import 에 검사기나 그것을 부르는 파일을 더하지 않는다.

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative, sep } from "node:path"
import { inAdrDirs, parseAdrName, WRITE_GUIDE_ROW, writeGuideOn } from "../scripts/adr-paths.ts"
import { isMain } from "../scripts/kit/is-main.ts"

const OVERLAY = ".claude/plan-overlay.md"
const RULES = join(import.meta.dirname, "..", "..", "technical-design", "references", "adr-rules.md")
const MAX_LINES = 20

export type HookOptions = {
  // 남길 조건을 읽을 문서
  rules?: string
  // 보였다는 표시를 두는 폴더
  shownDir?: string
}

type Target = { root: string; path: string; overlay: string; session: string }

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
}

// 검사기를 읽지 않고 가릴 수 있는 만큼 가린다. 볼 ADR 이 아니면 null 이다
function targetOf(input: string): Target | null {
  const payload = record(JSON.parse(input))
  const given = record(payload.tool_input).file_path ?? record(payload.tool_response).filePath
  if (typeof given !== "string" || !parseAdrName(basename(given))) return null
  const file = realpathSync(given)
  let root = dirname(file)
  while (!existsSync(join(root, ".git"))) {
    if (dirname(root) === root) return null
    root = dirname(root)
  }
  if (!existsSync(join(root, OVERLAY))) return null
  const overlay = readFileSync(join(root, OVERLAY), "utf8")
  if (!overlay.includes(WRITE_GUIDE_ROW)) return null
  const session = typeof payload.session_id === "string" ? payload.session_id : ""
  return { root, path: relative(root, file).split(sep).join("/"), overlay, session }
}

// 이 세션에서 이 파일에 처음이면 표시를 남기고 true 다. 표시를 남기지 못하면 다시 보이는 쪽을 고른다
async function firstTime(dir: string, target: Target): Promise<boolean> {
  if (!target.session) return true
  const { createHash } = await import("node:crypto")
  const name = createHash("sha256").update(`${target.session}\0${target.root}\0${target.path}`).digest("hex")
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, name), "", { flag: "wx" })
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "EEXIST"
  }
}

// 「남길 조건」 절의 본문. 링크는 규칙 문서 기준 경로라 글만 남긴다. 절이 없으면 null 이다
export async function keepSection(rules: string): Promise<string | null> {
  const { replaceLinks } = await import("../scripts/markdown-text.ts")
  const lines = readFileSync(rules, "utf8").split(/\r?\n/)
  const start = lines.indexOf("## 남길 조건")
  if (start < 0) return null
  const end = lines.findIndex((line, i) => i > start && line.startsWith("## "))
  const body = lines.slice(start + 1, end < 0 ? undefined : end)
  return body
    .map((line) => replaceLinks(line, (link) => link.text))
    .join("\n")
    .trim()
}

async function guideFor(target: Target, place: string | null, options: HookOptions): Promise<string | null> {
  const rules = options.rules ?? RULES
  const section = existsSync(rules) ? await keepSection(rules) : null
  if (!section || !(await firstTime(options.shownDir ?? join(tmpdir(), "fos-skills-adr-write"), target))) return null
  return [
    `새 ADR 작성 안내: ${target.path} 는 기준 브랜치에 없던 ADR 이다. 편집은 막지 않았다. 아래 조건을 채우지 않으면 ADR 로 남기지 않고 표가 정한 자리에 적는다.`,
    ...(place ? [`이 저장소의 도메인 규칙 자리: ${place}. 업무 규칙과 제품, 화면, 운영 정책은 표나 검사 줄이 말하는 자리보다 여기에 먼저 적는다.`] : []),
    "",
    section,
  ].join("\n")
}

// 모델에게 보일 글. 볼 ADR 이 아니거나 알릴 것이 없으면 null 이다
export async function adrWriteContext(input: string, options: HookOptions = {}): Promise<string | null> {
  const target = targetOf(input)
  if (!target) return null
  const { cell, codes } = await import("../scripts/overlay_values.ts")
  if (writeGuideOn(cell(target.overlay, WRITE_GUIDE_ROW)) !== true) return null
  const dirs = cell(target.overlay, "ADR 폴더")
  if (!inAdrDirs(target.path, dirs ? codes(dirs) : ["docs/adr"])) return null

  const { checkWrittenAdr } = await import("../scripts/adr-docs.ts")
  const found = checkWrittenAdr(target.root, target.path)
  if (!found) return null
  const parts: string[] = []
  const guide = found.isNew ? await guideFor(target, cell(target.overlay, "도메인 규칙 자리") || null, options) : null
  if (guide) parts.push(guide)
  if (found.lines.length) {
    const more = found.lines.length - MAX_LINES
    parts.push(
      ["ADR 검사: 방금 고친 파일에서 찾았다. 위반은 넘기기 전에 고치고, 경고는 문맥을 보고 판단한다.", ...found.lines.slice(0, MAX_LINES), ...(more > 0 ? [`그 밖에 ${more}건이 더 있다.`] : [])].join(
        "\n",
      ),
    )
  }
  return parts.length ? parts.join("\n\n") : null
}

// 훅의 표준 출력. 어떤 오류도 편집에 알리지 않는다
export async function runHook(input: string, options: HookOptions = {}): Promise<string> {
  try {
    const context = await adrWriteContext(input, options)
    return context ? `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context } })}\n` : ""
  } catch {
    return ""
  }
}

if (isMain(import.meta.url, import.meta.main)) {
  let input = ""
  try {
    input = readFileSync(0, "utf8")
  } catch {
    // 입력이 없으면 볼 파일도 없다
  }
  process.stdout.write(await runHook(input))
}
