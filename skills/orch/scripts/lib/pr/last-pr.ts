// 머지한 PR 이 업무의 마지막 PR 인지 판정한다. finish-pr.ts(배포 확인 뒤)와 board-sync.ts(머지를 본 틱)가 함께 쓴다.
//
// 아래를 모두 만족하면 마지막이다.
//   - PR 제목에서 taskPattern 으로 업무 번호를 뽑았다. 제목에 없으면(`(SHIP) …`) 브랜치 이름의 `<말머리>/<번호>`(`feature/AI-프로젝트/587-…`)와
//     보드 항목의 task-ref 에서 찾는다(taskNumberOf). 두 값은 제목 꼴(`#<번호>`, `[<번호>]` 따위)로 감싸 taskPattern 에 맞춰 본다
//   - 열린 PR 가운데 제목(없으면 브랜치 이름)에서 같은 업무 번호를 뽑은 다른 PR 이 없다
//   - specsDir 의 spec-*.md 가운데 같은 업무를 가리키는 다른 지시서가 없다. 지시서가 업무를 가리키는지는 specTaskPattern 을
//     지시서의 줄마다 맞춰 본다. 첫 그룹이 업무 번호다. `브랜치:` 줄이 이 PR 의 브랜치인 지시서와, `브랜치:` 줄의 브랜치가
//     모두 MERGED PR 을 가진 지시서는 세지 않는다. 먼저 머지된 중간 PR 의 지시서가 남아 마지막 PR 을 막지 않게 하기 위해서다.
//     specsDir 가 없으면 이 조건은 보지 않는다
// 같은 브랜치의 지시서는 다음, 남은, 후속 PR 을 적거나 `참고: 뒤 PR` 절이나
// `뒤 PR 은 코디네이터가 새 지시서로 띄운다` 문장이 있을 때만 남은 일로 센다.
// 본문에 `뒤 PR` 이라는 말만 있으면 세지 않는다. PR HEAD 뒤의 로컬 커밋도 남은 일이다.
// 판정하지 못하면 last 는 null 이다. taskPattern 이 없다, 제목에서 업무 번호를 찾지 못했다, specsDir 는 있는데 specTaskPattern 이 없다,
// gh 조회가 실패했다가 여기 든다. 부르는 쪽이 null 을 어떻게 다룰지 정한다. gh 조회 실패는 다시 보면 풀릴 수 있어 retry 가 true 다.
//
// 판정하지 못한 PR 의 보드 항목을 닫아도 되는지는 closeUnjudged 가 정한다. board-sync.ts 와 finish-pr.ts 가 같은 조건을 쓴다
//
// 설정: config.json 의 finish 절 task_pattern, spec_task_pattern, specs_dir 다(rulesFrom). 정규식은 Python 정규식이고(lib/py.ts 의 pyRegExp)
// 업무 번호를 담을 그룹이 하나 이상 있어야 한다. 업무 번호는 영문, 숫자, `._/-` 만 받는다.
// GH 환경 변수로 gh 실행 파일을 바꾼다(lib/github/gh.ts 의 ghBin).

import { readdirSync, readFileSync, statSync } from "node:fs"
import { basename, isAbsolute, join } from "node:path"
import { objectOr } from "../../core/json.ts"
import { github } from "../github/port.ts"
import type { PrListQuery } from "../github/types.ts"
import { orcaJson } from "../orca.ts"
import { FINISHED_DISPATCH } from "../worker/worker-state.ts"
import { pyRegExp, pyStr } from "../py.ts"
import { branchesOf } from "../spec/spec.ts"
import { readSpecFrontmatter, specDiagnostics } from "../spec/spec-frontmatter.ts"
import { git } from "../git.ts"

const NUMBER_OK = /^[A-Za-z0-9._/-]+$/

export type LastPrRules = { taskPattern: RegExp | null; specTaskPattern: RegExp | null; specsDir: string | null }
export type LastPrVerdict = { last: boolean | null; retry: boolean; number: string | null; prs: string[]; specs: string[]; reason: string }
export type MergedPr = { number: string; title: string; branch: string; head?: string; taskRef?: string | null }

