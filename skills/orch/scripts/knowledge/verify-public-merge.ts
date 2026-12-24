// 공개 지식 경로를 바꾼 PR 의 머지 검사를 한 번 돌리는 진입점(설계 「첫 공개와 머지 검사」, 스펙 REQ3).
// 지금 이 파일을 부르는 워크플로는 없다. 나중에 GitHub 필수 검사를 두면 신뢰한 checkout 의 이 파일을 부른다. PR 의 코드와 설정은 실행하지 않고 git 객체를 데이터로만 읽는다.
// 판정은 lib/records/knowledge-public-merge.ts 의 checkPublicMerge 가 한다. GitHub 설정은 읽지도 바꾸지도 않는다.
//
// 사용법:
//     verify-public-merge.ts --base <커밋> --head <커밋> [--repo DIR]
//     --base 와 --head 는 비교할 실제 커밋이다. 브랜치 이름을 주면 지금 가리키는 커밋으로 고정해 결과에 적는다
//     --repo 는 객체를 읽을 저장소다. 기본은 작업 디렉터리다
//
// 출력(한 줄):
//     KNOWLEDGE-PUBLIC-MERGE pass base=<커밋> head=<커밋> tree=<합친 트리> paths=<경로,...>
//     KNOWLEDGE-PUBLIC-MERGE none base=<커밋> head=<커밋>          공개 경로 변경이 없다
//     KNOWLEDGE-PUBLIC-MERGE blocked base=<커밋> head=<커밋> <사유; ...>   값은 넣지 않는다
//     KNOWLEDGE-PUBLIC-MERGE unknown base=<커밋> head=<커밋> <사유>     검사하지 못했다. 성공으로 보지 않는다
// 종료 코드: 0 pass 또는 none, 1 blocked, 3 unknown, 2 사용법 오류

import { existsSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { checkPublicMerge } from "../lib/records/knowledge-public-merge.ts"
import { run } from "../lib/proc.ts"

const USAGE = "usage: verify-public-merge.ts --base <커밋> --head <커밋> [--repo DIR]"

function commitOf(repo: string, ref: string): string | null {
  const done = run(["git", "-C", repo, "rev-parse", "-q", "--verify", `${ref}^{commit}`], { timeoutMs: 30_000 })
  const sha = done.stdout.trim()
  return done.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null
}

export function main(argv: string[], write: (line: string) => void = (line) => process.stdout.write(`${line}\n`)): number {
  const opts: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i]
    if (!["--base", "--head", "--repo"].includes(name) || argv[i + 1] === undefined) {
      process.stderr.write(`${USAGE}\n`)
      return 2
    }
    opts[name.slice(2)] = argv[++i]
  }
  if (!opts.base || !opts.head) {
    process.stderr.write(`${USAGE}\n`)
    return 2
  }
  const repo = opts.repo ?? process.cwd()
  const base = commitOf(repo, opts.base)
  const head = commitOf(repo, opts.head)
  if (!base || !head) {
    write(`KNOWLEDGE-PUBLIC-MERGE unknown base=${base ?? opts.base} head=${head ?? opts.head} 비교할 커밋을 찾지 못했다`)
    return 3
  }
  const got = checkPublicMerge(repo, base, head)
  const at = `base=${got.base} head=${got.head}`
  if (got.verdict === "pass") {
    write(`KNOWLEDGE-PUBLIC-MERGE pass ${at} tree=${got.tree} paths=${got.paths.join(",")}`)
    return 0
  }
  if (got.verdict === "none") {
    write(`KNOWLEDGE-PUBLIC-MERGE none ${at}`)
    return 0
  }
  if (got.verdict === "blocked") {
    write(`KNOWLEDGE-PUBLIC-MERGE blocked ${at} ${got.reasons.join("; ")}`)
    return 1
  }
  write(`KNOWLEDGE-PUBLIC-MERGE unknown ${at} ${got.reason}`)
  return 3
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
