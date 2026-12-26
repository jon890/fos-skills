#!/usr/bin/env node
// `survey_git.ts --json` 결과의 로컬 브랜치를 지운다. 기본은 dry-run 이다.
//
// 사용법:
//   delete_branches.ts SURVEY_JSON [--only merged pr-merged ...] [--branch REPO:NAME ...] [--apply]
//
// SURVEY_JSON 은 `survey_git.ts --json` 을 저장한 파일이고, `-` 이면 표준 입력을 읽는다.
// --only 로 지울 분류를 고른다. 기본은 merged 다.
//   merged     "삭제 후보(-d)". 브랜치가 이미 없거나 지금 끝 커밋이 조사 JSON 의 tip 과 다르면 `유지` 로 보인다. 같으면 `git branch -d` 를 쓰고, `not fully merged` 로 거절되면
//              조사 JSON 의 tip 과 `git rev-parse` 가 같고 `merge-base --is-ancestor <브랜치> <base>` 가 0 일 때만 -D 를 쓴다.
//   pr-merged  "PR 머지됨(-D)". 실행 직전 `git rev-parse` 가 조사 JSON 의 tip 과 같을 때만 -D 를 쓴다.
// 시간 초과나 읽을 수 없는 저장소처럼 git 이 답하지 못하면 브랜치가 없거나 base 에 포함되지 않은 것으로 보지 않는다. 지우지 않고 `확인하지 못함` 과 이유를 보인다.
// --branch REPO:NAME 은 그 저장소의 그 브랜치만 처리한다(거듭 줄 수 있다). 워크트리를 지운 뒤 그 워크트리가 체크아웃했던 브랜치만 같은 승인 범위로 지울 때 쓴다.
//   REPO 는 조사 JSON 의 `repo` 경로와 같은 저장소 경로다. 브랜치 이름에는 `:` 가 못 들어가므로 마지막 `:` 앞이 저장소, 뒤가 브랜치다.
//   저장소를 함께 받는 것은 다른 저장소에 같은 이름의 머지된 브랜치가 있어도 승인받지 않은 쪽을 지우지 않기 위해서다.
//   조사 JSON 에 없는 쌍(아직 다른 워크트리가 체크아웃 중이거나 후보가 아니다)은 `유지` 로 이유와 함께 보인다. 형식이 틀리면 종료 코드 2 다.
// 그 밖의 분류와 `gh 확인 실패`(pr_state 가 error) 는 건드리지 않는다. 원격 브랜치는 지우지 않는다.
// --apply 가 없으면 아무것도 바꾸지 않고 무엇을 할지만 보인다.
//
// 종료 코드: 0 실패 없음, 1 실패나 확인하지 못한 브랜치가 하나라도 있음, 2 입력 오류.

import { readArgs, type Entry } from "./cli.ts"
import { gitRun, isMain, readInput, rstrip, type RunResult, write } from "./io.ts"
import { pyHead, pyStrCompare } from "./kit/py.ts"
import { abspath, loadJson } from "./pylike.ts"

const USAGE = `usage: delete_branches.ts [-h]
                          [--only {merged,pr-merged} [{merged,pr-merged} ...]]
                          [--branch REPO:NAME] [--apply]
                          survey_json
`

// argparse 가 만든 도움말(80칸)과 같다. 옵션 이름 대신 파일 이름이 .ts 다
const HELP = `${USAGE}
\`survey_git.py --json\` 결과의 로컬 브랜치를 지운다. 기본은 dry-run 이다.

positional arguments:
  survey_json

options:
  -h, --help            show this help message and exit
  --only {merged,pr-merged} [{merged,pr-merged} ...]
  --branch REPO:NAME    그 저장소의 그 브랜치만 처리한다. 거듭 줄 수 있다
  --apply
`

const CLASS_BY_OPTION: Record<string, string> = { merged: "삭제 후보(-d)", "pr-merged": "PR 머지됨(-D)" }

const ENTRY: Entry = {
  prog: "delete_branches.ts",
  usage: USAGE,
  help: HELP,
  spec: {
    options: [
      { name: "only", value: true, plus: true, choices: Object.keys(CLASS_BY_OPTION).sort(pyStrCompare) },
      { name: "branch", value: true, append: true },
      { name: "apply", value: false },
    ],
    positionals: [{ name: "survey_json", nargs: 1 }],
  },
}

