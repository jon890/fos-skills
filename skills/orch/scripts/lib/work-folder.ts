// 작업 폴더 이름의 원본. 경로를 만들거나 폴더 이름을 비교하는 코드는 여기만 본다.
// 이름은 둘이고 저장소마다 하나를 쓴다. 어느 쪽인지는 lib/folder-place.ts 가 정한다.
// import 가 없다. 플러그인 훅이 이 파일까지 불러오므로 node: 를 넣으면 claude plugin test 에서만 깨진다.

export const OLD_FOLDER = ".orch"
export const NEW_FOLDER = ".foreman"
export type WorkFolderName = typeof OLD_FOLDER | typeof NEW_FOLDER

// 작업 폴더 기준 경로. 옮긴 저장소의 이동 표시와, 옮기거나 되돌리는 동안만 있는 진행 기록이다
export const FOLDER_MARK = "store-gate/root.json"
export const FOLDER_RECORD = "store-gate/folder-move.json"

export const WORK_FOLDER_NAMES: readonly WorkFolderName[] = [OLD_FOLDER, NEW_FOLDER]

export function isWorkFolderName(segment: string): segment is WorkFolderName {
  return segment === OLD_FOLDER || segment === NEW_FOLDER
}

export function otherFolderName(name: WorkFolderName): WorkFolderName {
  return name === OLD_FOLDER ? NEW_FOLDER : OLD_FOLDER
}

// 저장소를 모르는 자리(형식 설명, 예시)의 상대 경로. 파일을 여는 데 쓰지 않는다
export function workFolderRel(...parts: string[]): string {
  return [OLD_FOLDER, ...parts].join("/")
}

// 정규식 소스에 그대로 붙인다. 두 이름을 모두 맞춘다
export function workFolderNamePattern(): string {
  return "\\.(?:orch|foreman)"
}

// 경로를 비교하기 전에 쓴다. 저장소 기준 상대 경로의 첫 조각이 작업 폴더면 늘 .orch 로 적는다. 파일을 열 때는 쓰지 않는다.
// 그 아래의 같은 이름은 작업 폴더가 아니라서 그대로 둔다. 절대 경로는 lib/folder-paths.ts 의 keyPath 가 바꾼다
export function workFolderKey(pathValue: string): string {
  const slash = pathValue.search(/[/\\]/)
  const first = slash === -1 ? pathValue : pathValue.slice(0, slash)
  return first === NEW_FOLDER ? OLD_FOLDER + (slash === -1 ? "" : pathValue.slice(slash)) : pathValue
}

// 이동과 되돌리기의 마지막 결과(lib/layout/folder-last.schema.ts)
export const FOLDER_LAST = "store-gate/folder-last.json"
