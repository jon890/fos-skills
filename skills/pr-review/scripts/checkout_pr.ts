#!/usr/bin/env node
// PR 작성자가 내 계정인지 확인하고, 작업 트리를 그 PR 의 head 브랜치로 맞춘다.
//
// 사용법:
//   node checkout_pr.ts <PR번호>
//   node checkout_pr.ts --check <PR번호 또는 PR 주소>   작성자만 확인한다. 작업 트리를 보지도 바꾸지도 않는다
//
// 종료 코드:
//   0  현재 브랜치가 PR 의 head 브랜치다. --check 면 내 PR 이다
//   1  작업 트리가 dirty 하다. 다른 작업 중일 수 있으므로 체크아웃하지 않는다
//   2  사용법이 틀렸다
//   3  PR 의 head 를 읽거나 체크아웃하지 못했다. 또는 이 브랜치의 푸시할 곳이 PR 의 head 인지 확인하지 못했다
//   4  다른 계정의 PR 이다. 코드를 고치지 않고 리뷰만 쓴다
//   5  작성자나 로그인 계정을 확인하지 못했다. 코드를 바꾸지 않고 사용자에게 묻는다
//
// 작성자를 가장 먼저 확인한다. 코드를 고치기 전에 반드시 지나는 명령이라 여기서 막는다.
// 호스트마다 로그인 계정이 다를 수 있어, 계정은 PR 주소의 호스트에서 읽는다.
// 봇이 연 PR 은 다른 계정의 PR 이다.
//
// 표준 출력:
//   첫 줄은 현재 브랜치, 둘째 줄은 PR 의 head 로 푸시하는 명령이다.
//   고치기 전부터 PR head 뒤에 쌓인 커밋이 있으면 그 목록을 이어서 낸다. 리뷰와 무관한 커밋이 묻지 않고 푸시되지 않게 하려는 것이다.
//
// 브랜치 이름만 같아서는 맞았다고 보지 않는다. 포크의 main 에서 연 PR 이면 원본의 main 과 이름이 같다.
// 푸시 원격의 저장소, upstream 의 브랜치 이름, PR head 커밋을 포함하는지를 모두 본다.
//
// 정렬하지 않으면 뒤 단계가 다른 브랜치의 파일을 고친다.
// conflict 여부와 무관하게 항상 수행한다.
//
// 진입 시점의 현재 브랜치가 base 브랜치인 경우가 정상이다.
// 구현 스킬이 워크트리를 정리하면 거기로 돌아오기 때문이다 (실측).

import { pointsTo } from "./gh_host.ts"
import { capture, type Captured, isMain, write } from "./io.ts"
import { pyStrip } from "./kit/py.ts"

const USAGE = `사용법:
    checkout_pr.ts <PR번호>
    checkout_pr.ts --check <PR번호 또는 PR 주소>   작성자만 확인한다

종료 코드:
    0  현재 브랜치가 PR 의 head 브랜치다. --check 면 내 PR 이다
    1  작업 트리가 dirty 하다. 다른 작업 중일 수 있으므로 체크아웃하지 않는다
    2  사용법이 틀렸다
    3  PR 의 head 를 읽거나 체크아웃하지 못했다. 또는 푸시할 곳이 PR 의 head 인지 확인하지 못했다
    4  다른 계정의 PR 이다. 코드를 고치지 않고 리뷰만 쓴다
    5  작성자나 로그인 계정을 확인하지 못했다. 코드를 바꾸지 않고 사용자에게 묻는다
`

const git = (...args: string[]) => capture(["git", ...args])

// gh 를 실행하지 못한 것도 조회 실패로 본다
function gh(...args: string[]): Captured {
  try {
    return capture(["gh", ...args])
  } catch (error) {
    return { code: 127, stdout: "", stderr: `gh 를 실행하지 못했다: ${(error as Error).message}` }
  }
}

type Pull = {
  author?: { login?: string; is_bot?: boolean } | null
  headRefName?: string
  headRefOid?: string
  headRepository?: { name?: string } | null
  headRepositoryOwner?: { login?: string } | null
  url?: string
}
type Head = { host: string; slug: string; branch: string; oid: string }

function readPull(json: string): { pull: Pull; host: string } | null {
  try {
    const pull = JSON.parse(json) as Pull
    return { pull, host: new URL(pull.url ?? "").hostname }
  } catch {
    return null
  }
}

function unknown(num: string, what: string, detail: string): number {
  write(2, `PR ${num} 의 ${what} 확인하지 못했다. 코드를 바꾸지 않고 사용자에게 묻는다\n`)
  if (pyStrip(detail)) write(2, `${pyStrip(detail)}\n`)
  return 5
}

