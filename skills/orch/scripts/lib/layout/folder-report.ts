// 작업 폴더의 이동 결과를 사람이 읽을 글로 쓴다. 상주 루프의 알림(loop/folder-move-tick.ts)과 명령(paths/folder-command.ts)이 함께 쓴다.
import { join } from "node:path"
import { NEW_FOLDER, OLD_FOLDER } from "../work-folder.ts"
import type { FolderResult } from "./folder-last.schema.ts"

const shown = (list: readonly string[], most = 5): string => list.slice(0, most).join(", ") + (list.length > most ? ` 외 ${list.length - most}개` : "")

export function folderResultText(main: string, result: FolderResult): string {
  const [from, to] = result.outcome === "moved" ? [OLD_FOLDER, NEW_FOLDER] : [NEW_FOLDER, OLD_FOLDER]
  const head =
    result.outcome === "moved"
      ? `${main} 의 작업 폴더를 ${to} 으로 옮겼다. 파일을 직접 열 때는 옛 경로 ${join(main, from)} 대신 새 경로 ${join(main, to)} 로 연다. 되돌리기: orch paths folder revert`
      : `${main} 의 작업 폴더를 ${to} 로 되돌렸다. 파일을 직접 열 때는 ${join(main, to)} 로 연다. 이 저장소는 스스로 다시 옮기지 않는다`
  if (result.late.length === 0) return head
  return `${head}. 옮기는 동안 옛 버전이 ${OLD_FOLDER} 에 만든 파일을 따로 뒀다: ${shown(result.late.map((place) => join(main, to, place)))}. 필요한 기록인지 확인한다. 거기 적힌 worker 의 워크트리와 브랜치는 자동으로 지우지 않는다`
}

export const partsMovedText = (tops: readonly string[]): string => `워크트리 ${tops.length}개의 worker-specs 와 scratch 도 옮겼다: ${shown(tops)}`
