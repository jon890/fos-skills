import { fileURLToPath } from "node:url"

// 테스트가 띄우는 git 이 이 기계의 전역·시스템 설정을 읽지 않고, 자동 정리를 백그라운드로 돌리지 않게 하는 값이다.
// 전역 설정은 이 폴더의 gitconfig 하나로 바꾼다. 그 파일이 `maintenance.autoDetach=false` 와 `gc.autoDetach=false` 를 갖는다.
// GIT_CONFIG_COUNT 로 넣지 않는 이유: 로컬 경로로 push 하면 git 이 받는 쪽 receive-pack 의 환경에서 그 변수를 지운다.
//   전역 설정 파일은 그대로 읽혀 받는 저장소의 자동 정리에도 걸린다. 호출자가 넘긴 GIT_CONFIG_COUNT 도 덮지 않는다.
// 관측(git 2.56.1): commit 과 push 가 부르는 `git maintenance run --auto` 가 백그라운드로 남아, git 이 돌아온 뒤에도
//   `objects/maintenance.lock` 을 쥐고 있다가 지운다. 그사이 폴더를 복사하면 목록의 파일이 사라져 cpSync 가 ENOENT 로 실패할 수 있다.
//   CI 에서 본 rmSync 의 ENOTEMPTY 도 같은 원인으로 보지만 재현하지 못한 가설이다.
// 관측(git 2.43.0): maintenance 는 앞에서 돌아도 그것이 부른 `gc --auto` 가 `gc.autoDetach` 를 보고 백그라운드로 남는다.
// 작성자는 테스트마다 다를 수 있어 넣지 않는다. git 을 띄우는 테스트는 이 값을 env 에 펼친다
export const GIT_CONFIG_FILE = fileURLToPath(new URL("./gitconfig", import.meta.url))

export const GIT_ISOLATION: Record<string, string> = {
  GIT_CONFIG_GLOBAL: GIT_CONFIG_FILE,
  GIT_CONFIG_NOSYSTEM: "1",
}

// git 훅이나 다른 git 명령 안에서 돌면 물려받는 저장소 위치다. 남으면 cwd 대신 이 저장소에 커밋한다
const REPO_LOCATION = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX"]

export function gitEnv(base: NodeJS.ProcessEnv = process.env, opts: { ceiling?: string } = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    ...GIT_ISOLATION,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  }
  for (const name of REPO_LOCATION) delete env[name]
  if (opts.ceiling) env.GIT_CEILING_DIRECTORIES = opts.ceiling
  return env
}
