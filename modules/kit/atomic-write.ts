// 같은 폴더의 임시 파일에 다 쓴 뒤 이름을 바꿔, 읽는 쪽이 반쯤 쓴 파일을 보지 않게 한다.
// 임시 파일 이름은 `<대상>.<pid>.tmp` 다. 두 프로세스가 같은 대상을 써도 서로의 임시 파일을 덮지 않는다.
// 쓰기와 이름 바꾸기가 모두 동기라 한 프로세스 안에서는 겹치지 않는다.
// 대상이 심볼릭 링크면 링크를 남기고 가리키는 파일을 바꾼다. 임시 파일도 그 파일 옆에 만든다. 가리키는 파일이 없는 링크는 링크 자리에 새 파일을 만든다.
// 폴더를 만들지 않고 잠금도 잡지 않는다. 필요하면 부르는 쪽이 한다.
// 테스트가 실제 홈의 `.orch` 에 쓰려고 하면 던진다(real-home-guard.ts).
import { lstatSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { refuseRealHomeInTest } from "./real-home-guard.ts"

export type AtomicWriteOptions = {
  // 임시 파일을 만들 때의 권한. writeFileSync 와 같이 umask 가 적용된다
  mode?: number
  // 이름을 바꾸기 직전에 부른다. 던지거나 false 를 돌려주면 대상을 바꾸지 않는다
  beforeRename?: (temporary: string) => boolean | void
  rename?: typeof renameSync
}

// 링크에 그대로 rename 하면 링크가 보통 파일로 바뀌고 원본은 옛 내용으로 남는다.
// 링크가 아닌 경로는 받은 글자 그대로 쓴다. 위쪽 폴더의 링크는 rename 이 끊지 않는다
function linkedFile(target: string): string {
  try {
    return lstatSync(target).isSymbolicLink() ? realpathSync(target) : target
  } catch {
    return target
  }
}

function removeQuietly(file: string): void {
  try {
    rmSync(file, { force: true })
  } catch {
    // 지우지 못해도 쓰기나 이름 바꾸기의 오류를 알리는 것이 먼저다
  }
}

// 대상을 바꿨으면 true, beforeRename 이 false 를 돌려줬으면 false 다.
// 바꾸지 못하면 임시 파일을 지우고, 실패했으면 그 오류를 그대로 던진다.
export function writeFileAtomic(target: string, data: string, options: AtomicWriteOptions = {}): boolean {
  refuseRealHomeInTest(target)
  const file = linkedFile(target)
  // 임시 폴더의 링크가 실제 홈의 파일을 가리킬 수 있어 쓸 파일도 본다
  if (file !== target) refuseRealHomeInTest(file)
  const temporary = `${file}.${process.pid}.tmp`
  let renamed = false
  try {
    // 강제 종료된 프로세스와 번호가 같으면 그때의 임시 파일이 남아 있을 수 있다. 있는 파일에 쓰면 mode 가 적용되지 않는다
    removeQuietly(temporary)
    writeFileSync(temporary, data, { mode: options.mode })
    if (options.beforeRename?.(temporary) === false) return false
    const rename = options.rename ?? renameSync
    rename(temporary, file)
    renamed = true
    return true
  } finally {
    if (!renamed) removeQuietly(temporary)
  }
}
