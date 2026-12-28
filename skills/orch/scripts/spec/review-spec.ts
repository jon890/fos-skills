// 리뷰 worker 지시서를 PR 번호로 만든다. templates/spec-review.md 를 PR 메타데이터로 채워 지시서 폴더에 쓴다.
// 사용법: orch spec review <PR> [--repo DIR] [--specs-dir DIR] [--out FILE] [--impl-agent claude|codex|grok] [--review-worker] [--force]
//
//     <PR>           리뷰할 PR 번호(`#12` 도 받는다)
//     --specs-dir    지시서 폴더. 주지 않으면 진입점이 설정(finish.specs_dir)이나 기본 폴더로 채운다
//     --out          만들 파일. 기본은 <지시서 폴더>/spec-review-pr-<N>.md. 같은 PR 을 다시 리뷰하면 `-<꼬리>` 를 붙인다(lib/review/review.ts 의 이름 규칙).
//                    파일 이름이 spec-review-pr-<N>-<꼬리>.md 꼴이면 branch 값이 review/pr-<N>-<꼬리> 가 된다. 아니면 review/pr-<N> 이다
//     --impl-agent   구현 worker 의 제공자. 영구 이력에서 구현 worker 를 못 찾을 때(직접 띄운 PR, 이력 도입 전)나 클라우드 기록과 맥의 이력이 다를 때만 준다
//     --review-worker 믿는 봇이나 리뷰 CI(review_checks)가 있어도 리뷰 worker 지시서를 만든다
//     --force        있는 파일을 덮어쓴다. 코디네이터가 채운 「배경」 을 잃으므로 기본은 거부한다. 같은 리뷰 브랜치를 다시 쓰는 용도라 브랜치 중복도 보지 않는다
//
// 채우는 것(lib/review/review-spec.ts 가 소유): PR 번호, 제목, `리뷰 PR:`·`브랜치: review/pr-<N>[-<꼬리>]` 줄, 공통 지시서 경로,
//     구현 worker 의 제공자와 다른 제공자이고 구현 모델과 같은 등급 이상인 `worker 선택:` 줄. 구현 worker 는 PR 에 연결된 클라우드 작업이고, 없으면 영구 이력에서 브랜치가 PR head 인 가장 늦은 행이다(lib/review/implementation-history.ts).
//     「범위」 절은 첫 리뷰면 PR 전체 diff, 파일 이름에 꼬리가 있는 재리뷰면 앞 지적의 반영 여부와 그 뒤 바뀐 줄이다. 전체 재리뷰는 코디네이터가 그 절을 고쳐 고른다.
// 남기는 것: 「배경」 의 첫 줄과 「특히 볼 것」 절의 `{{채울 것: …}}` 자리표시 둘. 코디네이터가 채운다. 남아 있으면 spec-lint 가 `채움` 경고를 낸다.
// 만든 지시서는 `orch spec lint` 가 막지 않는다(리뷰 지시서라 루프 검사를 하지 않고, review 행의 정해진 worker 를 쓴다).
//
// 출력 줄:
//     REVIEW-SPEC <파일>                              만들었다. 종료 코드 0
//     REVIEW-SPEC-WORKER impl=<구현> review=<리뷰>    고른 제공자와 모델
//     REVIEW-SPEC-FILL <설명>; <설명>                  코디네이터가 채울 자리표시(만든 파일에 남아 있다)
//     REVIEW-SPEC-WARN <이유>                         만들었지만 알릴 것(PR 이 열려 있지 않다, 구현 이력의 제공자가 둘 이상이다, 구현 모델의 등급을 모른다)
//     REVIEW-SPEC-EXISTS <파일>                       이미 있어 만들지 않았다. 종료 코드 1
//     REVIEW-SPEC-BOT-WAIT #<PR> 봇 리뷰 대기 (<봇>)  봇이 리뷰한다. 지시서 없이 종료 코드 0
//     REVIEW-SPEC-CI-WAIT #<PR> 리뷰 CI 대기 (<체크>) 리뷰 CI 가 리뷰한다. 지시서 없이 종료 코드 0. 봇과 체크가 함께 있으면 두 줄을 낸다
//     REVIEW-SPEC-FAIL <이유>                         PR 을 읽지 못했거나 구현 worker 를 모르거나 구현 모델 이상인 리뷰 후보가 없거나 틀이 맞지 않거나 같은 이름의 리뷰 브랜치가 이미 있다. 종료 코드 1
// 사용법 오류는 2 다.