type Json = Record<string, any>
export type Result = { repo: string; branch: string; status: string; detail: string; unread?: true }

const result = (repo: string, branch: string, status: string, detail = ""): Result => ({ repo, branch, status, detail })

const git = (repo: string, ...args: string[]) => gitRun(repo, args, { timeoutSec: 60 })

// 지우지 않는 이유. unread 면 git 이 답하지 못해 확인하지 못한 것이다
type Block = { why: string; unread?: true }

const unread = (what: string, done: RunResult): Block => ({ why: `${what} 확인하지 못함: ${done.stderr.trim().split("\n")[0] || `git 종료 코드 ${done.code}`}`, unread: true })

const keep = (repo: string, branch: string, block: Block, before = ""): Result => ({ ...result(repo, branch, "유지", before + block.why), ...(block.unread && { unread: true }) })

// 브랜치의 끝 커밋이 조사 때와 같으면 null, 아니면 지우지 않는 이유
function tipBlock(repo: string, br: Json): Block | null {
  const ref = `refs/heads/${br.name}`
  const head = git(repo, "rev-parse", "--verify", "--quiet", ref)
  if (head.code === 1) {
    // rev-parse 는 참조 파일이 깨졌거나 읽을 권한이 없어도 없는 브랜치처럼 1 로 끝난다.
    // show-ref --exists 는 없으면 2, 읽지 못하면 1 이다. git 2.43 부터 있고, 그 앞 버전은 129(모르는 옵션)라 rev-parse 의 답을 따른다
    const found = git(repo, "show-ref", "--exists", ref)
    return found.code === 2 || found.code === 129 ? { why: "브랜치가 없다" } : unread("브랜치가 있는지", found)
  }
  if (head.code !== 0) return unread("브랜치가 있는지", head)
  const now = head.stdout.trim()
  return now === br.tip ? null : { why: `tip 불일치(조사 ${pyHead(br.tip, 8)}, 지금 ${pyHead(now, 8)})` }
}

// `-d` 가 거절된 뒤 -D 로 갈 수 있으면 null, 아니면 지우지 않는 이유
function forceBlock(repo: string, base: string, br: Json): Block | null {
  const moved = tipBlock(repo, br)
  if (moved) return moved
  const anc = git(repo, "merge-base", "--is-ancestor", `refs/heads/${br.name}`, base)
  if (anc.code === 0) return null
  return anc.code === 1 ? { why: `${base} 에 포함되지 않음` } : unread(`${base} 에 포함됐는지`, anc)
}

// 브랜치 하나를 처리한다. status: 삭제, 삭제 예정, 유지, 건드리지 않음, 실패
export function processBranch(repo: string, base: string, br: Json, only: string[], apply: boolean): Result {
  const name = br.name
  const cls = br.class
  const selected = new Set(only.map((o) => CLASS_BY_OPTION[o]))
  if (br.pr_state === "error") return result(repo, name, "건드리지 않음", "gh 확인 실패")
  if (!selected.has(cls)) return result(repo, name, "건드리지 않음", `분류 ${cls ?? "None"}`)
  if (!br.tip) return result(repo, name, "유지", "조사 JSON 에 tip 이 없다")

  if (cls === "PR 머지됨(-D)") {
    const moved = tipBlock(repo, br)
    if (moved) return keep(repo, name, moved)
    if (!apply) return result(repo, name, "삭제 예정", "-D (PR 머지됨, tip 일치)")
    const done = git(repo, "branch", "-D", name)
    return result(repo, name, done.code === 0 ? "삭제" : "실패", done.code === 0 ? "-D" : done.stderr.trim())
  }

  // 삭제 후보(-d). 조사 뒤 커밋이 올라간 브랜치는 -d 가 추적 브랜치 기준으로 성공할 수 있어 처음부터 tip 을 맞춘다
  const moved = tipBlock(repo, br)
  if (moved) return keep(repo, name, moved)
  if (!apply) {
    const block = forceBlock(repo, base, br)
    return { ...result(repo, name, "삭제 예정", `-d${block ? ` (거절되면 유지: ${block.why})` : ""}`), ...(block?.unread && { unread: true }) }
  }
  let done = git(repo, "branch", "-d", name)
  if (done.code === 0) return result(repo, name, "삭제", "-d")
  if (!done.stderr.includes("not fully merged")) return result(repo, name, "실패", done.stderr.trim())
  const block = forceBlock(repo, base, br)
  if (block) return keep(repo, name, block, "-d 거절, ")
  done = git(repo, "branch", "-D", name)
  return result(repo, name, done.code === 0 ? "삭제" : "실패", done.code === 0 ? "-d 거절 뒤 -D (tip 일치, base 에 포함)" : done.stderr.trim())
}

