// 배포 뒤 할 일 목록의 파일과 보드 반영, 루프 알림. 값을 정하는 규칙은 core/followups.ts 가 소유한다.
//
// 파일: <orch 루트>/state/followups.json. 값은 { items: Followup[] } 이다. 저장소마다 하나고 워크트리끼리 함께 쓴다.
//     마무리 여럿과 루프, 코디네이터 명령이 함께 쓰므로 쓰기는 옆 잠금(followups.json.lock, lib/owner-lock.ts) 안에서 읽고 고쳐 rename 한다.
//     잠금은 쥔 프로세스가 살아 있으면 넘겨받지 않는다. 보드 명령(60초까지)이 잠금 안에서 돌기 때문이다. 잡지 못하면 던진다.
//     파일이 JSON 이 아니면 `followups.json.broken-<시각>` 으로 옮기고 빈 목록으로 다시 시작하며 stderr 에 경고 한 줄을 낸다.
//     그대로 두면 그 저장소의 기능 PR 마무리가 모두 FINISH-FAIL 로 멈추고 고칠 명령이 없었다(PR 558 리뷰). 옮긴 파일에서 항목을 직접 되살린다.
//     할 일이 없다고 보고 끝내거나 치우는 자리(마무리, 요청 완료, 지시서 정리)와 루프는 옮기지 않는 peekFollowups 로 읽는다.
//     깨진 파일이나 옮겨 둔 파일이 있으면 되살리거나 치울 때까지 멈추고 그 경로를 알린다. `orch doctor` 도 같은 파일을 알린다
//
// 보드 반영(updateWithBoard): 연결된 보드 항목에는 대기 단계를 붙이고, 없으면 별도 followup-<PR> 항목을 만든다.
//     완료하면 해당 단계나 별도 항목을 끝낸다. 보드가 없으면 건너뛴다.
//     보드 반영이 실패해도 목록은 그대로 쓴다. 목록이 원본이고 보드는 보여 주는 자리다.
//     보드는 목록을 쓴 같은 잠금 안에서, 방금 쓴 목록의 그 항목 값으로만 쓴다. 받아 둔 값으로 보드를 쓰는 경로는 없다.
//     따로 쓰면 늦게 끝난 대기 쓰기가 followup done 의 끝남을 덮어 보드가 대기로 돌아갔다(PR 558 리뷰)
//
// 루프 확인(followupTick): 상주 루프가 틱마다 부른다(loop/steps/followups.ts).
//     1. 배포를 확인하지 못한 항목(failure, timeout)은 배포 설정(finish.deploy_workflow 와 deploy_branch)이 있으면 그 머지 커밋이
//        배포됐는지 다시 본다(core/deploy.ts 의 deployVerdict, 배포 실행 목록은 틱마다 한 번). 성공이면 success 로 적는다.
//        배포 설정이 없으면 다시 보지 않는다. 마무리가 none 으로 적어 머지 즉시 확인한 것으로 보기 때문이다
//     2. 배포를 확인했고 알리지 않은 항목을 모두 묶어 Run 에 FOLLOWUP-READY 한 번을 보낸다(core/followups.ts 의 noticeText).
//        보드의 미러 줄에 배포 뒤 확인이 붙은 항목은 빼고 알리지 않는다. 확인이 통과하면 finishFollowup 으로 끝난다(lib/advance/step-checks.ts)
//        항목에서 제외한 PR 을 기다리는 확인은 돌지 않으므로 그 항목은 빼지 않고 알린다
//        보낸 뒤에만 notified_at 을 적는다. 보내지 못하면 다음 틱이 다시 보낸다. 알린 항목은 다시 알리지 않는다
//     목록 파일이 없거나 비었으면 gh 와 Orca 를 부르지 않는다. 목록을 읽지 못하면 던지고, 루프가 틱마다 이유를 남긴다.
//
// 끝내기(finishFollowup): `orch followup done` 과 배포 뒤 확인의 통과가 함께 쓴다. 목록을 끝내고 같은 잠금 안에서 보드를 쓴 뒤
//     그 PR 의 마무리(finish-pr.ts)를 백그라운드로 다시 띄워 지시서 정리, 업무 완료, 보드 done 까지 가게 한다.
//     pid 파일은 처음 마무리가 쓴 것(항목의 pid_file)이고, 없으면 <orch 루트>/queue/finish-<PR>.pid 다. 출력은 그 옆 finish-<PR>.out 이다.
//     같은 PR 의 마무리가 이미 돌면 다시 돌기 표시(lib/queue/finish-claim.ts 의 askRerun)만 남긴다.
//     다시 띄우는 마무리에는 처음 마무리의 옵션(finish_args)을 그대로 주고, run 을 주면 그 값이 앞선다

