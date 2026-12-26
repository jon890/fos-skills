// 상태 옮기기의 대상 루트와 결과 글. 상주 루프의 알림(loop/state-move-tick.ts)과 명령(paths/state-layout-command.ts)이 함께 쓴다.
import { lstatSync } from "node:fs"
import { join, resolve } from "node:path"
import { readKeys } from "../../core/config-zone.ts"
import { loadConfig } from "../config.ts"
import { expandUser, orchDir } from "../paths.ts"
import { cleanupTrashDir } from "../spec/spec.ts"
import type { Layout } from "../state-layout.ts"
import type { Place } from "./move-check.ts"
import type { MoveResult } from "../state-move.ts"

// 저장소가 상태를 두는 루트. ORCH_DIR 을 쓰면 기본 .orch 에 쌓인 원격 실행 기록도 따로 옮긴다(slot/remote-run.ts)
export function placesOf(repo: string): Place[] {
  const own = { repo }
  const base = { repo, dir: "" }
  return orchDir(repo) === orchDir(repo, "") ? [own] : [own, base]
}

// 끝난 배치. 상태가 아직 없으면 null 이다. 도중에 죽은 옮기기는 상태 구간이 이어서 끝내므로 여기서 따지지 않는다
export function layoutOf(root: string): Layout | null {
  const isDir = (name: string) => lstatSync(join(root, name), { throwIfNoEntry: false })?.isDirectory() === true
  return isDir("store") ? "new" : isDir("state") ? "old" : null
}

export function trashOf(repo: string): string {
  const { trash } = readKeys(loadConfig(repo), "cleanup", ["trash"])
  return trash ? resolve(expandUser(String(trash))) : cleanupTrashDir()
}

const listed = (names: string[], most = 10): string => names.slice(0, most).join(", ") + (names.length > most ? ` 외 ${names.length - most}개` : "")

// 늦게 생긴 파일의 실제 자리. 자리를 적지 않던 옛 버전의 기록에서 온 이름은 있을 수 있는 두 곳을 알린다
function lateText(result: MoveResult): string[] {
  const places = result.late_places ?? []
  const unsure = [...new Set(result.late)].filter((name) => !places.some((one) => one.name === name))
  const where = result.outcome === "moved" ? "옛 버전이 만들어 store/unknown/ 바로 아래나" : "옛 버전이 만들어 state/ 바로 아래나"
  return [
    ...(places.length > 0 ? [`옮기는 동안 옛 버전이 만들어 따로 둔 것: ${listed(places.map(({ place }) => place))}`] : []),
    ...(unsure.length > 0 ? [`옮기는 동안 ${where} 그 안의 late-<시각> 폴더에 따로 둔 것: ${listed(unsure)}`] : []),
  ]
}

export function resultText(root: string, result: MoveResult): string {
  const size = `파일 ${result.files}개, ${(result.bytes / 1024 / 1024).toFixed(1)}MB, 기록 ${result.lines}줄`
  const head =
    result.outcome === "moved"
      ? `${root} 의 상태 파일을 용도별 폴더(store/)로 옮겼다. ${size}, ${(result.ms / 1000).toFixed(1)}초`
      : result.outcome === "reverted"
        ? `${root} 의 상태 파일을 옛 위치(state/)로 되돌렸다. ${size}. 자동으로 다시 옮기지 않는다`
        : `${root} 의 상태 파일을 옮기다가 옛 위치로 되돌렸다. 자동으로 다시 옮기지 않는다. 이유: ${result.reason}`
  return [
    head,
    ...(result.diff.length > 0 ? [`옮기기 전과 다른 것: ${listed(result.diff)}`] : []),
    ...(result.removed.length > 0 ? [`쓰는 코드가 없어 휴지통(${result.trash})으로 옮긴 것${result.outcome === "moved" ? "" : "(되살리지 않았다)"}: ${listed(result.removed)}`] : []),
    ...(result.outcome === "moved" && result.unknown.length > 0 ? [`orch 가 모르는 이름이라 store/unknown/ 에 둔 것: ${listed(result.unknown)}`] : []),
    ...lateText(result),
  ].join(". ")
}
