// 폴더가 속한 저장소의 orch 설정 파일을 찾는다. Bash 명령마다 도는 사전 확인도 부르므로 git 을 띄우지 않고 `.git` 만 읽는다.
// 쓰는 곳: hooks/block-unqueued-heavy.ts(heavy 절), hooks/lib/approval-config.ts(approval 절)

import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { repoIdOf } from "../../scripts/lib/multi-mac/session-repo.ts"
import { workFolderName } from "../../scripts/lib/work-folder.ts"

export const expandHome = (path: string) => (path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path)

// dir 가 속한 저장소의 주 checkout 과 설정 파일. 저장소가 아니면 null 이다
export function configOf(dir: string): { root: string; file: string } | null {
  const common = repoIdOf(dir)
  if (common === null || basename(common) !== ".git") return null
  const root = dirname(common)
  const configured = process.env.ORCH_DIR
  const orch = configured ? resolve(root, expandHome(configured)) : join(root, workFolderName())
  const rel = relative(root, orch)
  // 다른 저장소를 맡은 worker 의 ORCH_DIR 이 이 저장소의 설정을 바꾸지 않게 한다
  const inside = rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)
  return { root, file: join(inside ? orch : join(root, workFolderName()), "config.json") }
}
