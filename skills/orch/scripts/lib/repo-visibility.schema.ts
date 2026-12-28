// 머신 폴더의 repo-visibility.json 의 형식. 읽고 쓰는 곳은 lib/private-words.ts 다. 쓰는 곳은 worker 커밋 훅, 머지 전 검사, doctor, 두 맥 경계 판정과 분배다.
// 옆 파일에 쓴 뒤 rename 한다. 잠금은 없다. 쓰지 못해도 다음 조회가 다시 물을 뿐이다.
// 읽는 함수는 private-words.ts 에 있다. 그 파일은 worker 워크트리의 훅 폴더에 복사돼 Node 내장 모듈만으로 돌아 여기서는 타입만 가져간다. 이 파일도 함께 복사한다(lib/launch/commit-check.ts).

export const STORED = {
  path: "~/.cache/orch/repo-visibility.json",
  summary: "저장소마다 GitHub 공개 여부를 기억해 비공개 낱말 검사가 커밋마다 다시 묻지 않게 한다.",
  cleanup: "지우지 않는다. 읽은 값은 1시간, `unknown` 은 10분이 지나면 다음 조회가 덮는다. GitHub 한도 때문에 다시 읽지 못하면 `public` 은 읽은 때부터 6시간까지 남긴다.",
}

// unknown 은 읽지 못한 것이다. 커밋 훅과 머지 전 검사는 공개로 보고 검사한다.
// doctor 는 public 일 때만 알리고, 두 맥 경계 판정은 다른 소유자의 저장소가 public 이 아니면 막는다
export type Visibility = "public" | "private" | "unknown"

export type Remembered = {
  visibility: Visibility
  // 조회한 시각(ms)
  at: number
  // GitHub 한도 때문에 다시 읽지 못한 마지막 시각(ms). 이때부터 10분 동안 다시 묻지 않는다. public 에만 있다. 옛 버전은 이 칸을 읽지 않고 다시 묻는다
  limitedAt?: number
}

// 열쇠는 공통 git 폴더의 실제 경로다. 같은 저장소의 워크트리는 이 폴더가 같다
export type RepoVisibility = Record<string, Remembered>
