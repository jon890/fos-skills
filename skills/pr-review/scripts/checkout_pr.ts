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
//   3  작업 트리 상태나 PR 의 head 를 읽지 못했거나 체크아웃하지 못했다. 또는 PR 의 head 로 푸시할 원격이나 쓸 로컬 브랜치가 없다
//   4  다른 계정의 PR 이다. 코드를 고치지 않고 리뷰만 쓴다
//   5  작성자나 로그인 계정을 확인하지 못했다. 코드를 바꾸지 않고 사용자에게 묻는다
//
// 작성자를 가장 먼저 확인한다. 코드를 고치기 전에 반드시 지나는 명령이라 여기서 막는다.
// 호스트마다 로그인 계정이 다를 수 있어, 계정은 PR 주소의 호스트에서 읽는다.
// 봇이 연 PR 은 다른 계정의 PR 이다.
//
// 표준 출력:
//   첫 줄은 현재 브랜치, 둘째 줄은 PR 의 head 로 푸시하는 명령이다. 그대로 셸에 붙여 넣을 수 있게 따옴표로 감싼다.
//   PR head 를 rebase 한 브랜치면 강제 푸시 명령을 내고 사용자 확인을 받으라고 알린다.
//   고치기 전부터 PR head 뒤에 쌓인 커밋이 있으면 그 목록을 이어서 낸다. 리뷰와 무관한 커밋이 묻지 않고 푸시되지 않게 하려는 것이다.
//
// 푸시 명령이 원격과 브랜치를 모두 적으므로 upstream 과 pushDefault 는 푸시할 곳을 정하지 않는다.
// 푸시 주소가 모두 PR head 저장소를 가리키는 원격을 찾고, 없으면 멈춘다.
// 포크의 main 에서 연 PR 이면 원본의 main 과 이름이 같으므로, 이름만 같은 로컬 브랜치는 움직이지 않는다.
// 멈출 때는 시작한 브랜치로 돌아가 있다.
//
// 정렬하지 않으면 뒤 단계가 다른 브랜치의 파일을 고친다.
// conflict 여부와 무관하게 항상 수행한다.
//
// 진입 시점의 현재 브랜치가 base 브랜치인 경우가 정상이다.
// 구현 스킬이 워크트리를 정리하면 거기로 돌아오기 때문이다 (실측).

import { pointsTo } from "./gh_host.ts"
import { capture, type Captured, isMain, write } from "./io.ts"
import { pyStrip, shQuote } from "./kit/py.ts"