// `REPO:NAME` 을 [저장소, 브랜치] 로 쪼갠다. 마지막 `:` 에서 가른다. 형식이 틀리면 null 이다
export function parseBranchArg(text: string): [string, string] | null {
  const at = text.lastIndexOf(":")
  if (at <= 0 || at === text.length - 1) return null
  return [text.slice(0, at), text.slice(at + 1)]
}

// pairs 가 있으면 그 [저장소, 브랜치] 쌍만 처리하고, 조사 JSON 에서 찾지 못한 쌍은 `유지` 로 알린다
export function run(survey: Json[], only: string[], apply: boolean, pairs?: [string, string][]): Result[] {
  const results: Result[] = []
  const key = (repo: string, name: string) => `${abspath(repo)}\0${name}`
  const wanted = pairs ? new Set(pairs.map(([r, n]) => key(r, n))) : null
  const seen = new Set<string>()
  for (const repo of survey) {
    for (const br of repo.branches) {
      if (wanted && !wanted.has(key(repo.repo, br.name))) continue
      seen.add(key(repo.repo, br.name))
      results.push(processBranch(repo.repo, repo.base, br, only, apply))
    }
  }
  if (pairs) for (const [r, n] of pairs) if (!seen.has(key(r, n))) results.push(result(r, n, "유지", "조사 JSON 에 없다(후보가 아니거나 다른 워크트리가 체크아웃 중이다)"))
  return results
}

export function main(argv: string[]): number {
  const args = readArgs(argv, ENTRY)
  if (typeof args === "number") return args
  const only = (args.options.only as string[] | undefined) ?? ["merged"]
  const apply = args.options.apply === true
  const branchArgs = args.options.branch as string[] | undefined
  const pairs = branchArgs?.map((text) => ({ text, pair: parseBranchArg(text) }))
  const badPair = pairs?.find((p) => p.pair === null)
  if (badPair) {
    write(2, `입력 오류: --branch 는 REPO:NAME 꼴이다(저장소 경로, 콜론, 브랜치 이름 순서)(받은 값 ${badPair.text})\n`)
    return 2
  }
  let survey: Json[]
  try {
    const loaded = loadJson(readInput(args.positionals.survey_json as string))
    if (
      !Array.isArray(loaded) ||
      loaded.some(
        (r) =>
          r === null ||
          typeof r !== "object" ||
          !("repo" in r) ||
          !("base" in r) ||
          !("branches" in r) ||
          typeof r.repo !== "string" ||
          typeof r.base !== "string" ||
          !Array.isArray(r.branches) ||
          r.branches.some(
            (b: unknown) =>
              b === null || typeof b !== "object" || typeof (b as Json).name !== "string" || ((b as Json).tip !== undefined && (b as Json).tip !== null && typeof (b as Json).tip !== "string"),
          ),
      )
    )
      throw new Error("survey_git.ts --json 형식이 아니다")
    survey = loaded
  } catch (error) {
    write(2, `입력을 읽을 수 없다: ${(error as Error).message}\n`)
    return 2
  }

  write(1, apply ? "## 실행\n" : "## dry-run (변경 없음, 실제 삭제는 --apply)\n")
  const results = run(
    survey,
    only,
    apply,
    pairs?.map((p) => p.pair!),
  )
  for (const r of results) write(1, `${rstrip(`[${r.status}] ${r.repo}  ${r.branch}  ${r.detail}`)}\n`)
  const counts = new Map<string, number>()
  for (const r of results) counts.set(r.status, (counts.get(r.status) ?? 0) + 1)
  write(1, "\n## 합계\n")
  for (const key of [...counts.keys()].sort(pyStrCompare)) write(1, `${String(counts.get(key)).padStart(4)}  ${key}\n`)
  return counts.get("실패") || results.some((r) => r.unread) ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