// 잡는 그룹 수는 core/regexp.ts 가 갖는다(키 정의 표와 검사표도 쓴다)
import { groupCount } from "../../core/regexp.ts"
export { groupCount }

// 업무 번호를 뽑는 정규식. 정규식이 아니거나 그룹이 없으면 Error 이고 메시지는 name 으로 시작한다
export function numberPattern(source: string, name: string): RegExp {
  let pattern: RegExp
  try {
    pattern = pyRegExp(source)
  } catch (e) {
    throw new Error(`${name} 이 정규식이 아니다: ${(e as Error).message}`)
  }
  if (groupCount(pattern) < 1) throw new Error(`${name} 에 업무 번호를 담을 그룹이 없다`)
  return pattern
}

// 글에서 업무 번호를 뽑는다. 맞지 않거나 번호가 비었거나 안전하지 않으면 null 이다
export function extractTaskNumber(text: string, pattern: RegExp): string | null {
  const number = pattern.exec(text || "")?.[1]
  if (!number) return null
  return NUMBER_OK.test(number) ? number : null
}

// 제목 꼴로 감싼 업무 번호 후보. taskPattern 은 PR 제목에 맞춘 정규식이라 번호만으로는 맞지 않는다
function refForms(ref: string): string[] {
  return [ref, `#${ref}`, `[${ref}]`, `(${ref})`, `${ref} `, `#${ref} `]
}

// 브랜치 이름의 업무 번호 후보. `<종류>/<말머리>/<번호>-설명` 이면 `<말머리>/<번호>` 이고, `<종류>/<번호>-설명` 이면 번호다
export function branchRefs(branch: string): string[] {
  const parts = branch.split("/")
  const found: string[] = []
  for (let i = 1; i < parts.length; i++) {
    const number = /^(\d+)(?:[-_.].*)?$/.exec(parts[i])?.[1]
    if (!number) continue
    if (i >= 2) found.push(`${parts.slice(1, i).join("/")}/${number}`)
    found.push(number)
  }
  return found
}

// PR 의 업무 번호. 제목, 브랜치 이름, 보드 task-ref 순으로 처음 찾은 것이다. 못 찾으면 null 이고 from 은 찾은 곳이다
export function taskNumberOf(pr: MergedPr, pattern: RegExp): { number: string; from: "title" | "branch" | "task-ref" } | null {
  const title = extractTaskNumber(pr.title, pattern)
  if (title !== null) return { number: title, from: "title" }
  const match = (refs: string[]): string | null => {
    for (const ref of refs)
      for (const form of refForms(ref)) {
        const number = extractTaskNumber(form, pattern)
        if (number !== null) return number
      }
    return null
  }
  const branch = pr.branch ? match(branchRefs(pr.branch)) : null
  if (branch !== null) return { number: branch, from: "branch" }
  const ref = pr.taskRef ? match([pr.taskRef]) : null
  return ref === null ? null : { number: ref, from: "task-ref" }
}

// finish 절에서 판정 규칙을 만든다. 정규식이 틀리면 Error 다
export function rulesFrom(finish: Record<string, unknown>, repo: string): LastPrRules {
  const pattern = (key: string) => {
    const value = finish[key]
    return typeof value === "string" && value ? numberPattern(value, key) : null
  }
  const dir = typeof finish.specs_dir === "string" && finish.specs_dir ? finish.specs_dir : null
  return { taskPattern: pattern("task_pattern"), specTaskPattern: pattern("spec_task_pattern"), specsDir: dir && !isAbsolute(dir) ? join(repo, dir) : dir }
}

// 지시서 폴더가 없거나 목록을 읽은 뒤 지시서가 사라지면 건너뛴다. 다른 조회 오류와 형식 오류는 경로와 원인을 남긴다.
function specReadFailure(path: string, error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code
  const message = (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0]
  if (code === "MODULE_NOT_FOUND") return `${path}: 지시서 판독에 필요한 모듈이 없다 (${code}): ${message}`
  return `${path}: ${message}`
}

