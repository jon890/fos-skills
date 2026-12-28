// 작업 폴더를 옮긴 저장소와 옮기는 중인 저장소를 임시 폴더에 만든다. 옮기는 코드(lib/layout/folder-move.ts)를 부르지 않고 그 결과의 파일만 흉내 낸다.
// 설계: docs/features/orch/foreman-folder/design.md 「이동 단계」의 3, 4
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { FOLDER_MARKER_TEXT } from "../../scripts/lib/folder-place.ts"
import { FOLDER_MARK, FOLDER_RECORD, NEW_FOLDER, OLD_FOLDER } from "../../scripts/lib/work-folder.ts"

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

// 살아 있는 다른 명령이 이름을 바꾸는 중인 저장소. 옮기던 프로세스가 죽었으면 다음 명령이 이어서 끝내므로, 이 테스트 프로세스가 옮기는 것으로 둔다
export function startFolderMove(repo: string, name: string = OLD_FOLDER): string {
  const record = join(repo, name, FOLDER_RECORD)
  const lock = join(dirname(record), "mover.lock")
  mkdirSync(lock, { recursive: true })
  writeFileSync(join(lock, "owner"), `${process.pid} ${Math.round(performance.timeOrigin)}-test`)
  writeFileSync(record, "{}\n")
  return record
}
