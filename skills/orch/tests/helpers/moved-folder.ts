// 작업 폴더를 옮긴 저장소와 옮기는 중인 저장소를 임시 폴더에 만든다. 옮기는 코드(lib/layout/folder-move.ts)를 부르지 않고 그 결과의 파일만 흉내 낸다.
// 설계: docs/features/orch/foreman-folder/design.md 「이동 단계」의 3, 4
import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { dirname, join } from "node:path"
import { FOLDER_MARKER_TEXT } from "../../scripts/lib/folder-place.ts"
import { GATE } from "../../scripts/lib/usage-mark.ts"
import { FOLDER_MARK, FOLDER_RECORD, NEW_FOLDER, OLD_FOLDER, WORK_FOLDER_NAMES } from "../../scripts/lib/work-folder.ts"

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

// 옮기는 쪽처럼 사용 표시가 없을 때만 옮긴다. 표시가 있으면 그대로 두고 false 다
export function moveWhenIdle(repo: string, move: (repo: string) => void): boolean {
  const gates = WORK_FOLDER_NAMES.map((name) => join(repo, name, GATE))
  if (gates.some((gate) => existsSync(gate) && readdirSync(gate).some((name) => /^\d+-\d+-/.test(name)))) return false
  move(repo)
  return true
}

// work 가 도는 동안 file 을 nth 번째로 읽기 직전에 act 를 한 번 부른다. 경로를 구한 뒤 읽기 전에 다른 프로세스가 폴더를 옮긴 상황을 만든다
// name 을 existsSync 나 lstatSync 로 주면 있는지 보기 직전이다
export async function beforeRead<T>(file: string, act: () => void, work: () => T | Promise<T>, nth = 1, name: "readFileSync" | "existsSync" | "lstatSync" = "readFileSync"): Promise<T> {
  const real = fs[name] as (...args: unknown[]) => unknown
  let seen = 0
  const hooked = (...args: unknown[]) => {
    if (args[0] === file && ++seen === nth) act()
    return real(...args)
  }
  Object.assign(fs, { [name]: hooked })
  syncBuiltinESMExports()
  try {
    return await work()
  } finally {
    Object.assign(fs, { [name]: real })
    syncBuiltinESMExports()
    assert.ok(seen >= nth, `${file} 을 ${nth}번 읽지 않았다`)
  }
}
