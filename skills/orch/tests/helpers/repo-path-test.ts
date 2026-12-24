// 경로를 확인하는 테스트는 임시 폴더의 .git 표지를 읽는 대역을 쓴다.
// 테스트가 직접 준 withRun 은 그대로 우선하고, 그 밖의 명령은 기존 실행 함수로 보낸다.
import "./session-env.ts"
import { test as nodeTest, type TestContext } from "node:test"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { withGitTop } from "../../../../modules/work-board/path.ts"
import { currentRunner, withRun } from "../../scripts/lib/proc.ts"
import { repoGit, repoTop } from "./repo-git.ts"

export function withRepoPathGit<T>(body: () => T): T {
  const fallback = currentRunner()
  const lookup = repoGit(fallback)
  return withRun((argv, opts) => {
    if (argv[0] === "git" && argv[1] === "-C") {
      const args = argv.slice(3)
      const command = args.join(" ")
      if (
        command === "rev-parse --path-format=absolute --git-common-dir" ||
        command === "rev-parse --git-dir" ||
        command === "rev-parse --is-inside-work-tree" ||
        command === "rev-parse --show-toplevel" ||
        command === "rev-parse --path-format=absolute --git-path info/exclude" ||
        (args.length === 4 && args[0] === "check-ignore" && args[1] === "-q" && args[2] === "--no-index")
      ) {
        return lookup(argv, opts)
      }
      if (["remote get-url origin", "worktree list --porcelain", "symbolic-ref --short HEAD"].includes(command) && !repoTop(argv[2])) {
        return lookup(argv, opts)
      }
      // 원격이 없는 폴더에서 원격 설정을 찾으면 실제 git 은 출력 없이 1 로 끝난다
      if (args[0] === "config" && args[1] === "--get-regexp" && !repoTop(argv[2])) return { code: 1, stdout: "", stderr: "", timedOut: false }
    }
    return fallback(argv, opts)
  }, body)
}

export function withRepoGitTop<T>(body: () => T): T {
  return withGitTop((cwd) => repoTop(cwd) ?? "", body)
}

// .git 없는 임시 폴더에서는 ORCH_DIR 과 무관하게 홈 보드를 쓴다.
// beforeEach 에서 홈을 따로 준비한 테스트는 그 폴더를 그대로 쓴다.
const inheritedHome = process.env.HOME

export function test(name: string, body: (context: TestContext) => unknown): Promise<void> {
  return nodeTest(name, async (context) => {
    const home = process.env.HOME
    const isolate = !home || home === inheritedHome
    if (isolate) process.env.HOME = tempDir("repo-home-")
    try {
      await withRepoPathGit(() => withRepoGitTop(() => body(context)))
    } finally {
      // 본문이 등록한 환경 복원 훅이 임시 홈을 다시 넣을 수 있어 그 뒤에 복원한다.
      if (isolate) {
        context.after(() => {
          if (home === undefined) delete process.env.HOME
          else process.env.HOME = home
        })
      }
    }
  })
}
