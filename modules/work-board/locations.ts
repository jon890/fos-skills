// 명령과 보드 창이 공유하는 보드 위치다. 루트 아래 이 파일 하나만 읽고 쓴다.
import { workFolderRel } from "../../skills/orch/scripts/lib/work-folder.ts"

export const BOARD_FILE = workFolderRel("board.json")
// 예전에 쓰던 위치다. 읽지 않고, 파일이 남아 있으면 BOARD_FILE 로 옮기라고 알릴 때만 쓴다.
export const LEGACY_BOARD_FILES = [".omc/handoffs/board.json", ".omc/board.json"] as const
