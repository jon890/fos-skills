// 명령과 보드 창이 공유하는 보드 위치다. 작업 폴더 아래 이 파일 하나만 읽고 쓴다. 폴더의 이름은 path.ts 가 저장소마다 정한다.
export const BOARD_NAME = "board.json"
// 예전에 쓰던 위치다. 읽지 않고, 파일이 남아 있으면 지금 자리로 옮기라고 알릴 때만 쓴다.
export const LEGACY_BOARD_FILES = [".omc/handoffs/board.json", ".omc/board.json"] as const
