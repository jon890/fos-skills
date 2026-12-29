// 폴더가 속한 저장소의 orch 설정 파일을 찾는다. Bash 명령마다 도는 사전 확인도 부르므로 파일만 읽는다(git 은 두 작업 폴더에 설정이 함께 있을 때만 띄운다).
// 쓰는 곳: hooks/block-unqueued-heavy.ts(heavy 절), hooks/lib/approval-config.ts(approval 절)

import { lstatSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { followsMove, trackedPath, waitBriefly, workFolder } from "../../scripts/lib/folder-place.ts"
import { repoIdOf } from "../../scripts/lib/multi-mac/session-repo.ts"

// 훅의 제한 시간 안에 끝나게, 작업 폴더를 옮기는 중이면 이만큼만 기다린다
const FOLDER_WAIT_MS = 2_000

export const expandHome = (path: string) => (path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path)

// dir 가 속한 저장소의 주 checkout 과 설정 파일. 저장소가 아니면 null 이다. 작업 폴더를 정하지 못하면 StateUnavailable 을 던진다
export function configOf(dir: string): { root: string; file: string } | null {
  const common = repoIdOf(dir)
  if (common === null || basename(common) !== ".git") return null
  const root = dirname(common)
  const configured = process.env.ORCH_DIR
  const orch = configured ? resolve(root, expandHome(configured)) : null
  const rel = orch && relative(root, orch)
  // 작업 폴더를 적은 값은 이동과 되돌리기를 따라간다.
  // 다른 저장소를 맡은 worker 의 ORCH_DIR 이 이 저장소의 설정을 바꾸지 않게 한다
  const inside = rel !== null && !(orch !== null && dirname(orch) === root && followsMove(orch)) && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)
  return { root, file: orch && inside ? join(orch, "config.json") : trackedPath(root, "config.json", workFolder(root, FOLDER_WAIT_MS)) }
}

export class ConfigUnreadable extends Error {}

// 경로를 고른 뒤 이름이 바뀔 수 있다. 읽기에 실패하면 현재 경로를 다시 고른다.
// 같은 자리에서 두 번 모두 파일 자체가 없을 때만 설정이 없는 저장소로 본다.
export function readRepoConfig(dir: string, read = (file: string) => readFileSync(file, "utf8")) {
  for (let attempt = 0; ; attempt++) {
    try {
      const found = configOf(dir)
      if (!found) {
        if (!attempt) return null
        throw new Error("저장소를 다시 찾지 못했다")
      }
      const absent = () => !lstatSync(found.file, { throwIfNoEntry: false })
      if (!attempt && absent() && configOf(dir)?.file === found.file && absent()) return null
      return { ...found, text: read(found.file) }
    } catch (error) {
      if (attempt) throw new ConfigUnreadable(`orch 설정을 읽지 못해 명령을 막았다. 작업 폴더 이동과 설정 링크를 확인한 뒤 다시 부른다. ${(error as Error).message}`)
      waitBriefly()
    }
  }
}
