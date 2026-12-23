// 옛 배치로 꾸민 임시 저장소를 새 배치로 바꾸고, 새 배치의 결과를 옛 이름으로 되돌려 두 배치의 결과를 비교하게 한다.
// 제품의 옮기는 코드가 아니다. 테스트가 만든 폴더만 바꾸고 잠금과 진행 기록을 보지 않는다.
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { folderOf, MARKER_TEXT, STATE_FOLDERS } from "../../scripts/lib/state-layout.ts"

const FOLDERS = [...Object.keys(STATE_FOLDERS), "unknown"]
const STORE_PATH = new RegExp(`(?<![\\w-])store/(?:${FOLDERS.join("|")})(?=/|$|[^\\w-])`, "g")

// root 는 orch 루트(.orch)다. 상태가 없으면 빈 새 배치를 만든다
export function toNewLayout(root: string): void {
  const old = join(root, "state")
  mkdirSync(join(root, "store"), { recursive: true })
  if (existsSync(old)) {
    if (!lstatSync(old).isDirectory()) throw new Error(`이미 새 배치다: ${root}`)
    for (const name of readdirSync(old)) {
      const folder = folderOf(name) ?? "unknown"
      // gh 폴더의 이름은 gh 하나고 그 안의 경로를 그대로 둔다
      const target = folder === "gh" ? join(root, "store", name) : join(root, "store", folder, name)
      mkdirSync(join(target, ".."), { recursive: true })
      renameSync(join(old, name), target)
    }
    rmdirSync(old)
  }
  writeFileSync(old, MARKER_TEXT)
}

// 글에 든 새 배치의 경로를 옛 이름으로 바꾼다. `store/board/approvals.json` 은 `state/approvals.json` 이 된다
export function asOldNames(text: string): string {
  return text.replace(STORE_PATH, (found) => (found === "store/gh" ? "state/gh" : "state"))
}
