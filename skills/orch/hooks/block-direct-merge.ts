// PreToolUse(Bash) hook: orch 저장소의 PR 을 `gh pr merge` 로 직접 머지하는 호출을 거부하고 `orch queue merge` 를 안내한다.
//
// 직접 머지는 머지 큐의 검사(CI, 리뷰 스레드, 보류)와 마무리를 건너뛴다.
// 코디네이터가 작은 고침 PR 의 CI 를 셸 반복문으로 기다리다, 횟수가 다 차 CI 가 진행 중인데도 다음 줄의 `gh pr merge` 가 돈 일이 있었다(2026-12-18).
// worker 의 워크트리는 권한 규칙(scripts/worker/worktree-deny.ts)이 먼저 막는다. 이 hook 은 그 규칙이 없는 코디네이터 세션까지 막는다.
// 머지 큐는 스크립트 안에서 gh 를 부르므로 이 hook 을 거치지 않는다.
//
// 판정:
//     실행되는 명령이 gh 이고 하위 명령이 pr merge 면 본다. if, do, 괄호, env 로 감싼 것도 본다(shell-text.ts 의 commandCall).
//     머지하지 않는 `--help` 와 `--disable-auto` 는 통과한다. `--auto` 도 큐를 건너뛰므로 거부한다.
//     실행 폴더는 앞선 cd 를 따라간다. 괄호 안이나 파이프에 물린 cd 는 바깥 폴더를 바꾸지 않는다.
//     cd 는 돌지 않거나 실패할 수 있다. `cd X && ...` 로 이어진 동안만 X 로 보고, 그 밖에는 원래 폴더도 함께 본다.
//     `env -C <폴더>`(`--chdir`)는 그 명령 하나의 실행 폴더만 바꾼다.
//     그 폴더의 저장소가 orch 저장소가 아니면 통과한다(판별은 lib/worktree-path.ts 의 repoUsesOrch).
//     -R/--repo 나 PR URL 이 origin 과 다른 저장소를 가리키면 통과한다. 이 저장소의 머지 큐로 머지할 수 없는 PR 이다.
//     cd, `env -C`, --repo 의 값에 변수가 있어 대상을 모르면 세션 폴더의 저장소로 본다.
//
// 오탐을 피하는 기준: 따옴표 안, heredoc 본문, 주석에 든 `gh pr merge` 는 명령이 아니라 보지 않는다.
// 이 hook 은 무심코 부르는 직접 머지를 막는 장치이고 보안 경계가 아니다. 셸의 모든 꼴을 따라가지 않는다.
// 판정하지 못하는 것:
//     스크립트 파일 안의 호출, 따옴표 안의 명령 치환, 명령 치환이 든 리다이렉션 대상, xargs, timeout, `env -S` 로 감싼 호출, `gh api` 의 머지 경로.
//     pushd 로 바꾼 폴더. 바꾸기 전 폴더의 저장소로 판정한다.
//
// 입력은 stdin 의 hook JSON 이다. 거부할 때만 deny 결정을 stdout 으로 낸다. 읽지 못한 입력은 통과시킨다.

import { existsSync } from "node:fs"
import { readyCommand } from "../scripts/core/verification.ts"
import { git } from "../scripts/lib/git.ts"
import { createRoot, enterFolder, repoUsesOrch, rootFinder } from "./lib/worktree-path.ts"
import { commandCall, directRun, hookInvocation, mask, pieces, stripHeredocs, stripRedirects } from "./shell-text.ts"

const PULL_URL = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d+/
const PIPE = new Set<string | null | undefined>(["|", "|&"])
// 다음 낱말을 값으로 받는 gh pr merge 의 옵션. 짧은 옵션은 `-sb` 처럼 값 없는 옵션 뒤에 묶일 수 있다
const VALUE_FLAG = /^(?:--(?:body|body-file|subject|author-email|match-head-commit)|-[dmrs]*[bFtA])$/
const NOT_MERGING = new Set(["--help", "-h", "--disable-auto"])

const REASON =
  "orch: 이 저장소의 PR 은 `gh pr merge` 로 직접 머지하지 않는다. CI 와 리뷰 검사, 머지 뒤 마무리를 건너뛴다. " +
  "코디네이터는 `orch queue merge <PR 번호>` 를 Bash 도구의 run_in_background 로 건다. 다른 폴더의 저장소면 `--repo <경로>` 를 붙인다. CI 는 머지 큐가 기다린다. " +
  `worker 는 머지하지 않고 \`${readyCommand()}\` 로 알린다. ` +
  "`.orch` 가 없는 다른 저장소의 PR 이면 변수 없이 `cd <경로> && gh pr merge ...` 나 `--repo <owner/repo>` 로 적는다. " +
  "머지 큐가 머지하지 않으면 그 이유를 풀고, 그래도 직접 머지해야 하면 사용자에게 맡긴다."

