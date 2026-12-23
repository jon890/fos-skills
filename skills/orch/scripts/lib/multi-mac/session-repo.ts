// 폴더가 속한 저장소의 식별자다. 세션 시작 훅이 적고(hooks/multi-mac-env.ts), 그 폴더가 지워진 뒤 orca 래퍼가 대조한다.
// 값은 공용 git 폴더의 실경로라 한 저장소의 워크트리는 모두 같다. 저장소 밖이거나 읽지 못하면 null 이다.
// 훅과 래퍼는 호출마다 돌므로 git 을 띄우지 않고 `.git` 만 읽는다

import { readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

export function repoIdOf(folder: string): string | null {
  try {
    for (let dir = realpathSync(folder); ; dir = dirname(dir)) {
      const mark = join(dir, ".git")
      const stat = statSync(mark, { throwIfNoEntry: false })
      if (stat?.isDirectory()) return realpathSync(mark)
      if (stat) {
        const target = /^gitdir: (.+)$/m.exec(readFileSync(mark, "utf8"))?.[1]
        return target ? realpathSync(resolve(dir, target.trim()).replace(/\/worktrees\/[^/]+$/, "")) : null
      }
      if (dir === dirname(dir)) return null
    }
  } catch {
    return null
  }
}