const USAGE = `사용법:
    checkout_pr.ts <PR번호>
    checkout_pr.ts --check <PR번호 또는 PR 주소>   작성자만 확인한다

종료 코드:
    0  현재 브랜치가 PR 의 head 브랜치다. --check 면 내 PR 이다
    1  작업 트리가 dirty 하다. 다른 작업 중일 수 있으므로 체크아웃하지 않는다
    2  사용법이 틀렸다
    3  작업 트리 상태나 PR 의 head 를 읽지 못했거나 체크아웃하지 못했다. 또는 PR 의 head 로 푸시할 원격이나 쓸 로컬 브랜치가 없다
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
  maintainerCanModify?: boolean
  url?: string
}
// slug 는 head 저장소, base 는 PR 을 받는 저장소다
type Head = { host: string; slug: string; base: string; number: string; branch: string; oid: string }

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
  const view = gh("pr", "view", num, "--json", "author,headRefName,headRefOid,headRepository,headRepositoryOwner,maintainerCanModify,url")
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
  const [, base, number] = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(pull.url ?? "") ?? []
  return owner && repo && branch && oid && number ? { host, slug: `${owner}/${repo}`, base, number, branch, oid } : null
}

const isFork = (head: Head) => head.slug.toLowerCase() !== head.base.toLowerCase()

// 성공한 git 명령의 출력. 실패하면 빈 문자열이다
const read = (...args: string[]) => {
  const done = git(...args)
  return done.code === 0 ? pyStrip(done.stdout) : ""
}

const succeeds = (...args: string[]) => git(...args).code === 0
const currentBranch = () => read("branch", "--show-current")
const branchRemote = (branch: string) => read("config", "--get", `branch.${branch}.remote`)

// 푸시 주소가 모두 PR head 저장소를 가리키는가. 포크를 원격으로 더하지 않고 체크아웃하면 원격 이름 대신 주소가 적힌다
function pushesToHead(remote: string, head: Head): boolean {
  const urls = read("remote", "get-url", "--push", "--all", remote) || remote
  return urls.split("\n").every((url) => pointsTo(url, head.host, head.slug))
}

// PR head 로 푸시할 원격. 브랜치에 적힌 원격이 맞으면 먼저 쓴다. 없으면 undefined
function pushRemote(branch: string, head: Head): string | undefined {
  return [branchRemote(branch), ...read("remote").split("\n")].find((remote) => remote && pushesToHead(remote, head))
}

// 로컬 브랜치의 upstream 이 PR head 인가. other 는 이름만 같은 다른 저장소의 브랜치다
function upstream(branch: string, head: Head): "head" | "other" | "none" {
  if (read("config", "--get", `branch.${branch}.merge`) !== `refs/heads/${head.branch}`) return "none"
  const remote = branchRemote(branch)
  // 원본에서 가져와 포크로 푸시하는 원격이면 upstream 은 원본의 브랜치다
  const fromBase = isFork(head) && pointsTo(read("remote", "get-url", remote), head.host, head.base)
  return !fromBase && pushesToHead(remote, head) ? "head" : "other"
}

// 현재 브랜치에서 그대로 고칠 수 있는가. rebased 는 PR head 를 가졌던 브랜치의 이력을 바꿔, 강제로만 푸시할 수 있는 상태다
function alignment(current: string, head: Head): "ready" | "rebased" | null {
  const tracked = upstream(current, head)
  if (!current || (current !== head.branch && tracked !== "head")) return null
  if (succeeds("merge-base", "--is-ancestor", head.oid, "HEAD")) return "ready"
  // 뒤처지기만 한 브랜치는 체크아웃이 fast-forward 한다. 받은 적 없는 커밋이 PR head 에 있으면 덮어쓰지 않는다
  const behind = succeeds("merge-base", "--is-ancestor", "HEAD", head.oid)
  const had = read("log", "-g", "--format=%H", `refs/heads/${current}`).split("\n").includes(head.oid)
  return tracked !== "other" && had && !behind ? "rebased" : null
}

// 체크아웃에 쓸 로컬 브랜치. 이미 있는 브랜치는 PR head 의 것일 때만 움직인다
function localBranch(head: Head): string | undefined {
  return [head.branch, `pr-${head.number}`].find((name) => {
    if (!succeeds("show-ref", "--verify", "--quiet", `refs/heads/${name}`)) return true
    const tracked = upstream(name, head)
    return tracked === "head" || (tracked === "none" && name === head.branch && !isFork(head))
  })
}

function stop(...lines: string[]): number {
  write(2, `${lines.filter(Boolean).join("\n")}\n`)
  return 3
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

  const status = git("status", "--porcelain")
  if (status.code !== 0) return stop("작업 트리 상태를 확인하지 못했다. 고치지 않고 멈춘다", pyStrip(status.stderr))
  if (pyStrip(status.stdout)) {
    write(2, "작업 트리가 dirty 하다. 사용자에게 확인받는다 (stash·커밋·중단).\n")
    write(2, git("status", "--short").stdout)
    return 1
  }

  const { host, pull } = own
  const head = readHead(host, pull)
  if (!head) return stop(`PR ${num} 의 head 를 읽지 못했다`)

  const noRemote = `푸시 주소가 모두 ${head.slug} 인 원격이 없다. 고치지 않고 멈춘다`
  let current = currentBranch()
  let aligned = alignment(current, head)
  if (!aligned) {
    const local = localBranch(head)
    if (!local) return stop(`로컬 브랜치 ${head.branch}, pr-${head.number} 이 모두 PR head 가 아닌 다른 브랜치다. 움직이지 않고 멈춘다`)
    // 포크의 원격이 없어도 maintainer 수정을 허용한 PR 이면 gh 가 브랜치에 포크의 주소를 적는다
    if (!pushRemote(local, head) && !(isFork(head) && pull.maintainerCanModify)) return stop(noRemote)

    const start = current ? [current] : ["--detach", read("rev-parse", "HEAD")]
    const out = gh("pr", "checkout", num, "--branch", local)
    current = currentBranch()
    aligned = out.code === 0 ? alignment(current, head) : null
    if (!aligned) {
      if (current !== start[0]) git("checkout", "-q", ...start)
      const hint = start[0] === local ? "이 브랜치가 받은 적 없는 커밋이 PR head 에 있는지 본다" : "rebase 한 브랜치면 그 브랜치로 옮긴 뒤 다시 돌린다"
      return stop(pyStrip(out.stderr), `로컬 ${local} 을 PR head 로 맞추지 못했다. ${hint}`)
    }
  }
  const remote = pushRemote(current, head)
  if (!remote) return stop(noRemote)

  const target = `refs/heads/${head.branch}`
  const push = ["git", "push", ...(aligned === "rebased" ? [`--force-with-lease=${target}:${head.oid}`] : []), remote, `HEAD:${target}`]
  const command = `${current}\npush 명령: ${push.map(shQuote).join(" ")}\n`
  if (aligned === "rebased") {
    write(1, `${command}PR head 를 rebase 한 브랜치라 강제 푸시다. 봇 리뷰만 반영해도 언제나 사용자에게 확인받는다\n`)
    return 0
  }

  const ahead = git("log", "--oneline", "--first-parent", `${head.oid}..HEAD`)
  if (ahead.code !== 0) return stop("푸시하지 않은 커밋을 확인하지 못했다", pyStrip(ahead.stderr))
  write(1, command)
  if (pyStrip(ahead.stdout)) {
    write(1, "고치기 전부터 푸시하지 않은 커밋이 있다. 봇 리뷰만 반영해도 전체 커밋 목록을 확인받은 뒤 푸시한다:\n")
    write(1, `${pyStrip(ahead.stdout).replace(/^/gm, "  ")}\n`)
  }
  return 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
