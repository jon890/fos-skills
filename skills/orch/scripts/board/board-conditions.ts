// `orch board conditions` 는 이슈의 끝나는 조건으로 닫을 목록과 닫지 못하는 이유를 내고, 메인 세션의 대조를 받는다.
// 이슈를 바꾸는 것은 answer 와 undo 뿐이다. answer 는 사용자의 첫 답이 있는 저장소에서만 체크하고 닫는다.
//   start --list <목록 번호> [--except <번호>]: 사용자가 첫 목록을 보고 답한 뒤에 메인 세션이 부른다
//   인자 없음: 마지막 새로 고침이 저장한 목록. GitHub 를 부르지 않는다
//   --dry-run: 지금 읽어 보이고 저장하지 않는다. 설정을 켜기 전에 볼 수 있다
//   --pending [--pr <번호>]: 메인 세션이 대조할 자료를 JSON 으로 낸다. GitHub 를 부르지 않는다
//   answer --file <JSON>: 대조한 답을 검사해 저장하고 목록을 다시 판정한다. 메인 세션만 부른다
//   undo <기록 번호>: 그 기록이 넣은 체크를 빼고 닫은 이슈를 다시 연다. 설정을 꺼도 되고 worker 로 확인됐을 때만 거절한다
//   --pr-block <이슈>: worker 가 PR 본문에 붙일 글. 표준 출력에는 붙일 글만 낸다
// 설계: docs/features/board/board-refresh/design.md 의 「조건으로 닫기」
//
// 종료 코드: 0 성공, 1 읽지 못했거나 낼 조건이 없거나 거절한 답이 있다, 2 사용법 오류
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { conditionBlock, issueConditions, issueRef } from "../core/issue-text.ts"
import { isObject } from "../core/json.ts"
import { expandArgs } from "../lib/args.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { applyAnswers, BATCH, checkAnswers, material, prCount, readCompare, saveCompare, type Accepted } from "../lib/board/issue-compare.ts"
import { applyChecks, knownChecks, mayChange, readChecks, resumeChecks, reportWeek, tellAlerts, undoCheck, type Round } from "../lib/board/issue-check.ts"
import { conditionLines, emptyConditions, prepareList, readConditions, type Conditions } from "../lib/board/issue-conditions.ts"
import { writeAccess } from "../lib/board/issue-evidence.ts"
import { closeByConditions, conditionMode, readIssues, writeIssues, withIssueLock } from "../lib/board/issues.ts"
import { refreshStore } from "../lib/board/refresh-state.ts"
import { failReason, saveSummary } from "../lib/board/refresh-summary.ts"
import { saveText } from "../lib/fs.ts"
import { stateFile } from "../lib/state-layout.ts"
import { mainCheckout } from "../lib/git.ts"
import { failureText, github } from "../lib/github/port.ts"
import { lockBefore, refreshBudget } from "../lib/github/refresh-budget.ts"
import { registeredRuns } from "../lib/coordinator/loop.ts"
import { boardHelp } from "../lib/help/board.ts"
import { withRunDeadline } from "../lib/proc.ts"
import { readRebindRun } from "../lib/coordinator/main-guard.ts"
import { readCaller } from "../lib/verification/caller.ts"
import { origin } from "./board-refresh.ts"

const ROUND_MS = 30_000
const GUARD_MS = 50_000
// 사람이 부르는 되돌리기는 도는 회차가 끝나기를 기다린 뒤에도 끝낼 수 있게 넉넉히 준다
const UNDO_MS = 90_000
const OPTIONS = {
  repo: { type: "string" },
  "dry-run": { type: "boolean" },
  json: { type: "boolean" },
  "pr-block": { type: "string" },
  pending: { type: "boolean" },
  pr: { type: "string" },
  file: { type: "string" },
  list: { type: "string" },
  except: { type: "string", multiple: true },
  help: { type: "boolean", short: "h" },
} as const

