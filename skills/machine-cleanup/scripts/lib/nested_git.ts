// 폴더를 통째로 지우기 전에 안쪽에 다른 git 저장소가 있는지 본다. 읽기 전용이다.

import { readdirSync } from "node:fs"
import { osJoin } from "../pylike.ts"

// top 안을 끝까지 훑어 `.git` 폴더나 파일, bare 저장소가 있으면 지우면 안 되는 이유를 돌려준다. 읽지 못한 하위 폴더가 있어도 이유가 된다. 없으면 null.
// 링크는 따라가지 않는다. ownGit 이면 top 바로 아래의 `.git`(워크트리 자신의 것)은 넘긴다. onFile 은 폴더가 아닌 항목마다 부른다
export function nestedGitProblem(top: string, options: { ownGit?: boolean; onFile?: (dir: string, name: string) => void } = {}): string | null {
  const visit = (dir: string): string | null => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return `하위 폴더를 읽지 못함: ${dir}`
    }
    // bare 저장소는 `.git` 없이 이 셋을 폴더 바로 아래에 둔다. 링크일 수도 있어 objects 와 refs 의 종류는 가리지 않는다
    const names = new Set(entries.map((e) => e.name))
    if (names.has("objects") && names.has("refs") && entries.some((e) => e.name === "HEAD" && !e.isDirectory())) return `다른 git 저장소가 들어 있다: ${dir}`
    for (const entry of entries) {
      const path = osJoin(dir, entry.name)
      if (entry.name.toLowerCase() === ".git") {
        if (options.ownGit && dir === top) continue
        return `다른 git 저장소가 들어 있다: ${path}`
      }
      if (entry.isDirectory()) {
        const why = visit(path)
        if (why) return why
      } else options.onFile?.(dir, entry.name)
    }
    return null
  }
  return visit(top)
}
