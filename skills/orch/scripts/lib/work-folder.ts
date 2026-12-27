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

// 기록 키에 남기는 폴더 이름. 지금 폴더 이름과 같은 글자지만, 폴더를 옮긴 뒤에도 키는 이 글자다.
export function workFolderKeyName(): string {
  return ".orch"
}

// 경로를 비교하기 전에 쓴다. 저장소 기준 상대 경로의 첫 조각만 키 이름으로 바꾼다. 파일을 열 때는 쓰지 않는다.
// liveName 을 생략하면 지금 폴더 이름이다. 그 아래의 같은 이름은 작업 폴더가 아니라서 그대로 둔다.
export function workFolderKey(pathValue: string, liveName: string = workFolderName()): string {
  const key = workFolderKeyName()
  if (!liveName || pathValue.startsWith("/") || pathValue.startsWith("\\")) return pathValue
  const slash = pathValue.search(/[/\\]/)
  const first = slash === -1 ? pathValue : pathValue.slice(0, slash)
  if (first !== liveName) return pathValue
  return key + (slash === -1 ? "" : pathValue.slice(slash))
}