const seen = (at?: number) => (at ? new Date(at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" }) : "없음")

function githubRepo(repo: string) {
  const at = origin(repo)
  if (at.host !== "github.com") throw new Error("github.com 의 저장소만 읽는다")
  return at
}

function prBlock(repo: string, value: string): number {
  const slug = githubRepo(repo).repo
  const issue = issueRef(value, slug)
  if (!issue || issue.repo.toLowerCase() !== slug.toLowerCase()) throw new Error(`이 저장소의 이슈 번호나 주소가 아니다: ${value}`)
  const got = github().issues.view(issue.repo, issue.number, { cwd: repo, cache: false })
  if (!got.ok) throw new Error(failureText(got.failure))
  const found = got.value as { body?: unknown; pull_request?: unknown } | null
  if (!found || found.pull_request) throw new Error(`#${issue.number} 는 이슈가 아니다`)
  const { boxes, repeated } = issueConditions(typeof found.body === "string" ? found.body : "")
  for (const text of repeated) console.error(`같은 글의 조건이 두 번 있어 뺐다: ${text}`)
  const left = boxes.filter((one) => !one.checked && !repeated.includes(one.text))
  if (!left.length) {
    console.error("체크 칸으로 적은 남은 조건이 없다. PR 본문에 표식을 넣지 않는다")
    return 1
  }
  console.log(conditionBlock(issue.url, left))
  return 0
}

// 저장한 PR 은 다시 쓰되 저장하지 않는다
async function readNow(repo: string, file: string, saved: Conditions): Promise<Conditions> {
  const at = githubRepo(repo)
  const budget = refreshBudget(repo, refreshStore(file, repo).dir, Date.now() + ROUND_MS, () => {}, undefined, undefined, true)
  try {
    const data = readCompare(repo)
    await withRunDeadline(performance.now() + ROUND_MS, async () => {
      const checks = readChecks(repo)
      const found = await readConditions({
        repo,
        slug: at.repo,
        budget,
        canWrite: writeAccess(at.repo, budget),
        saved,
        save: () => {},
        answers: data.answers,
        known: knownChecks(checks),
        restored: checks.restored,
      })
      const units = await found.pick([], BATCH, "")
      const letters = [...JSON.stringify(material({ ...data, units }))].length
      console.error(`대조할 이슈와 PR ${found.pairs}쌍. 새로 만들면 첫 자료는 PR ${prCount(units)}개, ${letters}자다`)
    })
  } catch (e) {
    saved.error = (e as Error).message
  }
  console.error(`GraphQL ${budget.stats.graphql}회 ${budget.stats.points}점, REST ${budget.stats.rest}회`)
  return saved
}

// 부른 쪽이 메인 세션이면 null, 아니면 거절하는 이유. worker 도 메인과 같은 Run 에 묶여 있어 터미널부터 본다.
// 브랜치를 비워, 메인이 끊긴 저장소에서 worker 를 띄운 다른 Run 을 메인으로 받지 않는다
async function refusal(repo: string): Promise<string | null> {
  return withRunDeadline(performance.now() + GUARD_MS, async () => {
    const got = await readCaller(repo, "")
    if (!got.ok) return `메인 세션인지 확인하지 못했다. ${got.error}${got.rebind ? `\n${got.rebind}` : ""}`
    if (got.caller.kind !== "coordinator") return "worker 는 대조에 답하지 않는다"
    // 같은 Run 의 터미널이 worker 목록에서 빠져 있을 수 있다.
    const run = readRebindRun(got.caller.run)
    return run.kind === "exists" && run.coordinator && run.coordinator === process.env.ORCA_TERMINAL_HANDLE ? null : "이 Run 에 묶인 메인 터미널인지 확인하지 못했다"
  })
}

function readRows(file: string): unknown[] {
  const value: unknown = JSON.parse(readFileSync(resolve(file), "utf8"))
  if (!isObject(value) || !Array.isArray(value.answers) || !value.answers.length) throw new Error('답 파일은 {"answers": [...]} 형식이다. 예시는 orch board conditions --pending 에 있다')
  return value.answers
}

// 답을 자료와 대조해 저장하고 목록을 다시 판정한다. GitHub 를 읽지 못해도 답은 남는다. 답이 PR 본문에 묶여 있어 다음 회차가 바뀐 것을 가려낸다
async function answer(repo: string, board: string, path: string): Promise<number> {
  const why = await refusal(repo)
  if (why) throw new Error(`답을 받지 않았다. ${why}`)
  if (closeByConditions(repo) !== "on") throw new Error("설정 issues.close_by_conditions 가 꺼져 있거나 읽지 못해 답을 받지 않았다")
  const at = githubRepo(repo)
  const rows = readRows(path)
  const store = refreshStore(board, repo)
  store.init()
  const deadline = Date.now() + ROUND_MS
  return await lockBefore(store.lock, deadline, async () => {
    const data = readCompare(repo)
    const before = structuredClone(data)
    // 답을 적으면 자료에서 답한 줄이 빠진다. 다시 적을 수 있게 검사는 사본으로 한다
    const { accepted, rejected } = checkAnswers(structuredClone(data.units), rows, new Date().toISOString())
    const kept: Accepted[] = []
    if (accepted.length) {
      applyAnswers(data, accepted)
      saveCompare(repo, data)
      kept.push(...accepted)
    }
    const state = store.read()
    const listed = (state.conditions ??= emptyConditions())
    let error: string | undefined
    let writing: Round | undefined
    if (accepted.length) {
      const budget = refreshBudget(repo, store.dir, deadline, () => {}, undefined, undefined, true)
      // 자료를 만든 뒤 이슈나 PR 이 바뀐 답은 빼고 판정한다
      const settle = (changed: (unit: Accepted["unit"]) => string | null) => {
        for (const one of accepted) {
          const moved = changed(one.unit)
          if (!moved) continue
          kept.splice(kept.indexOf(one), 1)
          rejected.push({ label: one.label, why: moved })
        }
        for (const key of Object.keys(data.answers)) delete data.answers[key]
        Object.assign(data.answers, before.answers)
        data.units = before.units
        applyAnswers(data, kept)
      }
      const canWrite = writeAccess(at.repo, budget)
      try {
        const checks = readChecks(repo)
        const work = { repo, slug: at.repo, budget, canWrite, deadline, allowed: (key: string) => mayChange(repo, key) }
        writing = { work, data: checks, saved: listed, run: registeredRuns(repo)[0]?.run ?? null, checked: 0, lines: [], touched: new Set() }
        const round = writing
        await withRunDeadline(performance.now() + ROUND_MS, async () => {
          await resumeChecks(round)
          const found = await readConditions({
            repo,
            slug: at.repo,
            budget,
            canWrite,
            saved: listed,
            save: () => store.save(state),
            answers: data.answers,
            settle,
            known: knownChecks(checks),
            restored: checks.restored,
          })
          data.units = found.keep(data.units)
          delete listed.compareError
          prepareList(listed, found, data.units, checks.start?.except)
          reportWeek(round)
          await applyChecks(round, found)
        })
      } catch (e) {
        error = listed.error = (e as Error).message
      }
      if (writing) tellAlerts(writing)
      saveCompare(repo, data)
      store.save(state)
      const rounds = [...new Set(kept.map((one) => one.unit.round))]
      if (kept.length || writing?.checked || writing?.closed)
        saveSummary(repo, state, { round: randomUUID(), answers: rounds, closed: writing?.closed, checked: writing?.checked, error: failReason(error, deadline) })
    }
    console.log(`BOARD-CONDITIONS-ANSWER 받은 답 ${kept.length}, 거절한 답 ${rejected.length}, 남은 자료 ${data.units.length}`)
    for (const line of writing?.lines ?? []) console.log(line)
    for (const one of rejected) console.log(`거절 ${one.label}: ${one.why}`)
    if (error) console.log(`답은 저장했다. 목록은 다음 새로 고침이 다시 만든다: ${error}`)
    else if (kept.length) {
      const issues = new Set(kept.map((one) => one.unit.issue))
      console.log(conditionLines({ ...listed, rows: listed.rows.filter((one) => issues.has(one.key)) }, seen(listed.at)).join("\n"))
    }
    return rejected.length || error ? 1 : 0
  })
}

// 사용자가 q 의 목록을 보고 답한 뒤에만 메인이 부른다. 표시부터 적어 중간에 멈춰도 기존 완료 닫기가 돌아오지 않는다
async function start(repo: string, board: string, id: string, excluded: string[]) {
  const why = await refusal(repo)
  if (why) throw new Error("첫 답을 받지 않았다. " + why)
  const at = githubRepo(repo)
  const store = refreshStore(board, repo)
  store.init()
  return lockBefore(store.lock, Date.now() + ROUND_MS, async () =>
    withIssueLock(repo, () => {
      const state = store.read()
      const list = state.conditions
      if (!id || !list?.first || list.first.id !== id || list.error || list.compareError) throw new Error("지금 보인 첫 목록 번호로 답한다")
      if (closeByConditions(repo) !== "on" || conditionMode(repo) !== "old") throw new Error("설정과 첫 답을 확인한다. 이미 시작했으면 다시 시작하지 않는다")
      const except = excluded.map((n) => {
        const key = at.repo.toLowerCase() + "#" + n
        if (!/^[1-9]\d*$/.test(n) || !list.rows.some((row) => row.key === key)) throw new Error("목록에 없는 이슈 번호다: " + n)
        return key
      })
      const data = readChecks(repo)
      const issues = readIssues(repo)
      issues.conditionsStarted = id
      writeIssues(repo, issues)
      data.start = { at: new Date().toISOString(), list: id, except: [...new Set(except)] }
      saveText(stateFile(repo, "issue-conditions.json"), JSON.stringify(data))
      delete list.first
      delete list.initial
      store.save(state)
      console.log("BOARD-CONDITIONS-START 사용자 답을 저장했다. 다음 회차부터 조건을 확인해 닫는다")
      return 0
    }),
  )
}

// 기록 하나가 넣은 체크를 뺀다. 사용자가 일반 터미널에서도 부르므로, worker 로 확인됐을 때만 거절한다
async function undo(repo: string, board: string, id: string): Promise<number> {
  const caller = await withRunDeadline(performance.now() + GUARD_MS, () => readCaller(repo, "")).catch(() => null)
  if (caller?.ok && caller.caller.kind === "worker") throw new Error("worker 는 되돌리지 않는다. 메인 세션이나 사용자가 부른다")
  const at = githubRepo(repo)
  const store = refreshStore(board, repo)
  store.init()
  const deadline = Date.now() + UNDO_MS
  const ok = await withRunDeadline(performance.now() + UNDO_MS, () =>
    lockBefore(store.lock, deadline, async () => {
      const budget = refreshBudget(repo, store.dir, deadline, () => {}, undefined, undefined, true, undefined, undefined, true)
      return await undoCheck({ repo, slug: at.repo, budget, canWrite: writeAccess(at.repo, budget), deadline, allowed: () => true }, readChecks(repo), id, (lines) => {
        console.log(`BOARD-CONDITIONS-UNDO ${id}`)
        for (const line of lines) console.log(line)
      })
    }),
  )
  return ok ? 0 : 1
}

export async function main(argv: string[]): Promise<number> {
  let values
  let verbs: string[]
  try {
    const parsed = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS, allowPositionals: true })
    values = parsed.values
    verbs = parsed.positionals
  } catch {
    console.error(boardHelp("conditions", []))
    return 2
  }
  if (values.help) {
    console.log(boardHelp("conditions", []))
    return 0
  }
  const starting = verbs[0] === "start"
  const answering = verbs[0] === "answer"
  const undoing = verbs[0] === "undo"
  const pr = values.pr === undefined ? undefined : /^#?([1-9]\d*)$/.exec(values.pr)?.[1]
  const modes = [starting, answering, undoing, values.pending, values["dry-run"], values["pr-block"] !== undefined].filter(Boolean).length
  if (
    verbs.length !== (undoing ? 2 : answering || starting ? 1 : 0) ||
    modes > 1 ||
    starting !== (values.list !== undefined) ||
    (!starting && values.except !== undefined) ||
    answering !== (values.file !== undefined) ||
    (values.pr !== undefined && (!values.pending || !pr)) ||
    (values.json && (starting || answering || undoing || values["pr-block"] !== undefined))
  ) {
    console.error(boardHelp("conditions", []))
    return 2
  }
  try {
    const cwd = resolve(values.repo ?? ".")
    const repo = mainCheckout(cwd)
    if (values["pr-block"] !== undefined) return prBlock(repo, values["pr-block"])
    const file = boardPath(cwd)
    if (!existsSync(file)) {
      console.log("보드가 없어 건너뛴다")
      return 0
    }
    if (starting) return await start(repo, file, values.list!, values.except ?? [])
    if (undoing) return await undo(repo, file, verbs[1])
    if (answering) return await answer(repo, file, values.file!)
    if (values.pending) {
      // 끈 뒤 다음 회차가 자료를 지우기 전에도 묻지 않는다
      if (closeByConditions(repo) === "off") {
        console.log("설정 issues.close_by_conditions 가 꺼져 있다. 대조할 자료가 없다")
        return 0
      }
      console.log(JSON.stringify(material(readCompare(repo), pr ? Number(pr) : undefined), null, 2))
      return 0
    }
    const saved = refreshStore(file, repo).read().conditions
    if (!values["dry-run"] && !saved) {
      const rule = closeByConditions(repo)
      console.log(
        rule === "off"
          ? "설정 issues.close_by_conditions 가 꺼져 있다. 지금 읽어 보려면 --dry-run 을 준다"
          : rule === "on"
            ? "아직 만든 목록이 없다. 다음 새로 고침이 만든다"
            : "설정 issues.close_by_conditions 를 읽지 못했다",
      )
      return rule === "unread" ? 1 : 0
    }
    const found = values["dry-run"] ? await readNow(repo, file, saved ?? emptyConditions()) : saved!
    if (values.json) console.log(JSON.stringify({ at: found.at, error: found.error, rows: found.rows }))
    else console.log(conditionLines(found, seen(found.at)).join("\n"))
    return found.error ? 1 : 0
  } catch (e) {
    console.error("board conditions:", (e as Error).message)
    return 1
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
