// 팀 저장소로 내보내는 공용 스킬의 파일에 이 저장소의 개인 도구 이름이 들어오지 못하게 하는 규칙이다.
// 팀 사본은 그 이름을 뺀 문구로 고쳐 두었으므로, 원본에 이름이 남으면 다시 내보낼 때 되살아난다.
// 저장소 전체 검사는 exported-neutral-wording.spec.ts, 커밋 전 검사는 githooks/pre-commit.ts 가 이 모듈을 쓴다.
// 대상은 내보내는 모든 파일이다(SKILL.md, references, README, scripts, tests). 내보내지 않는 파일은 excluded() 가 정한다.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { sharedSkills } from "./export-lists.ts"
import { excluded } from "./team-skill-content.ts"
import { SKILL_ROOTS } from "../lib/skill_paths.ts"

export const EXPORT_LIST = "scripts/team-export/export-to-team.ts"

// 이름이 하이픈을 갖거나 이 저장소에만 있는 낱말이면 어디서든 막는다. report, refactor 처럼 평범한 낱말은 백틱으로 감싼 스킬 이름만 막는다
const ANYWHERE = new Set(["orch"])

export type Pattern = { name: string; pattern: RegExp }

// 막을 스킬 이름은 root 의 폴더에서 모은다. paths 를 주면 그 저장소 상대 파일 경로(내보낼 커밋의 파일 목록)에 있는 스킬 이름도 더한다
export function forbiddenPatterns(root: string, shared: string[], paths: string[] = []): Pattern[] {
  const names = new Set<string>(["fos-skills"])
  for (const skillRoot of SKILL_ROOTS) {
    const base = join(root, skillRoot)
    if (!existsSync(base)) continue
    for (const name of readdirSync(base)) {
      if (!shared.includes(name) && statSync(join(base, name)).isDirectory()) names.add(name)
    }
  }
  for (const path of paths) {
    const [skillRoot, name, ...rest] = path.split("/")
    if (rest.length > 0 && SKILL_ROOTS.some((r) => r === skillRoot) && !shared.includes(name)) names.add(name)
  }
  return [...names]
    .map((name) => {
      const anywhere = name.includes("-") || ANYWHERE.has(name)
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      const edge = name.includes("-") ? "[\\w-]" : "\\w"
      return { name, pattern: new RegExp(anywhere ? `(?<!${edge})${escaped}(?!${edge})` : `\`${escaped}\``) }
    })
    .concat([
      { name: ".orch", pattern: /\.orch\b/ },
      { name: "CLAUDE_PLUGIN_ROOT", pattern: /\bCLAUDE_PLUGIN_ROOT\b/ },
    ])
}

// 글 한 파일의 `<label>:<줄>: <이름>`. NUL 이 든 이진 파일은 보지 않는다
export function textViolations(label: string, buffer: Buffer, patterns: Pattern[]): string[] {
  if (buffer.includes(0)) return []
  const found: string[] = []
  buffer
    .toString("utf8")
    .split("\n")
    .forEach((line, index) => {
      for (const { name, pattern } of patterns) if (pattern.test(line)) found.push(`${label}:${index + 1}: ${name}`)
    })
  return found
}

// 내보내는 스킬 이름과 그 폴더(`skills/<이름>` 같은 저장소 상대 경로). 목록 파일이 없거나 읽지 못하면 던진다.
// listText 를 주면 목록 파일 대신 그 글을 읽는다(커밋 훅이 스테이징된 목록을 준다)
export function exportedList(root: string, listText?: string): { shared: string[]; folders: string[] } {
  const shared = sharedSkills(listText ?? readFileSync(join(root, EXPORT_LIST), "utf8"))
  if (!shared) throw new Error(`${EXPORT_LIST} 에서 SHARED_SKILLS 를 찾지 못했다`)
  const folders = shared.map((name) => {
    const found = SKILL_ROOTS.map((r) => `${r}/${name}`).find((p) => existsSync(join(root, p)))
    if (!found) throw new Error(`내보내는 스킬 폴더가 없다: ${name}`)
    return found
  })
  return { shared, folders }
}

// 저장소 상대 경로가 내보내는 파일이면 그 스킬 폴더 안의 상대 경로, 아니면 null
export function exportedRel(path: string, folders: string[]): string | null {
  const folder = folders.find((f) => path.startsWith(`${f}/`))
  if (!folder) return null
  const rel = path.slice(folder.length + 1)
  return excluded(rel) || rel.split("/").includes("node_modules") ? null : rel
}