// 원격 주소나 [HOST/]OWNER/REPO 의 끝 두 조각. GitHub 은 대소문자를 구분하지 않는다
function slugOf(value: string): string | null {
  return /(?<![^/:])([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(value.trim())?.[1].toLowerCase() ?? null
}

type MergeCall = { named: string | null }

// gh 뒤의 낱말이 PR 을 머지하는 호출이면 명령에 적힌 저장소의 slug 를 낸다. 적지 않았거나 변수라 모르면 named 가 null 이다
function mergeCall(args: string[]): MergeCall | null {
  const positionals: string[] = []
  let repo: string | undefined
  for (let i = 0; i < args.length; i++) {
    const word = args[i]
    const attached = /^(?:--repo=|-[dmrs]*R=?)(.+)$/.exec(word)
    if (attached) repo = attached[1]
    else if (/^(?:--repo|-[dmrs]*R)$/.test(word)) repo = args[++i]
    else if (VALUE_FLAG.test(word)) i++
    else if (NOT_MERGING.has(word)) return null
    else if (!word.startsWith("-")) positionals.push(word)
  }
  if (positionals[0] !== "pr" || positionals[1] !== "merge") return null
  const pull = PULL_URL.exec(positionals[2] ?? "")
  if (pull) return { named: pull[1].toLowerCase() }
  return { named: repo && !/[$`]/.test(repo) ? slugOf(repo) : null }
}

// dir 에서 named 의 PR 을 머지하면 머지 큐를 건너뛰는가. git 을 부르므로 같은 저장소는 한 번만 묻는다
function queueBypass(): (dir: string, named: string | null) => boolean {
  const rootOf = rootFinder((dir) => {
    const root = createRoot(dir)
    return root && repoUsesOrch(root) ? root : null
  })
  const origins = new Map<string, string | null>()
  return (dir, named) => {
    const root = rootOf(dir)
    if (root === null || named === null) return root !== null
    let slug = origins.get(root)
    if (slug === undefined) {
      const origin = git(root, ["remote", "get-url", "origin"], { timeoutMs: 3_000 })
      slug = origin.code === 0 ? slugOf(origin.stdout) : null
      origins.set(root, slug)
    }
    return slug === named
  }
}

// `cd a; cd b; ...` 는 cd 마다 옮긴 폴더와 옮기지 못한 폴더로 갈려 폴더의 수가 두 배로 는다.
// 이보다 많으면 없는 폴더를 뺀다. 없는 폴더로는 옮길 수 없고 거기서는 머지도 되지 않는다
const MANY_FOLDERS = 32

// cd 의 옵션(-L, -P, -e, -@)과 `--` 를 건너뛴 첫 인자. `cd -` 의 `-` 는 옵션이 아니다
function cdTarget(args: string[]): string | undefined {
  const at = args.findIndex((word) => !/^-[LPe@]+$/.test(word))
  return args[at] === "--" ? args[at + 1] : args[at]
}

export function mergesDirectly(command: string, cwd: string): boolean {
  const text = stripRedirects(stripHeredocs(command))
  const masked = mask(text)
  const parts = pieces(masked)
  // 변수처럼 대상을 모르면 세션 폴더로 본다
  const move = (dir: string, target: string | undefined) => (!target || target === "-" || /[$`]/.test(target) ? cwd : enterFolder(dir, target))
  const bypassesQueue = queueBypass()
  const exists = new Map<string, boolean>()
  const real = (dirs: Set<string>): Set<string> => {
    if (dirs.size <= MANY_FOLDERS) return dirs
    for (const dir of dirs) if (!exists.has(dir)) exists.set(dir, existsSync(dir))
    return new Set([...dirs].filter((dir) => exists.get(dir)))
  }
  // now 는 지금 명령이 돌 수 있는 폴더, before 는 이어 온 `&&` 가운데 하나가 실패했을 때 남아 있을 폴더다
  let now = new Set([cwd])
  let before = new Set<string>()
  // 열린 괄호마다 들어가기 전의 상태를 쌓아 두고, 닫힐 때 되돌린다
  const outer: [Set<string>, Set<string>][] = []
  for (const [index, { join, start, end }] of parts.entries()) {
    if (join !== "&&" && !PIPE.has(join) && before.size > 0) {
      now = real(new Set([...now, ...before]))
      before = new Set()
    }
    const shape = masked.slice(start, end)
    for (const _ of shape.matchAll(/\(/g)) outer.push([now, before])
    // 가린 글에서 주석은 공백이다. 조각 끝의 주석을 떼어 주석 속 --help 를 옵션으로 읽지 않는다
    const { words, chdirs } = commandCall(text.slice(start, start + shape.trimEnd().length))
    if (words[0] === "cd") {
      const target = cdTarget(words.slice(1))
      const moved = [...now].map((dir) => move(dir, target))
      // 파이프에 물린 cd 는 subshell 에서 돌아 뒤 명령의 폴더를 바꾸지 않는다
      if (!PIPE.has(join) && !PIPE.has(parts[index + 1]?.join)) {
        // `a || cd X` 는 cd 없이도 성공해 이어진 `&&` 뒤가 원래 폴더에서 돌 수 있다
        before = real(new Set([...before, ...now]))
        now = real(new Set(join === "||" ? [...now, ...moved] : moved))
      }
    } else if (/(?:^|\/)gh$/.test(words[0] ?? "")) {
      const call = mergeCall(words.slice(1))
      if (call && [...now].some((dir) => bypassesQueue(chdirs.reduce(move, dir), call.named))) return true
    }
    for (const _ of shape.matchAll(/\)/g)) [now, before] = outer.pop() ?? [now, before]
  }
  return false
}

// 훅 입력을 읽어 막을 때만 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export function main(readInput?: () => string): number {
  const invocation = hookInvocation(readInput?.())
  if (invocation && mergesDirectly(invocation.command, invocation.cwd)) {
    const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: REASON }
    process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n")
  }
  return 0
}

if (directRun(import.meta)) main()