// unread 는 unreadable 가운데 무엇이 적혔는지 모르는 것이다. 형식 오류와, 폴더가 아닌 경로(지시서가 있을 수 없다)는 넣지 않는다
export function readSpecFiles(dir: string): { files: { path: string; text: string }[]; unreadable: string[]; unread: string[] } {
  const files: { path: string; text: string }[] = []
  const unreadable: string[] = []
  const unread: string[] = []
  const failed = (path: string, error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    const failure = specReadFailure(path, error)
    unreadable.push(failure)
    if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") unread.push(failure)
  }
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    failed(dir, error)
    return { files, unreadable, unread }
  }
  for (const name of names.filter((n) => n.startsWith("spec-") && n.endsWith(".md")).sort()) {
    const path = join(dir, name)
    try {
      if (!statSync(path).isFile()) continue
      const text = readFileSync(path, "utf8")
      const spec = readSpecFrontmatter(text)
      if (spec.format === "invalid") unreadable.push(...specDiagnostics(spec, path))
      else files.push({ path, text })
    } catch (error) {
      failed(path, error)
    }
  }
  return { files, unreadable, unread }
}

export function specFiles(dir: string): { path: string; text: string }[] {
  return readSpecFiles(dir).files
}

// 같은 브랜치 지시서를 남은 일로 보는 표현. 코드 펜스 안도 본다. 다음, 남은, 후속 PR 을 찾던 검색과 같다.
// 본문에 `뒤 PR` 만 있는 줄은 맞지 않는다. 절은 제목이나 목록 표시를 뺀 줄이 `참고: 뒤 PR` 일 때만 맞는다.
const FOLLOW_UP_PHRASE = /(?:다음|남은)\s*(?:PR|풀리퀘스트)|후속\s*PR/i
const LATER_PR_SENTENCE = /뒤\s*PR\s*은\s*코디네이터가\s*새\s*지시서로\s*띄운다/
const LATER_PR_SECTION = /^(?:#{1,6}[ \t]+|[-*][ \t]+)?참고:[ \t]*뒤[ \t]*PR[ \t]*$/

export function specDeclaresFollowUp(text: string): boolean {
  const spec = readSpecFrontmatter(text)
  if (spec.format !== "legacy") return spec.format === "frontmatter" && spec.meta.follow_up === true
  if (FOLLOW_UP_PHRASE.test(text) || LATER_PR_SENTENCE.test(text)) return true
  return text.split(/\r?\n/).some((line) => LATER_PR_SECTION.test(line.trim()))
}

// 머지된 PR 조회는 prHistory 를 끈다. 포크 PR 만 있던 브랜치에 나중에 이 저장소의 PR 이 머지될 수 있어 하루 동안 다시 쓰지 않는다
function list(repo: string, query: PrListQuery, fresh: boolean): Record<string, unknown>[] | null {
  const got = github().pulls.list(query, { cwd: repo, cache: !fresh, ...(query.state === "merged" ? { prHistory: false } : {}) })
  if (!got.ok || !Array.isArray(got.value)) return null
  return got.value.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null)
}