import { closeSync, existsSync, openSync, readdirSync, readFileSync, renameSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { withOwnerLock } from "../owner-lock.ts"
import { boardItemId, boardTitle, checkedFollowups, dueFollowups, markDeployed, markDone, markNotified, noticeText, pruneFollowups, undeployedFollowups } from "../../core/followups.ts"
import { parseFollowups, type Followup, type Followups } from "../../core/followups.schema.ts"
import { boardPath, writeBoard } from "../board/board-file.ts"
import { peekFollowState } from "../board/board-follow-state.ts"
import { ignoredPrs } from "../board/board-unmatched.ts"
import { find, itemView, type BoardOp } from "../../../../../modules/work-board/ops.ts"
import { parseStepMark } from "../../../../../extensions/work-board/hooks/step-marks.js"
import { deployVerdict, parseRuns } from "../../core/deploy.ts"
import type { RunRow } from "../../core/deploy.ts"
import { outside } from "../github/outside.ts"
import { git } from "../git.ts"
import { saveText, savedText } from "../fs.ts"
import { makeParent, pathOf } from "../paths.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { launchDetached, scriptCommand } from "../proc.ts"
import { scriptPath } from "../commands.ts"
import { askRerun, finishRunning } from "../queue/finish-claim.ts"

export type { Followup } from "../../core/followups.schema.ts"

export const followupsFile = (repo: string): StateFile => stateFile(repo, "followups.json")

// 파일을 옮기거나 고치지 않고 읽는다. 깨졌거나 옮겨 둔 깨진 파일(.broken-*)이 있으면 그 경로를 담아 던진다
export function peekFollowups(repo: string): Followup[] {
  const file = followupsFile(repo)
  const broken = file.read((path) =>
    (existsSync(dirname(path)) ? readdirSync(dirname(path)).filter((name) => name.startsWith(`${basename(path)}.broken-`)) : []).map((name) => join(dirname(path), name)),
  )
  if (broken.length) throw new Error(`깨진 후속 검증 파일이 남아 있다: ${broken.join(", ")}`)
  const text = savedText(file)
  if (text === null) return []
  try {
    return parseFollowups(JSON.parse(text))
  } catch (e) {
    throw new Error(`후속 검증 파일을 읽지 못했다: ${String(file)}: ${(e as Error).message}`)
  }
}

export function loadFollowups(repo: string): Followup[] {
  const file = followupsFile(repo)
  const text = savedText(file)
  if (text === null) return []
  try {
    return parseFollowups(JSON.parse(text))
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e
    return withOwnerLock(file.beside(".lock"), () => readItems(file))
  }
}

// 잠금 안에서 부른다. 머리 주석의 「파일」 대로 깨진 파일은 옮기고 빈 목록이다
function readItems(file: StateFile): Followup[] {
  const text = savedText(file)
  if (text === null) return []
  try {
    return parseFollowups(JSON.parse(text))
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e
    const moved = file.write((path) => {
      const broken = `${path}.broken-${new Date().toISOString().replace(/[:.]/g, "-")}`
      renameSync(path, broken)
      return broken
    })
    process.stderr.write(`배포 뒤 할 일 목록이 JSON 이 아니라 ${moved} 로 옮기고 빈 목록으로 다시 시작한다: ${e.message}\n`)
    return []
  }
}

type Change<T> = (items: Followup[]) => { items: Followup[]; value: T }

// 잠금 안에서 읽고 고쳐 쓴 뒤 after 에 지금 목록을 준다. change 가 같은 배열을 돌려주면 쓰지 않는다
function locked<T, R>(repo: string, change: Change<T>, after: (items: Followup[], value: T) => R): R {
  const file = followupsFile(repo)
  return withOwnerLock(
    file.beside(".lock"),
    () => {
      const before = readItems(file)
      const got = change(before)
      let items = before
      if (got.items !== before) {
        items = pruneFollowups(got.items, Date.now())
        saveText(file, `${JSON.stringify({ items } satisfies Followups, null, 2)}\n`)
      }
      return after(items, got.value)
    },
    { waitMs: 90_000 },
  )
}

export function updateFollowups<T>(repo: string, change: Change<T>): T {
  return locked(repo, change, (_items, value) => value)
}

// 목록을 고치고, 같은 잠금 안에서 그 PR 의 보드 항목을 방금 쓴 목록의 값으로 쓴다(머리 주석의 「보드 반영」).
// board 는 반영한 줄이나 건너뛴 이유다. 실패는 `실패:` 로 시작한다. 목록에 그 PR 이 없으면 `항목 없음` 이다.
// options 를 주지 않으면 그 항목의 finish_args(처음 마무리의 옵션)에 든 --board 를 쓴다
export function updateWithBoard<T>(repo: string, pr: number, change: Change<T>, options?: BoardOptions): { value: T; board: string } {
  return locked(repo, change, (items, value) => {
    const item = items.find((one) => one.pr === pr)
    return { value, board: item ? mirrorBoard(repo, item, options ?? boardOptionsOf(item.finish_args)) : "항목 없음" }
  })
}

// 옵션 목록의 --board 값. `--board x` 와 `--board=x` 를 받는다
export function boardOptionsOf(args: string[]): BoardOptions {
  const value = (name: string): string | null => {
    for (let i = args.length - 1; i >= 0; i--) {
      if (args[i] === name && i + 1 < args.length) return args[i + 1]
      if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1)
    }
    return null
  }
  return { file: value("--board") }
}

