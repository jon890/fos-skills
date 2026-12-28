// 클라우드 세션에서 시작해도 되는지 판단한다. 켜짐, 저장소 허용, 계정 한도, 맥 전체 동시 수, 앞서 시작한 세션의 시작 확인을 본다.
// 저장소의 클라우드 일을 맡아 도는 상주 루프(cloudKeeper)와, 메인 저장소의 목록에 함께 보일 다른 저장소의 기록(coveredClouds, untrackedClouds)도 여기서 찾는다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「설정」, 「기록과 상태」.
//
// 맥 전체 수  머신 폴더 cloud/active/ 에 클라우드 작업이 있는 orch 루트를 한 파일씩 적고, 그 루트의 기록을 읽어 센다.
//             저장소 경로로 다시 구하면 ORCH_DIR 이 자기 기록을 가리켜 다른 저장소의 작업을 놓친다.
//             루트는 실제 경로로 적는다. 끝 슬래시나 링크를 거친 글자로 적으면 같은 기록이 두 줄이 되어 도는 작업을 두 번 센다.
//             적는 일과 루프가 맞추는 일은 cloud/launch.lock 안에서 한다. 루트가 없어진 줄은 세는 쪽이 잠금 없이도 지운다. 머신 폴더를 지우면 루프가 다시 적을 때까지 그 저장소를 세지 못한다.
import { loadMachineSection } from "../machine/machine-config.ts"
import { cloudSessionExhausted, cloudWeekly, readCodexOrcaLimits } from "../accounts/codex-orca-limits.ts"
import { parseAccountList, selectedCodexAccount } from "../accounts/worker-account.ts"
import { readCodexLimits } from "../accounts/codex-limits.ts"
import { limitClearedAt } from "../worker/limit-cleared.ts"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { basename, dirname, join, posix, resolve } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { sections } from "../../../../../modules/kit/markdown-tables.ts"
import { branchRowNumber } from "../../../../../modules/work-board/pr-rows.ts"
import { parseFeatureStages, type FeatureStage } from "../../core/feature-stages.ts"
import { repoAllowed } from "../../core/issue-text.ts"
import { isObject } from "../../core/json.ts"
import { exhaustedWindows } from "../../core/model-limits.ts"
import { limitsForgotten, readClaudeLimits } from "../accounts/claude-limits.ts"
import { managedClaudeAccount, readAccountList, type ClaudeAccount } from "../accounts/worker-account.ts"
import { expandArgs, optionValue } from "../args.ts"
import { ConfigError } from "../config.ts"
import { handlerFile } from "../coordinator/events.ts"
import { loopStatus, registeredRuns } from "../coordinator/loop.ts"
import { coveredRepos, findMain, registeredCheckouts, resolveRepoArg, unseenMain } from "../coordinator/main-coordinator.ts"
import { loadMachinePolicy, repoIdentity } from "../distribution/multi-mac-policy.ts"
import { locked } from "../flock.ts"
import { real } from "../fs.ts"
import { git, mainCheckout, remoteBranch, repoArgProblem } from "../git.ts"
import { ghRepoFacts } from "../github/gh.ts"
import { machineDir } from "../machine/machine.ts"
import { cloudSettings, type CloudSettings } from "../machine/machine-config.ts"
import { orchDir } from "../paths.ts"
import { FOLDER_MARK, isWorkFolderName, NEW_FOLDER, type WorkFolderName } from "../work-folder.ts"
import { outsideFences } from "../spec/common-rules.ts"
import { confirmProblem } from "../spec/spec-confirm.ts"
import type { SpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { parseCloudActive, type CloudActive } from "./cloud-active.schema.ts"
import { startPhase, unconfirmed } from "./confirm.ts"
import { memoryNote, recallLimits, rememberLimits } from "./limit-memory.ts"
import { ACCOUNT_FIX, cloudFile, cloudOff, cloudRecords, CODEX_ENABLE_FIX, codexEnabled, counted, MAC_FIX, unfinished, workBarred, type CloudRecord } from "./records.ts"
import { existsMoved, keyPath, livePath } from "../folder-paths.ts"
import { folderDoubt, withHeldFolder, visitOther } from "../folder-place.ts"

export { cloudEnabled, codexEnabled, MAC_FIX } from "./records.ts"

// fix 는 기다려도 풀리지 않는 이유를 고칠 방법이다. 없으면 자리나 한도처럼 기다리면 풀릴 수 있다. 클라우드에서만 시작하는 작업(cloud: only)이 기다릴지 정할 때만 쓴다
export type Verdict<T = unknown> = ({ ok: true } & T) | { ok: false; reason: string; fix?: string }

const POLICY_FIX = "머신 정책을 고친다"

// --repo 를 고유 접두로 줄여 쓴 인자도 읽는다. launch-worker 의 옵션 가운데 --re 로 시작하는 것을 모두 둔다
const REPO_OPTIONS = { repo: { type: "string" }, "resume-remote": { type: "boolean" }, "retry-of": { type: "string" } } as const

// 작업의 대상 저장소가 대기 목록을 가진 저장소(queueRepo)인지. 띄우기와 시작 직전 확인이 함께 쓴다.
// 세션, 복사본, PR 추적은 모두 queueRepo 로 돌아, 다른 저장소의 작업을 시작하면 코드가 없는 곳에서 열리고 그 저장소의 cloud.enabled 도 보지 않는다.
// 대상은 띄우기 인자의 --repo 이고, 없으면 띄운 폴더(cwd)의 저장소다. 확인하지 못하면 거절한다
export function cloudTarget(queueRepo: string, request: { args: string[]; cwd: string }): Verdict {
  const given = optionValue(expandArgs(request.args, REPO_OPTIONS), "--repo")
  let target = request.cwd
  if (given !== null) {
    const found = resolveRepoArg(resolve(request.cwd, given))
    if (!found.ok) return { ok: false, reason: `작업의 대상 저장소를 확인하지 못했다: ${found.error}` }
    target = found.repo
  } else if (repoArgProblem(target)) return { ok: false, reason: `작업의 대상 저장소를 확인하지 못했다: 띄운 폴더가 git 작업 트리가 아니다(${target})` }
  const [own, other] = [queueRepo, target].map((path) => real(mainCheckout(path)))
  return own === other ? { ok: true } : { ok: false, reason: `작업의 대상 저장소(${other})가 대기 목록을 가진 저장소(${own})와 달라 맥에서만 띄운다`, fix: MAC_FIX }
}

// 회사 저장소를 보내지 않으려고 머신 설정 work 의 회사 저장소를 먼저 막고, github.com 의 공개 저장소이거나 머신 정책의 owner 가 가진 저장소만 받는다. 확인하지 못하면 거절한다.
// 정책은 비공개 저장소일 때만 필요하다. 읽지 못했으면 소유자를 견줄 수 없어 정책의 오류를 이유로 낸다. 머신 설정 오류처럼 기다려도 풀리지 않는 이유다
export function cloudRepo(repo: string): Verdict<{ slug: string; base: string }> {
  const barred = workBarred(repo)
  if (barred) return { ok: false, ...barred }
  const slug = repoIdentity(repo)
  if (!slug) return { ok: false, reason: "origin 이 github.com 저장소인지 확인하지 못했다", fix: MAC_FIX }
  const facts = ghRepoFacts(repo, slug)
  const policy = loadMachinePolicy()
  const allowed = repoAllowed(facts, policy.ok ? policy.value.owner : "")
  const no = (reason: string, fix?: string) => ({ ok: false as const, reason: `이 저장소에서는 클라우드 세션을 쓸 수 없다: ${reason}`, ...(fix ? { fix } : {}) })
  if (!allowed.ok && allowed.kind === "permanent") return policy.ok ? no(allowed.reason, MAC_FIX) : no(`비공개 저장소인데 ${policy.error}`, policy.missing ? MAC_FIX : POLICY_FIX)
  if (!allowed.ok) return no(allowed.reason)
  if (!facts.defaultBranch) return { ok: false, reason: "저장소의 기본 브랜치를 읽지 못했다" }
  return { ok: true, slug, base: facts.defaultBranch }
}

// 기능 루프에서 구현 한 단계만 맡는 지시서의 단계. 작은 작업이거나 다른 단계가 섞였으면 null 이다
export function cloudStage(meta: SpecFrontmatter): FeatureStage | null {
  if (!meta.loop.spec || meta.loop.plan_handoff) return null
  const stages = parseFeatureStages(meta.loop.stages ?? "")
  return stages?.length === 1 && stages[0].name === "implementation" ? stages[0] : null
}

// loop.stages 에 적힌 차수. 차수를 생략하면 파서가 1/1 로 채우므로 적힌 글을 직접 본다
export function writtenPart(meta: SpecFrontmatter): { part: number; total: number } | null {
  const found = /(?:^|\s)implementation\s+(\d+)\/(\d+)/.exec(meta.loop.stages ?? "")
  return found && { part: Number(found[1]), total: Number(found[2]) }
}

// 맡은 PR 의 번호. 보드의 PR 줄 고르기와 같이 pr_row, 브랜치의 -prN, 적힌 차수 순이다. 근거가 없으면 null 이다.
// 전체 수는 고른 번호가 적힌 차수와 같을 때만 안다
export function stageNumber(meta: SpecFrontmatter): { part: number; total: number | null } | null {
  const written = writtenPart(meta)
  const part = meta.board.pr_row ?? branchRowNumber(meta.branch) ?? written?.part
  return part === undefined ? null : { part, total: written?.part === part ? written.total : null }
}

// 지시서의 pr_base. 앞의 origin/ 은 뗀다. 적지 않았으면 null 이다
export const prBaseOf = (meta: SpecFrontmatter): string | null => meta.pr_base?.replace(/^origin\//, "") || null

// `cloud` 를 적을 수 없는 지시서의 이유. 맥의 워크트리나 보드 진행이 있어야 하거나 스스로 PR 을 열지 못하는 작업이다.
// 독립 검증이 필요한 구현(`merge.verification`)은 막지 않는다. 띄울 때 등록돼 머지를 막고, 검증은 맥의 검증 worker 가 한다. 검증 지시서(`kind: verify`)는 kind 로 막는다.
// pr_base 가 원격에 있는지는 저장소를 받는 featureDocs 가 본다. 그래서 기본 브랜치는 받기만 하고 쓰지 않는다(spec/spec-lint.ts 가 넘긴다)
export function cloudSpecProblems(meta: SpecFrontmatter, _defaultBranch?: string): { path: string[]; text: string }[] {
  const found: { path: string[]; text: string }[] = []
  if (meta.kind !== "work") found.push({ path: ["kind"], text: `${meta.kind} 지시서는 클라우드에 맡길 수 없다. work 만 받는다` })
  if (meta.loop.none === undefined && !cloudStage(meta))
    found.push({
      path: ["loop"],
      text: "기능 루프에서는 구현 단계만 클라우드에 맡길 수 있다. loop.spec 에 확인된 스펙을, loop.stages 에 `implementation 2/3` 처럼 구현만 적고, 스펙, 설계, 계획, 검증, 문서 통합은 맥에서 따로 맡긴다",
    })
  const written = cloudStage(meta) && writtenPart(meta)
  const number = stageNumber(meta)
  if (written && number && number.part !== written.part) {
    const stages = `loop.stages 의 차수는 ${written.part}/${written.total} 다`
    found.push(
      meta.board.pr_row !== undefined
        ? { path: ["board", "pr_row"], text: `board.pr_row 는 ${number.part} 인데 ${stages}. 맡은 PR 의 번호로 둘을 맞춘다` }
        : { path: ["branch"], text: `브랜치 ${meta.branch} 의 PR 번호는 ${number.part} 인데 ${stages}. 맡은 PR 의 번호로 board.pr_row 를 적거나 브랜치 이름을 맞춘다` },
    )
  }
  if (meta.worker.agent === "codex") {
    if (!meta.permissions.includes("push")) found.push({ path: ["permissions"], text: "Codex 클라우드에 push 허락이 없다" })
    // Codex 의 PR 은 맥이 Ready 로 연다. Draft 로 남겨야 하는 일을 받으면 머지 대상이 된다
    if (meta.merge?.draft !== undefined)
      found.push({ path: ["merge", "draft"], text: "Codex 클라우드의 PR 은 Draft 로 열지 못한다. `merge.draft` 를 적은 일은 맥에서 띄우거나 worker.agent 를 claude 로 적는다" })
  } else if (meta.worker.agent !== "claude") found.push({ path: ["worker", "agent"], text: "이 에이전트는 클라우드에 맡길 수 없다" })
  if (!meta.permissions.includes("pr-create")) found.push({ path: ["permissions"], text: "클라우드 작업은 PR 로 끝난다. permissions 에 pr-create 가 없다" })
  if (meta.reserve !== undefined) found.push({ path: ["reserve"], text: "번호 예약은 맥에서만 한다. 예약이 있는 지시서는 클라우드에 맡길 수 없다" })
  return found
}

// 인용과, 문장을 담은 백틱은 지시가 아니라 언급이다. 브랜치 이름 같은 한 낱말의 백틱은 남긴다
const QUOTED = /"[^"]*"|“[^”]*”|`[^`]*\s[^`]*`/g
// 지금 동작이나 조건을 설명하는 문장
const DESCRIBES = /(?:^|\s)(?:지금은|현재|전에는)\s|(?:으면|하면|이면|라면)\s/
// 지시서가 시키는 문장의 끝. `나눈다고`, `나눈다는` 처럼 말을 옮기는 꼴은 뺀다
const END = String.raw`(?:다(?![가-힣])|고(?=\s)(?!\s*있))`
const OPEN = "(?:연|올린|만든|낸)"
const MANY_PRS = new RegExp(
  String.raw`PR\s*(?:을|를)?\s*(?:(?:둘|셋|넷|여럿|(?:두|세|네|여러|[2-9])\s*개)(?:로|으로|를|을)?\s*(?:(?:나눠서?|나누어)\s*)?(?:나눈|쪼갠|${OPEN})|(?:따로|각각|나눠서?|나누어)\s*${OPEN})${END}`,
)
const START = String.raw`(?:최신\s*)?에서\s*(?:시작하|시작한|분기하|분기한)${END}`
const OTHER_PR_BRANCH = new RegExp(String.raw`(?:(?:다른|앞)\s*PR|PR\s*#?\d+|#\d+)\s*의?\s*브랜치\s*${START}`)
// 폴더 경로와 헷갈리지 않게 `브랜치` 라고 적었거나 origin/ 으로 시작하는 이름만 본다
const NAMED_BRANCH = new RegExp(String.raw`(?:\`([\w./-]+)\`|((?:[\w.-]+\/)+[\w.-]+))\s*(브랜치)?\s*${START}`)

// 본문의 첫 절은 세션이 시작 브랜치 하나에서 PR 하나만 열게 하고 작업 지시보다 앞선다. 그와 어긋나는 지시는 조용히 무시되므로 `orch spec lint` 의 경고로 알린다.
// `## 할 일` 의 문장에서 확실한 표현만 찾고, 종류마다 처음 것 하나만 낸다. line 은 1부터 센다
export function cloudOrderNotices(meta: SpecFrontmatter, lines: string[], defaultBranch: string): { line: number; text: string }[] {
  if (!meta.cloud || meta.pr_base) return []
  const own = [defaultBranch, meta.branch]
  const otherStart = (sentence: string): boolean => {
    if (OTHER_PR_BRANCH.test(sentence)) return true
    const found = NAMED_BRANCH.exec(sentence)
    const name = found?.[1] ?? found?.[2]
    return name !== undefined && (found![3] !== undefined || name.startsWith("origin/")) && !own.includes(name.replace(/^origin\//, ""))
  }
  const checks = [
    { asks: (sentence: string) => MANY_PRS.test(sentence), text: "할 일이 PR 여럿을 시키는데 클라우드 세션은 PR 하나만 연다. 지시서를 PR 마다 나눈다" },
    { asks: otherStart, text: `할 일이 다른 브랜치에서 시작하라고 하는데 pr_base 가 없어 세션은 기본 브랜치 ${defaultBranch} 에서 시작한다. 시작할 브랜치를 \`pr_base\` 에 적는다` },
  ]
  const sentences: { line: number; text: string }[] = []
  let tasks = false
  outsideFences(lines).forEach((line, index) => {
    if (/^##\s/.test(line)) tasks = /^##\s+할 일(?:\s|$)/.test(line)
    else if (tasks && !/^\s*>/.test(line))
      for (const text of line
        .replace(QUOTED, " ")
        .replaceAll("**", "")
        .split(/(?<=[.!?])\s+/))
        if (!DESCRIBES.test(text)) sentences.push({ line: index + 1, text })
  })
  return checks.flatMap(({ asks, text }) => {
    const found = sentences.find((sentence) => asks(sentence.text))
    return found ? [{ line: found.line, text }] : []
  })
}

export type FeatureDocs = { spec: string; design: string }

// 세션이 시작하고 PR 의 base 로 쓸 브랜치. pr_base 가 defaultBranch 와 다르면 원격에 있는지 묻는다. 없는 것(fix 있음)과 읽지 못한 것(fix 없음)을 나눈다
export function startBase(repo: string, defaultBranch: string, meta: SpecFrontmatter): Verdict<{ base: string }> {
  const base = prBaseOf(meta) ?? defaultBranch
  if (base === defaultBranch) return { ok: true, base }
  const there = remoteBranch(repo, base)
  if (there === null) return { ok: false, reason: `원격을 읽지 못해 pr_base \`${base}\` 가 있는지 확인하지 못했다` }
  if (there) return { ok: true, base }
  return {
    ok: false,
    reason: `pr_base \`${base}\` 가 원격에 없다`,
    fix: `그 브랜치를 push 하거나 지시서의 pr_base 를 고친 뒤 다시 띄운다. pr_base 를 적지 않으면 기본 브랜치 ${defaultBranch} 에서 시작한다`,
  }
}

// 시작할 브랜치와, 구현 단계 지시서의 스펙과 기술 설계. 지시서 검사와 시작 직전 확인이 함께 쓴다. 작은 작업이면 docs 가 null 이고, pr_base 가 다른 브랜치일 때만 git 을 부른다.
// 세션은 원격의 그 브랜치에서 시작하므로 작업 폴더나 다른 PR 에만 있는 문서는 없는 것으로 본다. repo 가 받아 둔 origin/<base> 를 읽고 새로 받지 않는다.
// 설계의 자리는 lib/board/design-table.ts 와 같다. 스펙 옆의 design.md 이고, 없으면 스펙의 `## 기술 설계` 절이다.
// at 은 세션이 시작할 커밋이다. 주면 origin/<base> 대신 그 커밋의 문서를 읽는다. 이유에는 브랜치 이름을 그대로 적는다
export function featureDocs(repo: string, defaultBranch: string, meta: SpecFrontmatter, at?: string): Verdict<{ docs: FeatureDocs | null }> {
  const start = startBase(repo, defaultBranch, meta)
  if (!start.ok) return start
  const { base } = start
  if (!cloudStage(meta)) return { ok: true, docs: null }
  const given = meta.loop.spec!
  const spec = posix.normalize(given)
  if (/^(?:\/|~|\.\.(?:\/|$))/.test(spec)) return { ok: false, reason: `스펙 \`${given}\` 이 저장소 안의 경로가 아니다`, fix: "loop.spec 에 저장소 루트에서 시작하는 상대경로를 적는다" }
  const ref = `origin/${base}`
  const from = at ?? ref
  if (git(repo, ["rev-parse", "--verify", "-q", `${from}^{commit}`]).code !== 0) return { ok: false, reason: `${ref} 를 읽지 못해 스펙과 기술 설계를 확인하지 못했다` }
  const read = (path: string): string | null => {
    if (git(repo, ["cat-file", "-t", `${from}:${path}`]).stdout.trim() !== "blob") return null
    const shown = git(repo, ["show", `${from}:${path}`])
    return shown.code === 0 ? shown.stdout : null
  }
  const text = read(spec)
  if (text === null) return { ok: false, reason: `스펙 \`${spec}\` 이 ${ref} 에 없다`, fix: `스펙을 ${base} 에 머지하고 \`git fetch\` 한 뒤 다시 띄운다` }
  if (confirmProblem(text)) return { ok: false, reason: `스펙 \`${spec}\` 의 제목 아래에 올바른 \`확인: YYYY-MM-DD\` 줄이 없다`, fix: `사용자가 확인한 스펙을 ${base} 에 머지한 뒤 다시 띄운다` }
  const design = posix.join(posix.dirname(spec), "design.md")
  if (read(design) !== null) return { ok: true, docs: { spec, design } }
  if (sections(text).get("기술 설계")) return { ok: true, docs: { spec, design: spec } }
  return { ok: false, reason: `기술 설계 \`${design}\` 가 ${ref} 에 없고 스펙에도 \`## 기술 설계\` 절이 없다`, fix: `기술 설계를 ${base} 에 머지하고 \`git fetch\` 한 뒤 다시 띄운다` }
}

export type CloudAccount = ClaudeAccount & { configDir: string }

function accountIn(settings: CloudSettings, list: unknown): Verdict<{ account: CloudAccount }> {
  if (!settings.account) return { ok: false, reason: "머신 설정 cloud.account 가 없다", fix: ACCOUNT_FIX }
  const account = managedClaudeAccount(settings.account, list)
  // 목록을 읽지 못한 것은 다음에 풀릴 수 있다
  return account ? { ok: true, account } : { ok: false, reason: "머신 설정 cloud.account 의 Claude 계정을 Orca 에서 찾지 못했다", ...(isObject(list) ? { fix: ACCOUNT_FIX } : {}) }
}

// 정해 둔 계정만 찾는다. 한도는 보지 않으므로 Claude 계정만 읽는다. 한도까지 읽으면 Orca 가 25초까지 걸릴 수 있다
export function cloudAccount(): Verdict<{ account: CloudAccount }> {
  try {
    const settings = cloudSettings()
    return accountIn(settings, settings.account ? readAccountList("claude") : null)
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    return { ok: false, reason: error.message, fix: "머신 설정을 고친다" }
  }
}

// 메뉴를 여는 것만으로는 읽지 않는다. 화면에 다른 컴퓨터의 작업이 떠 있으면 메뉴는 그 컴퓨터의 값만 보인다(2026-12-24 확인)
const REFRESH_HINT = "다시 읽으려면 Orca 창 아래의 사용량 메뉴를 열고, 컴퓨터가 이 맥이 아니면 이 맥을 고른 뒤, Claude 줄을 펼친다"

// 정해 둔 계정의 한도. 5시간 한도와 그 모델의 주간 한도를 다 썼거나, 전체나 그 모델의 주간 사용량이 기준을 넘었거나, 읽지 못하면 거절한다.
// 이 계정은 맥이 쓰는 활성 계정이 아닐 때가 많아 하루 안에 읽은 마지막 값까지 쓴다.
// Orca 가 이 계정의 값을 잊었을 때만 기억해 둔 값을 같은 기준으로 쓰고, 그 사실을 limitsNote 나 거절 이유에 적는다
export function cloudLimits(settings: CloudSettings, model: string, now: number, data: unknown = undefined): Verdict<{ account: CloudAccount; limitsNote: string | null }> {
  const list = data === undefined ? readAccountList() : data
  const found = accountIn(settings, list)
  if (!found.ok) return found
  const account = found.account
  const rateLimits = isObject(list) ? list.rateLimits : null
  const read = (from: unknown) => readClaudeLimits(account, from, now, { idle: true })(model)
  let evidence = read(rateLimits)
  let limitsNote: string | null = null
  if (!evidence.unknown) rememberLimits(settings.account!, rateLimits, now)
  else if (limitsForgotten(rateLimits, settings.account!)) {
    const memory = recallLimits()
    const remembered = memory ? read(memory.rateLimits) : null
    if (!memory || !remembered || remembered.unknown) return { ok: false, reason: `클라우드용 계정의 사용량을 읽지 못했다(${evidence.unknown}). ${REFRESH_HINT}` }
    evidence = remembered
    limitsNote = memoryNote(memory.readAt)
  }
  const from = limitsNote ? `. ${limitsNote}` : ""
  const used = exhaustedWindows(evidence.windows, now)[0]
  if (used) return { ok: false, reason: `클라우드용 계정의 ${used.label} 한도를 다 썼다${from}` }
  if (evidence.unknown) return { ok: false, reason: `클라우드용 계정의 사용량을 읽지 못했다(${evidence.unknown})` }
  const over = evidence.windows.find((window) => window.label !== "5시간" && window.used !== null && window.used > settings.weeklyLimit)
  if (over) return { ok: false, reason: `클라우드용 계정의 ${over.label} 사용량 ${over.used}% 가 기준 ${settings.weeklyLimit}% 를 넘었다${from}` }
  return { ok: true, account, limitsNote }
}

// ---- 맥 전체 동시 수 ----

const cloudDir = () => join(machineDir(), "cloud")
export const codexDir = (repo: string) => join(cloudDir(), "codex", createHash("sha256").update(real(repo)).digest("hex"))
export const mayHaveCodexJobs = (repo: string) => existsSync(codexDir(repo))
const activeDir = () => join(cloudDir(), "active")
// 이 저장소의 기록 폴더. 실제 경로를 읽지 못하면 적힌 경로다
const activeRoot = (repo: string) => real(orchDir(repo))
// 파일 이름은 폴더를 옮겨도 같은 저장소면 같다
const lineOf = (root: string) => join(activeDir(), `${createHash("sha1").update(keyPath(root)).digest("hex").slice(0, 16)}.json`)

export function withCloudLock<T>(work: () => T): Promise<Awaited<T>> {
  mkdirSync(activeDir(), { recursive: true })
  return locked(join(cloudDir(), "launch.lock"), work) as Promise<Awaited<T>>
}

// withCloudLock 안에서 부른다
export function noteActive(repo: string): void {
  const root = activeRoot(repo)
  writeFileAtomic(lineOf(root), JSON.stringify({ root } satisfies CloudActive), { mode: 0o600 })
}

// 읽지 못했거나 형식이 다르면 null 이다. 루트는 지금 자리로 바꿔 낸다. 그 저장소의 폴더를 정하지 못하면 적힌 대로 내고, 기다리지 않는다
function readActive(file: string): CloudActive | null {
  try {
    const active = parseCloudActive(JSON.parse(readFileSync(file, "utf8")))
    return active && { root: livePath(active.root, { soft: true }) }
  } catch {
    return null
  }
}

// 그 저장소가 폴더 이름을 바꾸는 중이거나 어느 폴더인지 정할 수 없는 이유. 그때는 적힌 자리가 비었어도 줄을 지우지 않는다
const folderUnsure = (root: string): string | null => (isWorkFolderName(basename(root)) && existsSync(dirname(root)) ? folderDoubt(dirname(root)) : null)

// 한 루트의 기록. 그 저장소의 폴더를 정하지 못하면 다시 판단하거나 기다리지 않고, 줄에 적힌 폴더(옮긴 표시가 있으면 새 폴더)의 기록을 읽는다.
// 그런 저장소는 새 작업을 시작하지 못해 기록이 그 폴더에 그대로 있다. 한 저장소 때문에 다른 저장소의 시작까지 막지 않게 하려는 것이다
function recordsAt(root: string): CloudRecord[] {
  const unsure = folderUnsure(root)
  if (unsure === null) return cloudRecords({ root })
  const main = dirname(root)
  const name = existsSync(join(main, NEW_FOLDER, FOLDER_MARK)) ? NEW_FOLDER : (basename(root) as WorkFolderName)
  const folder = join(main, name)
  // 줄은 기록이 있을 때만 적는다. 그 폴더에 기록 파일이 없으면 다른 폴더에 있는 것이라, 빈 목록으로 세지 않는다. 읽는 사이 이름이 바뀌어도 같다
  const kept = () => statSync(folder, { throwIfNoEntry: false })?.isDirectory() === true && withHeldFolder(main, name, () => cloudFile({ root: folder }).read(existsSync))
  const rows = kept() ? withHeldFolder(main, name, () => cloudRecords({ root: folder })) : []
  if (!kept()) throw new Error(unsure)
  return rows
}

// 맥 전체에서 동시 수에 세는 기록. 시작할 때는 withCloudLock 안에서 읽는다. 미리 보는 판단은 잠그지 않고 읽는다
function activeRecords(): Verdict<{ rows: CloudRecord[] }> {
  const rows: CloudRecord[] = []
  // 실제 경로로 바꾸지 않던 때의 줄이 남아 있어도 같은 기록은 한 번만 센다
  const seen = new Set<string>()
  for (const name of readdirSync(activeDir()).filter((entry) => entry.endsWith(".json"))) {
    const file = join(activeDir(), name)
    const active = readActive(file)
    if (!active) return { ok: false, reason: `다른 저장소의 클라우드 작업 자리를 읽지 못했다: ${file}` }
    let { root } = active
    if (!existsSync(root) && folderUnsure(root) === null) {
      // 줄을 읽은 뒤 폴더를 되돌렸으면 저장소가 사라진 것이 아니다
      if (!existsMoved(root)) {
        rmSync(file, { force: true })
        continue
      }
      root = livePath(root, { soft: true })
    }
    if (seen.has(real(root))) continue
    seen.add(real(root))
    try {
      rows.push(...recordsAt(root).filter(counted))
    } catch (error) {
      return { ok: false, reason: `다른 저장소의 클라우드 작업을 셀 수 없다(${root}): ${(error as Error).message}` }
    }
  }
  return { ok: true, rows }
}

export function countActive(): Verdict<{ count: number }> {
  const active = activeRecords()
  return active.ok ? { ok: true, count: active.rows.length } : active
}

// 시작하지 못한 것으로 의심하는 세션이 이만큼이면 새 시작을 미룬다. 하나는 그 세션만의 문제일 때가 많아 다른 일까지 막지 않는다
const SUSPECT_LIMIT = 2

// 자리가 있는지. 실제 한도는 공개된 값이 없고 cloud.max 보다 낮을 수 있다. 시작하지 못한 것으로 의심하는 세션이 SUSPECT_LIMIT 개가 되면 시작을 확인한 수를 상한으로 본다.
// 의심하는 세션도 동시 수에 들어 그동안은 늘 상한을 넘는다. 시작했거나 끝났거나 시도를 다 써서 그보다 줄면 cloud.max 로 돌아간다.
// 첫 신호를 기다리는 세션은 cloud.waiting_max 개까지만 쌓는다. 잇달아 시작한 세션이 실제 한도에 걸려 함께 멈추지 않게 한다
export function roomLeft(settings: CloudSettings, now = Date.now()): Verdict {
  const active = activeRecords()
  if (!active.ok) return active
  const rows = active.rows.filter((row) => !row.codex)
  if (rows.length >= settings.max) return { ok: false, reason: `클라우드 동시 수 ${rows.length}/${settings.max}` }
  const inPhase = (phase: "waiting" | "suspect") => rows.filter((row) => startPhase(row, now) === phase).length
  const suspects = inPhase("suspect")
  const confirmed = rows.filter((row) => row.state !== "starting" && !unconfirmed(row)).length
  if (suspects >= SUSPECT_LIMIT) return { ok: false, reason: `시작을 확인하지 못한 클라우드 세션이 ${suspects}개 있다. 그동안의 상한은 시작을 확인한 ${confirmed}개다` }
  const waiting = inPhase("waiting")
  return waiting >= settings.waitingMax ? { ok: false, reason: `시작 확인을 기다리는 클라우드 세션이 ${waiting}개다. ${settings.waitingMax}개보다 적어지면 시작한다` } : { ok: true }
}

// 이 저장소의 줄로 볼 파일. 파일 이름이 이 저장소의 것이거나(깨져서 읽지 못해도 안다), 다른 글자로 같은 기록 폴더를 가리키는 옛 줄이다.
// 이름으로도 내용으로도 이 저장소의 것이 아닌 줄은 읽지 못해도 건드리지 않는다
function ownLines(repo: string): string[] {
  if (!existsSync(activeDir())) return []
  const root = activeRoot(repo)
  const names = [lineOf(root), lineOf(orchDir(repo))]
  return readdirSync(activeDir())
    .filter((name) => name.endsWith(".json"))
    .map((name) => join(activeDir(), name))
    .filter((file) => {
      if (names.includes(file)) return true
      const active = readActive(file)
      return active !== null && real(active.root) === root
    })
}

// 이 저장소의 줄을 기록에 맞춘다. 셀 기록이 있으면 읽을 수 있고 이 저장소를 가리키는 줄 하나만, 없으면 한 줄도 남기지 않는다. 맞으면 잠그지 않는다
export async function syncActive(repo: string): Promise<void> {
  const root = activeRoot(repo)
  const line = lineOf(root)
  const check = () => {
    const records = cloudRecords(repo)
    const needed = records.some(counted)
    const codex = records.filter((r) => r.codex)
    const cleanup = codex.length > 0 && codex.every((r) => r.state === "ended") && mayHaveCodexJobs(repo)
    return { cleanup, rewrite: needed && readActive(line)?.root !== root, extra: ownLines(repo).filter((file) => !needed || file !== line) }
  }
  const wrong = ({ cleanup, rewrite, extra }: ReturnType<typeof check>) => cleanup || rewrite || extra.length > 0
  if (!wrong(check())) return
  await withCloudLock(() => {
    const { cleanup, rewrite, extra } = check()
    if (cleanup) rmSync(codexDir(repo), { recursive: true, force: true })
    // 맞는 줄을 먼저 적는다. 옛 줄을 먼저 지우면 그 사이 잠그지 않고 세는 쪽이 이 저장소를 빠뜨린다
    if (rewrite) noteActive(repo)
    for (const file of extra) rmSync(file, { force: true })
  })
}

// ---- 맡은 루프 ----

// 상주 루프가 살아 있고 Run 이 있는지. Run 이 없는 루프는 대기 목록을 처리하지 않는다(loop/steps/launch-queue.ts 의 checkLaunchQueue)
function servingLoop(repo: string, now: number): { ok: true } | { ok: false; dead: string | null } {
  const loop = loopStatus(repo, now)
  if (!loop.alive) return { ok: false, dead: loop.reason }
  return registeredRuns(repo).length > 0 || loop.state.run ? { ok: true } : { ok: false, dead: null }
}

// 클라우드 일을 맡은 쪽.
//   own      자기 루프나 자기 메인이 있다. idle 은 그 루프가 지금 돌지 않는 이유이고, 돌면 null 이다. 자기 메인이 있으면 루프가 멈춰도 다른 메인이 맡지 않는다
//   main     함께 맡은 메인 가운데 repo 의 루프가 맡는다
//   none     맡을 루프가 없다
//   unknown  읽지 못해 정하지 못했다
export type CloudKeeper = { kind: "own"; idle: string | null } | { kind: "main"; repo: string } | { kind: "none" | "unknown"; reason: string }

// 이 저장소의 클라우드 작업을 시작하고 추적할 루프를 고른다. 대기열, 추적, 띄우기, 목록이 모두 이 함수로 정한다.
// 요청을 받을 메인(findReceivingMain)과 달리 루프가 살아 있는 메인만 후보다. 루프가 죽은 메인을 고르면 아무도 시작하지 않는다.
// 어느 루프가 불러도 답이 같아야 한 루프만 맡는다. 그래서 부른 쪽을 보지 않고, Orca 저장소 목록의 차례와 루프 상태 파일만 본다.
// ORCH_DIR 이 있으면 요청이 그 폴더의 대기 목록에 들어가 맡은 메인의 루프가 보지 않으므로 자기 루프만 본다
export function cloudKeeper(repo: string, now = Date.now()): CloudKeeper {
  const own = servingLoop(repo, now)
  if (own.ok) return { kind: "own", idle: null }
  const reason = own.dead === null ? "이 저장소의 상주 루프에 Run 이 없어 대기 목록을 처리하지 않는다" : `이 저장소의 상주 루프가 돌지 않는다(${own.dead})`
  if (process.env.ORCH_DIR) return { kind: "none", reason }
  const main = findMain(repo)
  if (main.kind === "main") return { kind: "own", idle: reason }
  const unknown = (error: string): CloudKeeper => ({ kind: "unknown", reason: `${reason}. 이 저장소를 맡은 메인을 확인하지 못했다: ${error}` })
  if (main.kind === "unknown") return unknown(main.error)
  const listed = registeredCheckouts()
  if (!listed.ok) return unknown(listed.error)
  const target = real(repo)
  const idle: string[] = []
  let skipped: string | null = null
  for (const via of listed.repos) {
    if (via === target) continue
    // 폴더를 정하지 못한 저장소는 건너뛰고 다른 메인을 찾는다. 찾지 못하면 그 저장소의 루프가 맡았을 수 있어 없다고 하지 않는다
    const loop = visitOther(
      via,
      () => (coveredRepos(via).includes(target) ? servingLoop(via, now) : null),
      (why) => void (skipped ??= unseenMain(via, why)),
    )
    if (!loop) continue
    if (loop.ok) return { kind: "main", repo: via }
    idle.push(loop.dead === null ? `${basename(via)}: Run 없음` : `${basename(via)}: ${loop.dead}`)
  }
  if (skipped !== null) return unknown(skipped)
  return { kind: "none", reason: idle.length ? `${reason}. 이 저장소를 맡은 메인의 상주 루프도 돌지 않는다(${idle.join(", ")})` : reason }
}

// 이 저장소의 대기 목록과 클라우드 작업을 맡아 도는 상주 루프가 있는지
export function cloudLoop(repo: string, now = Date.now()): Verdict {
  const keeper = cloudKeeper(repo, now)
  if (keeper.kind === "main" || (keeper.kind === "own" && keeper.idle === null)) return { ok: true }
  return { ok: false, reason: keeper.kind === "own" ? keeper.idle! : keeper.reason }
}

// ---- 다른 저장소의 기록 ----

// 한 저장소의 기록. 읽지 못했으면 rows 는 비고 error 가 이유다. tag 는 그 작업의 목록 줄 끝에 붙이는 저장소 표시다.
// 끝나지 않은 작업인데 맡아 도는 루프가 없으면 시작도 추적도 멈춰 있으므로 표시에 적는다
export type CloudsOf = { repo: string; tag: (row: CloudRecord) => string; rows: CloudRecord[]; error: string | null }

// 이 셸의 ORCH_DIR 은 부른 저장소의 것이다. 다른 저장소의 기록과 루프는 기본 자리에서 읽는다
export function atDefaultRoot<T>(action: () => T): T {
  const saved = process.env.ORCH_DIR
  delete process.env.ORCH_DIR
  try {
    return action()
  } finally {
    if (saved !== undefined) process.env.ORCH_DIR = saved
  }
}

function cloudsOf(repo: string): CloudsOf {
  const place = { repo, tag: (_row: CloudRecord) => ` [저장소 ${basename(repo)}]` }
  try {
    // 기다리지 않는다. 다른 저장소 하나 때문에 목록 전체가 늦어진다
    const doubt = folderDoubt(repo)
    if (doubt !== null) throw new Error(doubt)
    const rows = cloudRecords(repo)
    const keeper = rows.some(unfinished) ? cloudKeeper(repo) : null
    const lost = keeper?.kind === "unknown" ? ", 맡은 상주 루프를 확인하지 못함" : keeper?.kind === "none" || (keeper?.kind === "own" && keeper.idle) ? ", 맡은 상주 루프 없음" : ""
    return { ...place, tag: (row) => ` [저장소 ${basename(repo)}${unfinished(row) ? lost : ""}]`, rows, error: null }
  } catch (error) {
    return { ...place, rows: [], error: (error as Error).message }
  }
}

const othersOf = (repo: string): string[] => [...new Set(coveredRepos(repo))].filter((other) => other !== real(repo))

// 이 저장소의 메인이 함께 맡은 저장소(설정 pipeline.main_repos)의 기록
export function coveredClouds(repo: string): CloudsOf[] {
  const others = othersOf(repo)
  return atDefaultRoot(() => others.map((other) => cloudsOf(other)))
}

// 담당에서 뺀 저장소처럼, 끝나지 않은 작업이 있는데 맡아 도는 루프가 없는 다른 저장소의 기록. 동시 수에 계속 세이므로 사람이 볼 수 있어야 한다.
// PR 이 열린 작업은 맥 전체 자리에 없어 Orca 에 등록된 저장소도 본다. error 는 그 목록을 읽지 못한 이유다. 그때는 맥 전체 자리에 적힌 저장소만 본다
export function untrackedClouds(repo: string): { places: CloudsOf[]; error: string | null } {
  const known = new Set([real(repo), ...othersOf(repo)])
  return atDefaultRoot(() => {
    const listed = registeredCheckouts()
    const found = [...activeRoots().flatMap((root) => (isWorkFolderName(basename(root)) ? [real(dirname(root))] : [])), ...(listed.ok ? listed.repos : [])]
    const places = [...new Set(found)]
      .filter((other) => !known.has(other))
      .map((other) => cloudsOf(other))
      .map((place) => ({ ...place, rows: place.rows.filter(unfinished) }))
      .filter((place) => place.error !== null || (place.rows.length > 0 && !cloudLoop(place.repo).ok))
    return { places, error: listed.ok ? null : listed.error }
  })
}

// 맥 전체 자리에 적힌 orch 루트. 읽지 못한 줄은 뺀다
function activeRoots(): string[] {
  if (!existsSync(activeDir())) return []
  return readdirSync(activeDir()).flatMap((name) => {
    const active = readActive(join(activeDir(), name))
    return active && existsSync(active.root) ? [active.root] : []
  })
}

export type CodexTarget = { env: string; home: string; slug: string }

const CODEX_TARGET_FIX = "`orch config set cloud.codex --json --machine` 으로 저장소의 env 와 account 를 정한다"

// Codex 설정과 실행 계정 확인. 사람이 고쳐야 하는 이유에는 fix 를 붙이고, 읽기 실패처럼 다음에 풀릴 수 있는 이유에는 붙이지 않는다
type CodexMachine = NonNullable<ReturnType<typeof loadMachineSection<"cloud">>>["codex"]
type CodexRepo = NonNullable<CodexMachine>["repos"][string]

const codexNo = (reason: string, fix?: string) => ({ ok: false as const, reason, ...(fix ? { fix } : {}) })

function codexFailure(error: unknown) {
  return error instanceof ConfigError ? codexNo("머신 설정을 읽지 못했다", error.message) : codexNo("Codex 설정이나 사용량을 읽지 못했다")
}

function codexConfig(repo: string, slug: string): Verdict<{ target: CodexRepo; max: number }> {
  if (!codexEnabled(repo)) return codexNo("cloud.codex.enabled 가 꺼져 있다", CODEX_ENABLE_FIX)
  if (repoIdentity(repo) !== slug) return codexNo("원격 저장소를 확인하지 못했다")
  const config = loadMachineSection("cloud")?.codex
  const target = config?.repos[slug]
  return target ? { ok: true, target, max: config.max ?? 3 } : codexNo("맥 설정 cloud.codex.repos 에 저장소의 환경과 계정이 없다", CODEX_TARGET_FIX)
}

// 이 저장소에서 Codex 클라우드를 쓸 수 없는 설정의 이유. 쓸 수 있으면 null 이다. 한도, 자리, 읽기 실패처럼 다음에 풀릴 수 있는 이유는 내지 않는다.
// 대기 항목마다 부르므로 계정이 Orca 에 있는지는 보지 않는다. Orca 를 부르면 틱이 늦어진다
export function codexOff(repo: string): string | null {
  if (!codexEnabled(repo)) return "이 저장소의 cloud.codex.enabled 가 꺼져 있다"
  const slug = repoIdentity(repo)
  if (!slug) return null
  try {
    const config = codexConfig(repo, slug)
    return !config.ok && config.fix ? config.reason : null
  } catch (error) {
    if (error instanceof ConfigError) return null
    throw error
  }
}

function codexAccount(target: CodexRepo, list: unknown): Verdict<{ home: string; id: string | null; creatorId: string }> {
  const accounts = parseAccountList(list, "codex")
  if (!accounts || !isObject(list)) return codexNo("Codex 계정 목록을 읽지 못했다")
  const id = target.account === "system-default" ? null : target.account
  if (id !== null && !accounts.accounts.some((account) => account.id === id)) return codexNo("맥 설정의 Codex 계정이 Orca 에 없다", CODEX_TARGET_FIX)
  const account = selectedCodexAccount({ ...accounts.result, activeAccountIdsByRuntime: { host: id } })
  if (!account.home || !account.creatorId || account.id !== id) return codexNo("Codex 실행 계정을 확인하지 못했다")
  return { ok: true, home: account.home, id, creatorId: account.creatorId }
}

// 기다려도 풀리지 않는 Codex 설정 문제. 계정 목록만 읽고 자리와 사용량은 보지 않는다
function codexSetupProblem(repo: string, slug: string): string | null {
  try {
    const config = codexConfig(repo, slug)
    const found = config.ok ? codexAccount(config.target, readAccountList("codex")) : config
    return !found.ok && found.fix ? `${found.reason}. ${found.fix}` : null
  } catch (error) {
    const failed = codexFailure(error)
    return failed.fix ? `${failed.reason}. ${failed.fix}` : null
  }
}

export function codexRoom(repo: string, slug: string, model: string, now: number, data?: unknown): Verdict<{ target: CodexTarget }> {
  try {
    const config = codexConfig(repo, slug)
    if (!config.ok) return config
    if (existsSync(activeDir())) {
      const active = activeRecords()
      if (!active.ok) return active
      const total = active.rows.filter((r) => r.codex).length
      if (total >= config.max) return codexNo(`Codex 클라우드 동시 수 ${total}/${config.max}`)
    }
    const before = Date.now()
    const list = data === undefined ? readAccountList() : data
    // 계정 조회 중 새 관측이 도착할 수 있다.
    if (data === undefined) now += Math.max(0, Date.now() - before)
    const account = codexAccount(config.target, list)
    if (!account.ok) return account
    const { home, id, creatorId } = account
    const rateLimits = isObject(list) ? list.rateLimits : null
    const used = cloudWeekly(rateLimits, id, now)
    if (used === null) return codexNo("Codex 주간 사용량을 확인하지 못했다")
    const cap = loadMachineSection("limits")?.codex_weekly ?? 100
    if (used === 100) return codexNo("Codex 주간 한도 소진(100%)")
    if (used >= cap) return codexNo(`Codex 주간 사용량 ${used}% (상한 ${cap}%)`)
    if (cloudSessionExhausted(rateLimits, id, now)) return codexNo("Codex 5시간 한도 소진")
    const limits = readCodexLimits(home, creatorId, now, undefined, limitClearedAt("codex"), readCodexOrcaLimits(rateLimits, id, now))(model)
    if (exhaustedWindows(limits.windows, now).length) return codexNo("Codex 실행 계정 한도 소진")
    return { ok: true, target: { env: config.target.env, home, slug } }
  } catch (error) {
    return codexFailure(error)
  }
}

export function codexVerdict(repo: string, model: string, now = Date.now()) {
  const barred = workBarred(repo)
  if (barred) return { ok: false as const, ...barred }
  if (!codexEnabled(repo)) return { ok: false as const, reason: "cloud.codex.enabled 가 꺼져 있다", fix: CODEX_ENABLE_FIX }
  const allowed = cloudRepo(repo)
  if (!allowed.ok) return allowed
  const room = codexRoom(repo, allowed.slug, model, now)
  return room.ok ? { ...allowed, target: room.target, limitsNote: null } : room
}

// ---- 전체 판단 ----

// 지금 시작할 수 있는지. 띄우기 출력과 시작 직전 확인이 함께 쓴다. 동시 수는 시작할 때 잠금 안에서 다시 센다
export function cloudVerdict(repo: string, model: string, now = Date.now()): Verdict<{ slug: string; base: string; account: CloudAccount; settings: CloudSettings; limitsNote: string | null }> {
  const off = cloudOff(repo)
  if (off) return { ok: false, ...off }
  let settings: CloudSettings
  try {
    settings = cloudSettings()
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    return { ok: false, reason: error.message, fix: "머신 설정을 고친다" }
  }
  if (!settings.account) return { ok: false, reason: "머신 설정 cloud.account 가 없다", fix: ACCOUNT_FIX }
  const limits = cloudLimits(settings, model, now)
  if (!limits.ok) return limits
  if (existsSync(activeDir())) {
    const room = roomLeft(settings, now)
    if (!room.ok) return room
  }
  // GitHub 를 부르는 확인은 마지막에 둔다. 자리나 한도가 없는 동안 틱마다 부르지 않게 하려는 것이다
  const allowed = cloudRepo(repo)
  if (!allowed.ok) return allowed
  return { ok: true, slug: allowed.slug, base: allowed.base, account: limits.account, settings, limitsNote: limits.limitsNote }
}

// `cloud: only` 인 지시서를 기다려도 클라우드에서 시작할 수 없는 이유와 고칠 방법. 자리, 한도, 읽기 실패처럼 풀릴 수 있는 이유는 null 이다. 네트워크를 쓰므로 잠금 밖에서 부른다
export function cloudOnlyProblem(repo: string, meta: SpecFrontmatter): string | null {
  if (handlerFile("before-launch", repo)) return `before-launch 핸들러가 있는 저장소는 맥에서만 띄운다. ${MAC_FIX}`
  const codex = meta.worker.agent === "codex"
  if (!codex) {
    const account = cloudAccount()
    if (!account.ok && account.fix) return `${account.reason}. ${account.fix}`
  }
  const allowed = cloudRepo(repo)
  if (!allowed.ok && allowed.fix) return `${allowed.reason}. ${allowed.fix}`
  const setup = codex && allowed.ok ? codexSetupProblem(repo, allowed.slug) : null
  if (setup) return setup
  const [problem] = cloudSpecProblems(meta)
  if (problem) return `${problem.text}. 지시서를 고친다`
  // 기본 브랜치를 읽지 못했으면 pr_base 와 문서는 시작 직전에 다시 본다
  const found = allowed.ok ? featureDocs(repo, allowed.base, meta) : null
  return found && !found.ok && found.fix ? `${found.reason}. ${found.fix}` : null
}