// 머리 주석의 판정. reason 은 근거 줄의 괄호 안에 넣을 글이다
export function judgeLastPr(repo: string, pr: MergedPr, rules: LastPrRules, { fresh = false } = {}): LastPrVerdict {
  const unknown = (why: string, number: string | null = null, retry = false): LastPrVerdict => ({
    last: null,
    retry,
    number,
    prs: [],
    specs: [],
    reason: `판정하지 못했다: ${why}`,
  })
  if (!rules.taskPattern) return unknown("task_pattern 이 없다")
  const pattern = rules.taskPattern
  const found = taskNumberOf(pr, pattern)
  if (found === null) return unknown(`PR 제목, 브랜치 이름, 보드 업무 번호에서 업무 번호를 찾지 못했다: ${pr.title}`)
  const number = found.number
  if (rules.specsDir && !rules.specTaskPattern) return unknown("specs_dir 는 있는데 spec_task_pattern 이 없다", number)
  const open = list(repo, { state: "open", fields: "number,title,headRefName", limit: 1000, order: ["state", "json", "limit"] }, fresh)
  if (open === null) return unknown("열린 PR 을 읽지 못했다", number, true)
  // 열린 PR 도 머지한 PR 과 같은 규칙(제목, 그다음 브랜치 이름)으로 업무 번호를 찾는다. 제목에 번호가 없는 같은 업무의 PR 을 놓치지 않게 한다
  const prs = open
    .filter(
      (row) =>
        pyStr(row.number) !== pr.number &&
        taskNumberOf(
          {
            number: pyStr(row.number),
            title: typeof row.title === "string" ? row.title : "",
            branch: typeof row.headRefName === "string" ? row.headRefName : "",
          },
          pattern,
        )?.number === number,
    )
    .map((row) => `#${pyStr(row.number)}`)
  const specs: string[] = []
  if (rules.specsDir) {
    const specPattern = rules.specTaskPattern as RegExp
    const listed = readSpecFiles(rules.specsDir)
    if (listed.unreadable.length > 0) return unknown(`지시서를 읽지 못했다: ${listed.unreadable.join(", ")}`, number, true)
    for (const spec of listed.files) {
      const branches = branchesOf(spec.text)
      const sameBranchFollowUp = branches.includes(pr.branch) && specDeclaresFollowUp(spec.text)
      if (branches.includes(pr.branch) && !sameBranchFollowUp) continue
      if (!spec.text.split(/\r?\n/).some((line) => extractTaskNumber(line, specPattern) === number)) continue
      if (sameBranchFollowUp) {
        specs.push(basename(spec.path))
        continue
      }
      // 브랜치 줄이 없는 지시서는 아직 시작하지 않은 일이라 남은 것으로 센다
      let merged = branches.length > 0
      for (const branch of branches) {
        const rows = list(repo, { state: "merged", head: branch, fields: "number,isCrossRepository", limit: 100, order: ["state", "head", "json", "limit"] }, fresh)
        if (rows === null) return unknown(`${basename(spec.path)} 의 브랜치 ${branch} 의 PR 을 읽지 못했다`, number, true)
        // --head 는 포크의 같은 이름 브랜치도 찾는다. 그 PR 은 이 지시서의 PR 이 아니다
        if (rows.every((row) => row.isCrossRepository === true)) merged = false
      }
      if (!merged) specs.push(basename(spec.path))
    }
  }
  const localRef = pr.branch ? git(repo, ["rev-parse", "--verify", "-q", `refs/heads/${pr.branch}`]) : null
  const localAhead = pr.head && localRef?.code === 0 ? git(repo, ["rev-list", "--count", `${pr.head}..refs/heads/${pr.branch}`]) : null
  const localCommits = localAhead?.code === 0 && /^\d+$/.test(localAhead.stdout.trim()) ? Number(localAhead.stdout.trim()) : 0
  const localProblem = localAhead && localAhead.code !== 0 ? "로컬 브랜치의 남은 커밋 확인 실패" : localCommits > 0 ? `로컬 브랜치에 PR 뒤 커밋 ${localCommits} 개` : ""
  if (localProblem) specs.push(localProblem)
  const specPart = rules.specsDir ? `남은 지시서 ${specs.join(" ") || "없음"}` : "지시서는 보지 않음(specs_dir 없음)"
  const source = found.from === "title" ? "" : found.from === "branch" ? "(브랜치 이름에서 찾음)" : "(보드 업무 번호에서 찾음)"
  return { last: prs.length === 0 && specs.length === 0, retry: false, number, prs, specs, reason: `업무 ${number}${source}, 남은 PR ${prs.join(" ") || "없음"}, ${specPart}` }
}