// 후속 검증을 코디네이터가 끝낸 PR 인가. 목록을 읽지 못하면 끝나지 않은 것으로 본다
export function followupDone(repo: string, pr: number | string): boolean {
  try {
    return loadFollowups(repo).some((item) => item.pr === Number(pr) && item.done_at !== null)
  } catch {
    return false
  }
}

export type BoardOptions = { file?: string | null }

// 머리 주석의 「보드 반영」. 목록의 잠금 안에서만 부른다(updateWithBoard)
function mirrorBoard(repo: string, item: Followup, options: BoardOptions): string {
  let file: string
  try {
    file = boardPath(repo, options.file ?? null)
  } catch (e) {
    return `실패: 보드 경로를 정하지 못했다: ${(e as Error).message}`
  }
  if (!existsSync(file)) return "보드 없음"
  if (item.board_item) return mirrorStep(file, item, item.board_item)

  const id = boardItemId(item.pr)
  const op: BoardOp = item.done_at ? { kind: "set", id, status: "done" } : { kind: "set", id, status: "wait", fields: { title: boardTitle(item) }, detail: [item.text.replace(/\s+/g, " ").trim()] }
  const done = writeBoard(file, [op])
  if (!done.result.ok) return `실패: 보드 ${id}: ${done.stderr.replace(/\s+/g, " ").trim()}`
  return `보드 ${id} ${item.done_at ? "done" : "wait"}`
}

// 배포 뒤 확인 단계를 그 항목에 두거나 끝낸다. 잠금 안의 보드로 지금 단계를 읽고 정하므로 다른 쓰기와 엇갈려도 다시 읽지 않는다
function mirrorStep(file: string, item: Followup, id: string): string {
  // 번호 앞에 #을 쓰면 기존 PR 머지 단계로 인식해 배포 뒤 확인까지 자동으로 끝낸다.
  const label = `배포 뒤 확인 (PR ${item.pr})`
  const body = `${label} · ${item.text
    .replace(/(?:PR\s+)?#(?=\d)/gi, "PR ")
    .replace(/\s+/g, " ")
    .trim()}`
  const done = item.done_at !== null
  const status = `보드 ${id} 배포 뒤 확인 ${done ? "done" : "wait"}`
  let answer = status
  const written = writeBoard(file, (board) => {
    const found = find(board, id)
    if (!found) return { refuse: { kind: "no-item", message: `항목이 없다: ${id}` } }
    const view = itemView(found, found.status)
    const steps = view.lines.filter((line) => line.number !== null)
    const current = steps.find((line) => parseStepMark(line.text)?.body.startsWith(`${label} · `))
    answer = status
    if (done && !current) {
      answer = "단계 없음"
      return []
    }
    const number = current?.number ?? Math.max(0, ...steps.map((line) => line.number ?? 0)) + 1
    const text = done && current ? current.text : `${number}. [wait] ${body}`
    if (current?.text === text && current.done === done && (done || view.status !== "done")) return []

    const source = current?.in ?? steps[0]?.in ?? "details"
    const lines = view.lines.filter((line) => line.in === source)
    const fresh = { text, done }
    const next = (current ? lines.map((line) => (line === current ? fresh : line)) : [...lines, fresh]).map((line) => `${line.done ? "✓ " : "[ ] "}${line.text}`)
    return [{ kind: "set", id, ...(!done && view.status === "done" ? { status: "wait" } : {}), ...(source === "details" ? { detail: next } : { next }) }]
  })
  if (!written.result.ok) return `실패: 보드 ${id}: ${written.stderr.trim()}`
  return answer
}

