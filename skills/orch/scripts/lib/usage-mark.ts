// 작업 폴더를 쓰는 동안 이름을 바꾸거나 상태를 옮기지 못하게 하는 사용 표시(store-gate/ 의 빈 파일). 형식은 state-section-mark.schema.ts 가 정의한다.
// 상태 파일은 lib/state-layout.ts 의 구간이 표시를 둔다. 그 밖의 파일(보드, 대기 목록)을 고치는 코드는 withFolderFile 을 쓴다.
//
// 옮기는 쪽(lib/layout/folder-move.ts)은 이 저장소에서 도는 orch 명령이 없을 때만 옮긴다. 다른 저장소의 루프와 명령은 거기에 걸리지 않아,
// 공유한 보드나 대기 목록을 고치는 동안에는 이 표시가 있어야 한다. 표시가 없으면 읽은 뒤 이름이 바뀌어 쓰기를 잃는다.

import { randomUUID } from "node:crypto"
import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"
import { livePath, livePathOr } from "./folder-paths.ts"
import { folderNow, holdsFolder, isWorktree, workFolder, withHeldFolder } from "./folder-place.ts"
import { real, type StateFile } from "./fs.ts"
import { isWorkFolderName, otherFolderName } from "./work-folder.ts"

export const GATE = "store-gate"

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code
const isDir = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true

const markPrefix = `${process.pid}-${Math.round(performance.timeOrigin)}-${randomUUID().slice(0, 8)}`
let marks = 0

export function createMark(gate: string): string {
  const mark = join(gate, `${markPrefix}-${marks++}`)
  closeSync(openSync(mark, "wx"))
  return mark
}

// 표시를 만든 직후 이름이 바뀌었으면 표시도 새 폴더로 함께 옮겨졌다. 그대로 두면 이 프로세스가 끝날 때까지 다음 이동이 기다린다
export function dropMark(mark: string | null): void {
  if (mark === null) return
  const gate = dirname(mark)
  const root = dirname(gate)
  const name = basename(root)
  const roots = isWorkFolderName(name) ? [root, join(dirname(root), otherFolderName(name))] : [root]
  for (const at of roots) {
    try {
      unlinkSync(join(at, GATE, basename(mark)))
      return
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(codeOf(error) ?? "")) throw error
    }
  }
}

// 파일이 든 작업 폴더의 저장소. 작업 폴더 밖이거나 워크트리의 폴더면 null 이다
function mainOf(file: string): string | null {
  const parts = file.split(sep)
  const at = parts.findIndex((part, i) => i > 0 && isWorkFolderName(part))
  if (at < 0) return null
  const main = parts.slice(0, at).join(sep) || sep
  return isWorktree(main) ? null : main
}

// 작업 폴더 안의 파일을 읽고 고쳐 쓰는 한 묶음을 사용 표시 안에서 돌린다. work 는 지금 경로를 받고 동기다.
// 이름이 바뀌는 중이면 끝날 때까지 기다린다. 아직 폴더가 없거나 작업 폴더 밖의 파일이면 표시 없이 부른다
export function withFolderFile<T>(given: string, work: (file: string) => T): T {
  const file = resolve(given)
  const main = mainOf(file)
  if (main === null) return work(given)
  if (holdsFolder(main)) return work(livePath(file))
  for (;;) {
    const name = workFolder(main)
    const root = join(main, name)
    if (!isDir(root)) return work(livePath(file))
    let mark: string | null = null
    try {
      mark = createMark(join(root, GATE))
    } catch (error) {
      if (codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR") {
        // 표시를 둘 폴더가 없거나 그사이 이름이 바뀌었다. mkdir -p 가 아니라서 옛 자리에 작업 폴더를 다시 만들지 않는다
        try {
          mkdirSync(join(root, GATE))
        } catch (failed) {
          if (!["EEXIST", "ENOENT", "ENOTDIR"].includes(codeOf(failed) ?? "")) throw failed
        }
        continue
      }
      throw error
    }
    try {
      // 표시를 만드는 사이 옮기기를 시작했으면 물러난다. 옮기는 쪽은 진행 기록을 쓴 뒤 이 표시를 기다린다
      // 안에서 여는 상태 구간은 저장소를 실경로로 부르므로 두 이름을 모두 붙잡아 둔다
      if (folderNow(main) === name) return withHeldFolder(main, name, () => withHeldFolder(real(main), name, () => work(livePath(file))))
    } finally {
      dropMark(mark)
    }
  }
}

// 작업 폴더 안의 파일을 상태 파일의 손잡이처럼 다룬다. 쥔 채로 오래 일하는 잠금이 쓴다. 그사이 폴더를 옮겨도 놓을 때 지금 자리의 잠금을 푼다.
// 상태 파일의 손잡이와 달리 release 도 한도까지 기다린 뒤 던진다. 놓지 못한 잠금은 부르는 쪽이 다시 놓는다(lib/queue/queue-lock.ts 의 releaseLeftLocks)
export function folderFile(path: string): StateFile {
  const live = <T>(work: (file: string) => T): T => withFolderFile(path, work)
  return { read: live, write: live, release: live, beside: (suffix) => folderFile(path + suffix), toString: () => livePathOr(path) }
}
