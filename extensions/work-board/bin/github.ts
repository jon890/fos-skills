// 창에서 프로세스로 불러 orch 와 같은 캐시·잠금으로 표시용 gh 조회를 실행한다.
// 사용법: node github.ts prs|url
// cwd 는 현재 세션의 저장소다. stdout 과 종료 코드는 gh 결과 그대로이고 쓰는 명령은 받지 않는다.
import { gh } from "../../../skills/orch/scripts/lib/github/gh.ts"
import { mainCheckout } from "../../../skills/orch/scripts/lib/git.ts"
import { orchDir } from "../../../skills/orch/scripts/lib/paths.ts"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

// 열린 PR 조회의 한도와 칸. 세션 마무리(skills/orch/scripts/session/report.ts)도 같은 값으로 GitHub 포트를 부른다
// 창은 register.js 의 PR_LIMIT 로 목록이 잘렸는지 판정한다. 두 값이 같은지는 tests/github.spec.ts 가 본다
export const PR_LIMIT = 100
// headRefOid 는 독립 검증과 고치라고 보낸 기록이 지금 커밋의 것인지, updatedAt 은 얼마나 오래 손대지 않았는지 볼 때 쓴다
export const PR_FIELDS = "number,title,isDraft,mergeStateStatus,headRefName,headRefOid,updatedAt,url,statusCheckRollup,author,reviewDecision"
export const PR_ARGS = ["pr", "list", "--state", "open", "--limit", String(PR_LIMIT), "--json", PR_FIELDS]
export const URL_ARGS = ["repo", "view", "--json", "url", "--jq", ".url"]

const queries: Record<string, string[]> = { prs: PR_ARGS, url: URL_ARGS }

// 인자 하나가 아는 조회 이름이면 gh 인자, 아니면 undefined 다
export function queryOf(args: string[]): string[] | undefined {
  return args.length === 1 && Object.hasOwn(queries, args[0]) ? queries[args[0]] : undefined
}

// orch 를 쓰는 저장소와 명시한 ORCH_DIR 는 기존 캐시를 공유한다. 그 밖에는 PR 응답이 git add -A 에 들어가지 않도록 저장소 밖에 둔다.
// 반환은 새로 둘 ORCH_DIR 이고, 지금 값을 그대로 쓰면 undefined 다. deps 는 테스트가 git 과 홈을 정해 넣는 자리다
export type CacheDeps = { exists(path: string): boolean; orchDir(repo: string): string; mainCheckout(repo: string): string; home(): string }
const realDeps: CacheDeps = { exists: existsSync, orchDir: (repo) => orchDir(repo), mainCheckout, home: homedir }

export function cacheOrchDir(repo: string, env: Record<string, string | undefined>, deps: CacheDeps = realDeps): string | undefined {
  if (env.ORCH_DIR || deps.exists(deps.orchDir(repo))) return undefined
  const configured = env.XDG_CACHE_HOME
  const cache = configured && isAbsolute(configured) ? configured : join(deps.home(), ".cache")
  const key = createHash("sha256").update(deps.mainCheckout(repo)).digest("hex")
  return join(cache, "fos-skills", "work-board", key)
}

// 테스트가 같은 프로세스에서 부를 수 있게 출력과 gh 호출을 받는다. 반환은 종료 코드다.
// env 는 process.env 이고, 고른 캐시 폴더를 env.ORCH_DIR 에 두면 gh 가 그 값을 읽는다
export type GithubIo = {
  cwd: string
  env: Record<string, string | undefined>
  stdout(text: string): void
  stderr(text: string): void
  gh(args: string[], opts: { cwd: string; timeoutMs: number; ttlSeconds: () => number }): { code: number; stdout: string; stderr: string }
  deps?: CacheDeps
}

export function main(argv: string[], io: GithubIo): number {
  const query = queryOf(argv)
  if (!query) {
    io.stderr("사용법: github.ts prs|url\n")
    return 2
  }
  const dir = cacheOrchDir(io.cwd, io.env, io.deps)
  if (dir !== undefined) io.env.ORCH_DIR = dir
  // cwd 는 프로세스로 부를 때 process.cwd() 라 gh 가 cwd 없이 쓰던 값과 같다
  const done = io.gh(query, { cwd: io.cwd, timeoutMs: 20_000, ttlSeconds: () => 300 })
  io.stdout(done.stdout)
  io.stderr(done.stderr)
  return done.code
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2), {
    cwd: process.cwd(),
    env: process.env,
    gh,
    stdout: (text) => {
      process.stdout.write(text)
    },
    stderr: (text) => {
      process.stderr.write(text)
    },
  })
}
