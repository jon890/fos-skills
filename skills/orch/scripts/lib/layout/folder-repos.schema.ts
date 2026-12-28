// 머신 폴더의 folder-repos.json 의 형식. orch paths folder scan 이 찾은, 작업 폴더가 있는 저장소다. 쓰는 곳은 lib/layout/folder-scan.ts 다.
import { stringsIn } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/folder-repos.json",
  summary: "Orca 에 등록하지 않았어도 작업 폴더를 옮길 저장소의 주 checkout 경로를 적는다.",
  cleanup: "`orch paths folder scan` 이 없어졌거나 작업 폴더의 자료가 없는 저장소의 줄을 뺀다.",
}

export type FolderRepos = string[]

export const parseFolderRepos = (value: unknown): FolderRepos => stringsIn(value)
