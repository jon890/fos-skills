// 작업 폴더를 옮긴 저장소를 임시 폴더에 만든다. 옮기는 명령은 다음 PR 이 만들므로 그 결과의 파일만 흉내 낸다.
// 설계: docs/features/orch/foreman-folder/design.md 「이동 단계」의 3, 4
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { FOLDER_MARKER_TEXT } from "../../scripts/lib/folder-place.ts"
import { FOLDER_MARK, NEW_FOLDER, OLD_FOLDER } from "../../scripts/lib/work-folder.ts"

export function moveFolder(repo: string): void {
  const [old, fresh] = [join(repo, OLD_FOLDER), join(repo, NEW_FOLDER)]
  if (existsSync(old)) renameSync(old, fresh)
  mkdirSync(dirname(join(fresh, FOLDER_MARK)), { recursive: true })
  writeFileSync(join(fresh, FOLDER_MARK), "{}\n")
  writeFileSync(old, FOLDER_MARKER_TEXT)
}

export function moveFolderBack(repo: string): void {
  const [old, fresh] = [join(repo, OLD_FOLDER), join(repo, NEW_FOLDER)]
  rmSync(old)
  rmSync(join(fresh, FOLDER_MARK))
  renameSync(fresh, old)
}