// 판정하지 못한 PR(last 가 null, gh 조회 실패는 retry 라 제외)의 마일스톤·단계 항목을 done 으로 닫아도 되는지.
// 판정 규칙이 없어도(task_pattern 이 없다) 항목의 상태가 일이 끝났음을 보이면 닫는다. 아래를 모두 만족할 때만이다. 하나라도 아니면 닫지 않는다.
//   - 판정 규칙을 읽지 못한 것이 아니다(rulesUnreadable)
//   - 열린 PR 이 없다(openPrs)
//   - 작업 중 worker 가 없다(activeWorker, hasActiveWorker 가 정한다)
//   - 남은 일 줄이 없다(remainingNote)
//   - 이 머지가 done 지점에 닿는다(reachedDone)
//   - 이 머지를 반영하면 모든 단계가 끝난다(allStepsDone)
// 잘못 닫으면 업무 완료로 번지므로 조건을 더 느슨하게 하지 않는다
export type UnjudgedClose = {
  rulesUnreadable: boolean
  openPrs: number
  activeWorker: boolean
  remainingNote: boolean
  reachedDone: boolean
  allStepsDone: boolean
}

export function closeUnjudged(verdict: Pick<LastPrVerdict, "last" | "retry"> | null, state: UnjudgedClose): boolean {
  if (verdict === null || verdict.last !== null || verdict.retry) return false
  return !state.rulesUnreadable && state.openPrs === 0 && !state.activeWorker && !state.remainingNote && state.reachedDone && state.allStepsDone
}

// 보드 줄이 working 이어도 Orca 의 dispatch 가 끝났으면 작업 중이 아니다. 끝난 상태는 lib/worker/worker-state.ts 의 FINISHED_DISPATCH 뿐이다.
// abandoned 는 배정만 포기한 것이라 에이전트가 같은 워크트리에서 아직 돌 수 있어 끝으로 보지 않는다. 그 밖의 값과 빈 값은 모르는 상태다.
// 「끝났다」 는 판정은 이 함수(dispatchFinished) 한 곳에만 둔다. finish-pr.ts 의 tellMerged 도 쓴다.
// 조회가 실패하거나 상태를 모르면 끝났다고 보지 않는다(허용 목록 밖은 모두 작업 중이다). 잘못 끝났다고 보면 살아 있는 worker 의 항목을 닫기 때문이다
export function dispatchFinished(status: unknown): boolean {
  return typeof status === "string" && FINISHED_DISPATCH.has(status)
}

export function dispatchEnded(dispatch: string): boolean {
  const shown = orcaJson<{ dispatch?: unknown }>(["orchestration", "worker-show", "--dispatch", dispatch])
  if (!shown.ok) return false
  const status = objectOr(objectOr(shown.data).dispatch).status
  return dispatchFinished(status)
}

// 항목 닫기를 붙잡는 worker 줄인지. 구현과 후속만이고 리뷰와 검증은 붙잡지 않는다(docs/features/board/board-item-workers/spec.md 의 DECISION15).
// 보드 저장소의 leftWork(modules/work-board/ops.ts)도 같은 역할만 센다
export function holdsClose(row: { role: string }): boolean {
  return row.role === "impl" || row.role === "follow"
}

// 작업 중 worker 가 있는지. 역할은 보지 않으므로 닫기를 정하는 쪽이 holdsClose 로 거른 줄을 준다. skip 은 마무리가 종료를 확인한 줄처럼 이미 끝난 것을 아는 줄이다.
// 보드가 working 이라고 한 줄 가운데 dispatch id 가 있는 것은 Orca 로 실제 상태를 확인한다. id 가 없으면 확인할 수 없어 작업 중이다
export function hasActiveWorker<T extends { status: string; dispatch?: string | null }>(rows: readonly T[], skip: (row: T) => boolean = () => false): boolean {
  return rows.some((row) => {
    if (row.status !== "working" || skip(row)) return false
    const dispatch = typeof row.dispatch === "string" ? row.dispatch.trim() : ""
    return !(dispatch && dispatchEnded(dispatch))
  })
}