// 내 PR 이면 로그인 계정과 PR 정보, 아니면 종료 코드를 낸다. 이유는 stderr 에 쓴다
export function ownPull(num: string): { me: string; host: string; pull: Pull } | number {
  const view = gh("pr", "view", num, "--json", "author,headRefName,headRefOid,headRepository,headRepositoryOwner,url")
  const read = view.code === 0 ? readPull(view.stdout) : null
  const author = read?.pull.author?.login
  if (!read || !author) return unknown(num, "작성자를", view.stderr)

  const user = gh("api", "--hostname", read.host, "user", "--jq", ".login")
  const me = pyStrip(user.stdout)
  if (user.code !== 0 || !me) return unknown(num, "로그인 계정을", user.stderr)

  if (read.pull.author?.is_bot || author.toLowerCase() !== me.toLowerCase()) {
    write(2, `PR ${num} 은 다른 계정(${author})의 PR 이다. 내 계정은 ${me} 다. 코드를 고치지 않고 리뷰만 쓴다\n`)
    return 4
  }
  return { me, ...read }
}

function readHead(host: string, pull: Pull): Head | null {
  const [owner, repo, branch, oid] = [pull.headRepositoryOwner?.login, pull.headRepository?.name, pull.headRefName, pull.headRefOid]
  return owner && repo && branch && oid ? { host, slug: `${owner}/${repo}`, branch, oid } : null
}

const config = (key: string) => {
  const done = git("config", "--get", key)
  return done.code === 0 ? pyStrip(done.stdout) : ""
}

// 현재 브랜치가 PR 의 head 이면 푸시할 원격을 낸다. 하나라도 다르거나 읽지 못하면 null
function pushRemote(current: string, head: Head): string | null {
  if (!current || config(`branch.${current}.merge`) !== `refs/heads/${head.branch}`) return null
  const remote = config(`branch.${current}.pushRemote`) || config("remote.pushDefault") || config(`branch.${current}.remote`)
  if (!remote) return null
  // 포크를 원격으로 더하지 않고 체크아웃하면 이름 대신 주소가 적힌다
  const named = git("remote", "get-url", "--push", "--all", remote)
  const urls = named.code === 0 ? pyStrip(named.stdout).split("\n") : [remote]
  if (!urls.every((url) => pointsTo(url, head.host, head.slug))) return null
  return git("merge-base", "--is-ancestor", head.oid, "HEAD").code === 0 ? remote : null
}

export function main(args: string[]): number {
  const checkOnly = args[0] === "--check"
  const rest = checkOnly ? args.slice(1) : args
  if (rest.length !== 1 || rest[0].startsWith("-")) {
    write(2, USAGE)
    return 2
  }
  const num = rest[0]

  const own = ownPull(num)
  if (typeof own === "number") return own
  if (checkOnly) {
    write(1, `내 PR 이다: ${own.me}\n`)
    return 0
  }

  if (pyStrip(git("status", "--porcelain").stdout)) {
    write(2, "작업 트리가 dirty 하다. 사용자에게 확인받는다 (stash·커밋·중단).\n")
    write(2, git("status", "--short").stdout)
    return 1
  }

  const head = readHead(own.host, own.pull)
  if (!head) {
    write(2, `PR ${num} 의 head 를 읽지 못했다\n`)
    return 3
  }

  const branch = () => pyStrip(git("branch", "--show-current").stdout)
  let current = branch()
  let remote = pushRemote(current, head)
  if (!remote) {
    const out = gh("pr", "checkout", num)
    if (out.code !== 0) {
      write(2, `${pyStrip(out.stderr)}\n`)
      return 3
    }
    current = branch()
    remote = pushRemote(current, head)
  }
  if (!remote) {
    write(2, `브랜치 ${current} 의 푸시할 곳이 PR 의 head 인지 확인하지 못했다. 고치지 않고 멈춘다\n`)
    write(2, `푸시 원격이 ${head.slug}, upstream 브랜치가 ${head.branch} 이고, HEAD 가 ${head.oid} 를 포함해야 한다\n`)
    return 3
  }

  const ahead = git("log", "--oneline", "--first-parent", `${head.oid}..HEAD`)
  if (ahead.code !== 0) {
    write(2, `푸시하지 않은 커밋을 확인하지 못했다\n${pyStrip(ahead.stderr)}\n`)
    return 3
  }
  write(1, `${current}\npush 명령: git push ${remote} HEAD:refs/heads/${head.branch}\n`)
  if (pyStrip(ahead.stdout)) {
    write(1, "고치기 전부터 푸시하지 않은 커밋이 있다. 봇 리뷰만 반영해도 전체 커밋 목록을 확인받은 뒤 푸시한다:\n")
    write(1, `${pyStrip(ahead.stdout).replace(/^/gm, "  ")}\n`)
  }
  return 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
