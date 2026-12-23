// 머지된 설계 PR 의 「PR 나눔」 표를 머지 커밋에서 읽는다. 보드 맞추기, PR 마무리, 다른 세션 PR 연결이 함께 쓴다.
// 계약은 docs/features/board/board-feature-pr-rows/design.md 의 「머지 반영」 이 소유한다.
//   - 표는 작업 폴더가 아니라 머지 커밋의 문서에서 읽는다. 세 경로가 같은 PR 에서 같은 표를 얻는다
//   - 설계 문서(<기능>/design.md)가 없으면 스펙(<기능>/spec.md)의 `## 기술 설계` 절 아래 `### PR 나눔` 을 읽는다
//   - 결과: valid(표의 줄), absent(정상으로 읽었는데 표가 없다), invalid(표가 깨졌다), unreadable(머지 커밋이나 문서를 읽지 못했다)
// 표를 적용한 설계 커밋보다 옛 커밋인지는 designNewer 가 기준 브랜치의 머지 순서로 본다

import { cellsOf, sections } from "../../../../../modules/kit/markdown-tables.ts"
import { parseDesignPrRows, type DesignPrRow } from "../../../../../modules/kit/design-pr-rows.ts"
import { github, jsonResult } from "../github/port.ts"
import { git } from "../git.ts"

export type DesignTable =
  | { kind: "valid"; commit: string; rows: DesignPrRow[] }
  | { kind: "absent"; commit: string }
  | { kind: "invalid"; commit: string; problems: string[] }
  | { kind: "unreadable"; reason: string }

const REQ_ID = /^REQ[1-9]\d*$/

// 스펙의 요구사항 ID
export function requirementIds(spec: string): Set<string> {
  const ids = new Set<string>()
  for (const line of (sections(spec).get("요구사항과 인수 조건") ?? "").split("\n")) {
    if (!line.trimStart().startsWith("|")) continue
    const id = cellsOf(line)[0] ?? ""
    if (REQ_ID.test(id)) ids.add(id)
  }
  return ids
}

// 문서 글에서 표를 읽는다. design 이 null 이면 스펙에 내장된 설계를 본다
export function tableOfDocs(design: string | null, spec: string | null): { kind: "valid"; rows: DesignPrRow[] } | { kind: "absent" } | { kind: "invalid"; problems: string[] } {
  const inline = design === null ? (sections(spec ?? "").get("기술 설계") ?? "").replace(/(?<![^\n])### /g, "## ") : null
  const section = sections(design ?? inline ?? "").get("PR 나눔")
  return parseDesignPrRows(section, requirementIds(spec ?? ""))
}

// 그 커밋의 파일 글. 파일이 없으면 null, 커밋을 읽지 못하면 undefined 다
function fileAt(repo: string, commit: string, file: string): string | null | undefined {
  const shown = git(repo, ["show", `${commit}:${file}`])
  if (shown.code === 0) return shown.stdout
  return git(repo, ["cat-file", "-e", `${commit}^{commit}`]).code === 0 ? null : undefined
}

// known 은 부르는 쪽이 이미 아는 머지 커밋이다. 주면 gh 를 부르지 않는다
export function designTable(repo: string, pr: string, feature: string, known?: string): DesignTable {
  let commit = known
  if (!commit) {
    const view = jsonResult<{ mergeCommit?: { oid?: string } | null }>(github().pulls.viewJson(pr, "mergeCommit", { cwd: repo }))
    if (!view.ok) return { kind: "unreadable", reason: `PR #${pr} 의 머지 커밋을 조회하지 못했다` }
    commit = view.data.mergeCommit?.oid
  }
  if (!commit) return { kind: "unreadable", reason: `PR #${pr} 에 머지 커밋이 없다` }
  const folder = feature.replace(/\/+$/, "")
  let design = fileAt(repo, commit, `${folder}/design.md`)
  if (design === undefined) {
    // 아직 받지 않은 머지 커밋이면 받아서 한 번 더 읽는다
    git(repo, ["fetch", "--quiet", "origin", commit])
    design = fileAt(repo, commit, `${folder}/design.md`)
  }
  if (design === undefined) return { kind: "unreadable", reason: `PR #${pr} 의 머지 커밋 ${commit.slice(0, 8)} 을 읽지 못했다` }
  const spec = fileAt(repo, commit, `${folder}/spec.md`)
  if (spec === undefined) return { kind: "unreadable", reason: `PR #${pr} 의 머지 커밋 ${commit.slice(0, 8)} 에서 스펙을 읽지 못했다` }
  const table = tableOfDocs(design, spec)
  return { ...table, commit }
}

// commit 이 이미 적용한 설계 커밋(applied)보다 기준 브랜치에서 뒤인가. 적용한 것이 없으면 true, 같은 커밋이거나 순서를 확인하지 못하면 false 다
export function designNewer(repo: string, applied: unknown, commit: string): boolean {
  if (typeof applied !== "string" || !applied) return true
  if (applied === commit) return false
  return git(repo, ["merge-base", "--is-ancestor", applied, commit]).code === 0
}
