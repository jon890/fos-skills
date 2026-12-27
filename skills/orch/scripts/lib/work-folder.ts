// 작업 폴더 이름의 원본. 경로를 만들거나 폴더 이름을 비교하는 코드는 여기만 본다.
// import 가 없다. 플러그인 훅이 이 파일까지 불러오므로 node: 를 넣으면 claude plugin test 에서만 깨진다.

export function workFolderName(): string {
  return ".orch"
}

export function workFolderRel(...parts: string[]): string {
  return [workFolderName(), ...parts].join("/")
}

export function isWorkFolderName(segment: string): boolean {
  return segment === workFolderName()
}

// 정규식 소스에 그대로 붙인다. 문자열 값은 \.orch 이고, new RegExp 가 점 하나를 이스케이프로 읽는다.
export function workFolderNamePattern(): string {
  return "\\.orch"
}