import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { bundleRoot } from "../lib/bundle.ts"
import { autoMergeConfig } from "../lib/pr/auto-merge.ts"
import { loadConfig } from "../lib/config.ts"
import { failureText, github } from "../lib/github/port.ts"
import { makeFolder } from "../lib/folder-place.ts"
import { git, mainCheckout } from "../lib/git.ts"
import { oneLine } from "../lib/output.ts"
import { pathOf } from "../lib/paths.ts"
import { shQuote } from "../lib/py.ts"
import { MODEL_TABLE } from "../core/model-table.ts"
import { implementationOf, type Implementation } from "../lib/review/implementation-history.ts"
import { fillReviewSpec, isRereviewFile, reviewBranchFor, reviewerFor, reviewFloorOf, unfilled } from "../lib/review/review-spec.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { SPEC_HELP, specNext } from "../lib/help/spec.ts"

const HELP = SPEC_HELP["spec review"]
const USAGE = usageLine(HELP)

// 같은 이름의 브랜치가 이미 있는 곳. 로컬 브랜치(워크트리에 체크아웃된 것 포함)와 원격 추적 브랜치(마지막 fetch 기준, 네트워크는 부르지 않는다)를 본다. 없으면 null 이다
function branchTaken(repo: string, branch: string): string | null {
  if (git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).code === 0) return "로컬 브랜치"
  const remotes = git(repo, ["remote"])
  if (remotes.code !== 0) return null
  for (const remote of remotes.stdout.split("\n").filter((line) => line)) {
    if (git(repo, ["show-ref", "--verify", "--quiet", `refs/remotes/${remote}/${branch}`]).code === 0) return `원격 추적 브랜치 ${remote}/${branch}`
  }
  return null
}

type View = { number: number; title: string; url: string; headRefName: string; state: string }