export type DeploySettings = { workflow: string; branch: string }

// 머지 커밋이 배포됐는지 본다. 배포 실행 목록은 cache 에 한 번만 읽는다
export function deployedNow(repo: string, merge: string, deploy: DeploySettings, cache: { runs: RunRow[] | null }): boolean {
  if (!/^[0-9a-f]{7,64}$/i.test(merge)) return false
  if (cache.runs === null) {
    // 이름만 적으면 이름이 같은 태그를 받아, 배포된 커밋이 없어 배포를 영영 확인하지 못한다.
    // baseRefspec 과 같은 값이다. lib/pr/merge-readiness.ts 를 불러오면 import 가 순환해 여기 적는다
    git(repo, ["fetch", "-q", "origin", `+refs/heads/${deploy.branch}:refs/remotes/origin/${deploy.branch}`])
    const runs = outside().deployRuns({ branch: deploy.branch, workflow: deploy.workflow }, { cwd: repo })
    cache.runs = runs.code === 0 ? parseRuns(runs.stdout) : []
  }
  const tip = git(repo, ["rev-parse", `refs/remotes/origin/${deploy.branch}`])
  const isAncestor = (ancestor: string, sha: string) => git(repo, ["merge-base", "--is-ancestor", ancestor, sha]).code === 0
  return deployVerdict(cache.runs, merge, isAncestor, tip.code === 0 ? tip.stdout.trim() : "").verdict === "success"
}

export type TickDeps = {
  // 배포 설정. 없으면 배포를 다시 보지 않는다
  deploy: DeploySettings | null
  // 알림을 보낼 Run. 없으면 알리지 않는다
  run: string | null
  notify: (run: string, text: string) => { ok: true } | { ok: false; error: string }
  deployed?: (merge: string) => boolean
  now?: () => string
  // 배포 뒤 확인이 붙은 미러 줄의 `<보드 항목>#<PR>`. 없으면 기본 보드에서 읽는다
  checked?: ReadonlySet<string>
}

// 기본 보드에서 배포 뒤 확인이 붙은 미러 줄의 PR. 보드나 연결 기록을 읽지 못하면 빈 집합이다(알림을 잃지 않는 쪽)
function checkedOnBoard(repo: string): Set<string> {
  try {
    const file = boardPath(repo)
    if (!existsSync(file)) return new Set()
    const raw = JSON.parse(readFileSync(file, "utf8")).items
    const links = peekFollowState(repo).prs
    return checkedFollowups(Array.isArray(raw) ? raw : [], (item) => ignoredPrs(repo, { ...item, id: String(item.id) }, links))
  } catch {
    return new Set()
  }
}

export type TickResult = { deployed: number[]; notified: number[]; error: string | null }

// 머리 주석의 「루프 확인」
export function followupTick(repo: string, deps: TickDeps): TickResult {
  const result: TickResult = { deployed: [], notified: [], error: null }
  // 파일이 없는지부터 보면 옮겨 둔 깨진 파일을 할 일 없음으로 본다
  const items = peekFollowups(repo)
  if (items.length === 0) return result
  const now = deps.now ?? (() => new Date().toISOString())
  const cache = { runs: null as RunRow[] | null }
  const deployed = deps.deployed ?? ((merge: string) => deps.deploy !== null && deployedNow(repo, merge, deps.deploy, cache))
  const pending = deps.deploy ? undeployedFollowups(items) : []
  const confirmed = pending.filter((item) => deployed(item.merge_commit)).map((item) => item.pr)
  if (confirmed.length > 0) {
    updateFollowups(repo, (items) => ({ items: markDeployed(items, confirmed), value: null }))
    result.deployed = confirmed
  }
  if (!deps.run) return result
  const due = dueFollowups(peekFollowups(repo), deps.checked ?? checkedOnBoard(repo))
  if (due.length === 0) return result
  const sent = deps.notify(deps.run, noticeText(due))
  if (!sent.ok) {
    result.error = sent.error
    return result
  }
  const prs = due.map((item) => item.pr)
  // 보낸 뒤 이 기록이 실패하면 다음 틱이 같은 알림을 다시 보낸다. 알림을 잃는 것보다 한 번 더 받는 쪽을 택했다
  updateFollowups(repo, (items) => ({ items: markNotified(items, prs, now()), value: null }))
  result.notified = prs
  return result
}

export type FinishOptions = { note?: string | null; run?: string; notMain?: string; noFinish?: boolean }
export type FinishResult = { result: "done" | "already" | "missing"; board: string; lines: string[]; ok: boolean }