export function main(argv: string[]): number {
  const options = {
    pr: { type: "string" },
    repo: { type: "string" },
    "specs-dir": { type: "string" },
    out: { type: "string" },
    "impl-agent": { type: "string" },
    "review-worker": { type: "boolean" },
    force: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  } as const
  let values
  let positionals: string[]
  try {
    const parsed = parseArgs({ args: expandArgs(argv, options), options, allowPositionals: true })
    values = parsed.values
    positionals = parsed.positionals
  } catch (e) {
    process.stderr.write(`${USAGE}\nreview-spec: ${(e as Error).message}\n`)
    return 2
  }
  if (values.help) {
    process.stdout.write(`${renderHelp(HELP)}\n`)
    return 0
  }
  const given = values.pr ?? positionals[0]
  const number = /^#?([1-9]\d*)$/.exec(given ?? "")?.[1]
  if (!number || positionals.length > (values.pr ? 0 : 1)) {
    process.stderr.write(`${USAGE}\nreview-spec: PR 번호 하나를 준다\n`)
    return 2
  }
  if (values["impl-agent"] && !["claude", "codex", "grok"].includes(values["impl-agent"])) {
    process.stderr.write(`${USAGE}\nreview-spec: --impl-agent 는 claude, codex, grok 가운데 하나다\n`)
    return 2
  }
  const fail = (reason: string): number => {
    process.stdout.write(`REVIEW-SPEC-FAIL ${oneLine(reason)}\n`)
    return 1
  }
  const repo = mainCheckout(resolve(values.repo ?? process.cwd()))
  if (!values["review-worker"]) {
    try {
      // 믿는 봇이나 리뷰 CI 가 있으면 그 결과를 기다린다. 지시서와 GitHub 조회는 하지 않는다
      const review = autoMergeConfig(loadConfig(repo)).review
      if (review && (review.checks.length > 0 || review.trustedBots)) {
        if (review.trustedBots) process.stdout.write(`${specNext(`REVIEW-SPEC-BOT-WAIT #${number} 봇 리뷰 대기 (${review.trustedBots.map((bot) => bot.login).join(", ")})`)}\n`)
        if (review.checks.length > 0) process.stdout.write(`${specNext(`REVIEW-SPEC-CI-WAIT #${number} 리뷰 CI 대기 (${review.checks.join(", ")})`)}\n`)
        return 0
      }
    } catch (e) {
      return fail((e as Error).message)
    }
  }
  const viewed = github().pulls.viewJson(number, "number,title,url,headRefName,state", { cwd: repo })
  if (!viewed.ok) return fail(`PR #${number} 를 읽지 못했다: ${failureText(viewed.failure)}`)
  const pr = viewed.value as View
  if (typeof pr?.number !== "number" || !pr.headRefName) return fail(`PR #${number} 의 응답에 번호나 브랜치가 없다`)

  let history: Implementation
  try {
    history = implementationOf(repo, pr.number, pr.headRefName)
  } catch (e) {
    return fail((e as Error).message)
  }
  const agent = values["impl-agent"] ?? history.found?.agent
  if (!agent)
    return fail(
      `${history.unsure ? "클라우드 기록과 맥의 이력에 있는 제공자가 달라 구현 worker 를 정하지 못했다" : "구현 worker 를 이력에서 찾지 못했다"}(브랜치 ${pr.headRefName}). --impl-agent claude|codex|grok 로 구현한 제공자를 알려 준다. 클라우드에서 시작한 작업은 지시서와 다른 모델일 수 있으니 orch worker cloud-list 의 모델을 본다`,
    )
  const floor = reviewFloorOf(history.all, MODEL_TABLE)
  const reviewer = reviewerFor(agent, MODEL_TABLE, floor)
  if (!reviewer)
    return fail(
      floor
        ? `구현 모델 ${floor.worker.model} 과 같은 등급 이상인 다른 제공자의 리뷰 후보가 없다. orch routing models --grades 로 등급 표를 확인한다`
        : `구현 worker 의 제공자 ${agent} 는 다른 제공자를 정할 수 없다. 지시서를 직접 쓴다`,
    )
  const implementer = values["impl-agent"] && values["impl-agent"] !== history.found?.agent ? { agent: values["impl-agent"], model: null, effort: null, dispatch: "-" } : history.found!

  const specsDir = resolve(values["specs-dir"] ?? pathOf("specs", repo))
  const file = resolve(values.out ?? join(specsDir, `spec-review-pr-${pr.number}.md`))
  if (existsSync(file) && !values.force) {
    process.stdout.write(`${specNext(`REVIEW-SPEC-EXISTS ${file}`)}\n`)
    return 1
  }
  const branch = reviewBranchFor(pr.number, file)
  const taken = values.force ? null : branchTaken(repo, branch)
  if (taken) return fail(`리뷰 브랜치 ${branch} 가 이미 있다(${taken}). 같은 이름이면 launch 가 띄우지 못한다. --out 파일 이름에 다른 꼬리를 줘서(spec-review-pr-${pr.number}-<꼬리>.md) 다시 만든다`)
  let text: string
  try {
    const template = readFileSync(process.env.SPEC_REVIEW_TEMPLATE || join(bundleRoot(), "templates", "spec-review.md"), "utf8")
    text = fillReviewSpec(template, { number: pr.number, title: pr.title, url: pr.url, specsDir, branch, rereview: isRereviewFile(pr.number, file), implementer, reviewer })
  } catch (e) {
    return fail((e as Error).message)
  }
  makeFolder(dirname(file))
  writeFileSync(file, text, "utf8")
  process.stdout.write(`REVIEW-SPEC ${file}\n`)
  process.stdout.write(`REVIEW-SPEC-WORKER impl=${implementer.agent}${implementer.model ? `/${implementer.model}` : ""} review=${reviewer.agent}/${reviewer.model}/${reviewer.effort}\n`)
  // 띄우기도 같은 기록을 보므로 알려 준 값을 다시 준다
  const launch = history.unsure ? `. 띄울 때는 --impl-agent 를 다시 준다: orch worker launch --spec ${shQuote(file)} --name ${branch.replaceAll("/", "-")} --impl-agent ${implementer.agent}` : ""
  process.stdout.write(`${specNext(`REVIEW-SPEC-FILL ${unfilled(text).join("; ")}`)}${launch}\n`)
  if (!floor) process.stdout.write(`REVIEW-SPEC-WARN 구현 모델의 등급을 몰라 리뷰 모델을 맞추지 못했다. 구현 모델보다 낮지 않은지 확인한다\n`)
  else if (floor.worker.model !== implementer.model) process.stdout.write(`REVIEW-SPEC-WARN 같은 브랜치를 만든 가장 높은 모델 ${floor.worker.model} 의 등급에 맞춰 골랐다\n`)
  if (pr.state !== "OPEN") process.stdout.write(`REVIEW-SPEC-WARN PR #${pr.number} 의 상태가 ${pr.state} 다\n`)
  if (!values["impl-agent"] && history.agents.length > 1) process.stdout.write(`REVIEW-SPEC-WARN 구현 이력의 제공자가 둘 이상이다(${history.agents.join(", ")}). ${agent} 를 기준으로 골랐다\n`)
  return 0
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