// 머리 주석의 「끝내기」. lines 는 `orch followup done` 이 그대로 내는 결과 줄이다. 마무리를 띄우지 못하면 ok 가 false 다
export async function finishFollowup(repo: string, pr: number, options: FinishOptions = {}): Promise<FinishResult> {
  const {
    value: { result, item },
    board,
  } = updateWithBoard(repo, pr, (items) => {
    const made = markDone(items, pr, new Date().toISOString(), options.note?.trim() || null)
    return { items: made.items, value: { result: made.result, item: made.items.find((one) => one.pr === pr) ?? null } }
  })
  if (result === "missing") return { result, board, lines: [`FOLLOWUP-MISSING #${pr}`], ok: false }
  const lines = [result === "done" ? `FOLLOWUP-DONE #${pr}` : `FOLLOWUP-ALREADY #${pr}`]
  if (board.startsWith("실패:")) lines.push(`FOLLOWUP-BOARD-FAIL #${pr} ${board.slice("실패:".length).trim()}`)
  if (options.noFinish) return { result, board, lines, ok: true }
  // 마무리를 띄우다 던져도 목록은 이미 끝났으므로 앞선 결과 줄을 잃지 않게 실패 줄로 바꾼다
  let finish: { ok: boolean; line: string }
  try {
    finish = await restartFinish(repo, pr, options.run, options.notMain, item)
  } catch (e) {
    finish = { ok: false, line: `FINISH-START-FAIL ${pr} ${(e as Error).message.replace(/\s+/g, " ")}` }
  }
  return { result, board, lines: [...lines, finish.line], ok: finish.ok }
}

// 처음 마무리의 옵션(finish_args)에서 --run 을 뺀다. --run 을 주면 그 값이 앞선다
function withoutRun(args: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--run") {
      i += 1
      continue
    }
    if (args[i].startsWith("--run=")) continue
    out.push(args[i])
  }
  return out
}

async function restartFinish(repo: string, pr: number, runId: string | undefined, notMain: string | undefined, item: Followup | null): Promise<{ ok: boolean; line: string }> {
  // 처음 마무리가 --finish-log-dir 로 다른 pid 파일을 썼으면 같은 자리를 이어 쓴다. 도는지는 pid 파일이 아니라 실행권으로 본다
  const pidFile = item?.pid_file ?? join(pathOf("queue", repo), `finish-${pr}.pid`)
  const dir = dirname(pidFile)
  makeParent(join(dir, "x"), repo)
  // 도는 마무리가 이미 대기 경로를 지났을 수 있어, 끝날 때 한 번 더 돌게 표시를 남긴다(규칙은 lib/queue/finish-claim.ts 머리 주석).
  // 표시를 먼저 쓰고 실행권을 본다. 살아 있으면 그 마무리가 끝내기 전에 표시를 본다. 아니면 표시를 둔 채 새 마무리를 띄운다.
  // 새 마무리는 실행권을 잡으면 표시를 지우고, 끝나던 마무리가 아직 쥐고 있어 잡지 못하면 그 마무리가 놓은 뒤 표시를 보고 한 번 더 돈다
  askRerun(repo, pr)
  if (finishRunning(repo, pr)) return { ok: true, line: `FINISH-RUNNING ${pr} ${pidFile}` }
  const outFile = join(dir, `finish-${pr}.out`)
  const finishArgs = item?.finish_args ?? []
  const replay = runId ? withoutRun(finishArgs) : finishArgs
  const args = [String(pr), "--repo", repo, "--pid-file", pidFile, ...replay, ...(runId ? ["--run", runId] : []), ...(notMain !== undefined ? ["--not-main", notMain] : [])]
  const cmd = scriptCommand(process.env.FINISH_PR || scriptPath("finish-pr"), args)
  // 새 세션으로 띄우고 시작만 기다린다. 띄운 뒤 부른 쪽이 끝나도 마무리는 이어 돈다. 테스트는 lib/proc.ts 의 withDetached 로 바꿔 넣는다
  const fd = openSync(outFile, "w")
  let launched
  try {
    launched = await launchDetached(cmd, process.cwd(), fd)
  } finally {
    closeSync(fd)
  }
  if (!launched.ok) return { ok: false, line: `FINISH-START-FAIL ${pr} ${`${cmd[0]} 를 실행하지 못했다: ${launched.error}`.replace(/\s+/g, " ")}` }
  return { ok: true, line: `FINISH-STARTED ${pr} ${outFile}` }
}
