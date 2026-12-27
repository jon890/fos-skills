// `orch cleanup discard --ended`. 임시 워크트리 가운데 연결된 PR 이 끝난 것을 모아 한 번에 버린다. discard.ts 의 main 이 부른다.
// 묶음 넷과 연결된 PR 을 찾는 순서는 docs/features/orch/orphan-cleanup/design.md 의 "명령" 이 갖는다.
//
// 버려도 되는지의 판정, 경로마다의 지문, 삭제는 steps/discard-target.ts 의 것을 그대로 쓴다. 여기서는 PR 을 찾고, 나누고, 묶음의 지문을 만든다.
// 상주 루프는 부르지 않는다. 사람이나 메인 세션이 부를 때만 돈다.

import { createHash } from "node:crypto"
import { existsSync, readdirSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { allWorkers, cached, LookupError, sessionBase, workerWorktree, type WorkerRow } from "../lib/cleanup/ownership.ts"
import { pullsHolding, REMOTE_HEADS } from "../lib/cleanup/temp-commits.ts"
import { tempRecordAt } from "../lib/cleanup/temp-records.ts"
import { orchWord } from "../lib/commands.ts"
import { namesIn, realPath } from "../lib/fs.ts"
import { git } from "../lib/git.ts"
import { failureText, github } from "../lib/github/port.ts"
import { launchesAt, launchUnreadable } from "../lib/launch/launched.ts"
import { oneLine } from "../lib/output.ts"
import { shQuote } from "../lib/py.ts"
import { stateFile } from "../lib/state-layout.ts"
import { announce, confirmation, describe, inspect, isDir, locked, Refused, remove, shown, type Seen } from "./steps/discard-target.ts"
import { countsAsOwn, hiddenFiles, ownCandidates, statusEntries, unread } from "./steps/orphan-collect.ts"
import { isAncestor, prList, type Belongs } from "./steps/prs.ts"
import { rebasingBranch, worktrees, type Pr } from "./steps/shared.ts"

const out = (line: string) => void process.stdout.write(`${line}\n`)

// 연결된 PR. none 은 확정하지 못한 것이고, blocked 는 열려 있거나 조회하지 못한 것이다
type Linked = { kind: "ended"; prs: string } | { kind: "none"; why: string } | { kind: "blocked"; why: string }

type Numbers = { numbers: number[] } | { none: string } | { failed: string }

// 이 워크트리의 HEAD 가 거쳐 간 커밋(shas)과 만들 때 꺼낸 커밋(first). 만들 때의 기록만 설명이 비어 있다.
// git 이 오래된 기록을 지웠으면 가장 앞의 것이 처음이 아니라 first 는 null 이다
function headMoves(path: string): { shas: string[]; first: string | null } | { failed: string } {
  const read = (...format: string[]) => git(path, ["reflog", "show", ...format, "HEAD"])
  const texts = read("--format=%gs")
  const moves = read("--format=%H %gd", "--date=unix")
  const bad = [texts, moves].find((done) => done.code !== 0)
  if (bad) return { failed: `HEAD 를 옮긴 기록(reflog)을 읽지 못했다: ${oneLine(bad.stderr, 200)}` }
  const rows = moves.stdout.split("\n").slice(0, -1)
  const said = texts.stdout.split("\n").slice(0, -1)
  if (rows.length !== said.length) return { failed: "읽는 동안 HEAD 가 움직였다" }
  const shas = rows.map((row) => row.split(" ")[0])
  return { shas, first: said.at(-1) === "" ? (shas.at(-1) ?? null) : null }
}

// 그 PR 이 거기 띄운 worker 의 것이라고 확정할 수 있는지. 같은 이름을 다시 쓴 브랜치의 옛 PR 을 끝났다는 근거로 쓰지 않으려고, 이름이 같아도 커밋을 본다.
// 새 브랜치는 옛 PR 이 갈라진 커밋이나 머지된 커밋에서 시작할 수 있다. 그래서 끝 커밋이 다르면 앞쪽 커밋이 다른 원격 브랜치에 없을 때만 센다
function provenOwn(repo: string, name: string, tip: string, pr: Pr): Belongs {
  const belongs = countsAsOwn(repo, tip, pr, false)
  const head = String(pr.headRefOid)
  if (belongs !== "own" || tip === head) return belongs
  const older = isAncestor(repo, tip, head) ? tip : head
  const holding = git(repo, ["for-each-ref", "--contains", older, "--format=%(refname)", REMOTE_HEADS])
  if (holding.code !== 0) return "unknown"
  return holding.stdout.split("\n").some((ref) => ref && ref !== `${REMOTE_HEADS}${name}`) ? "other" : "own"
}

const brokenLaunch = (repo: string) => namesIn(stateFile(repo, "launched-workers")).find((name) => name.endsWith(".json") && launchUnreadable(repo, name.slice(0, -".json".length)))

// workerHere 는 띄우기 기록이 없어도 Orca 의 worker 목록에 그 자리의 worker 가 있다는 뜻이다.
// 이름에 든 숫자는 근거로 쓰지 않는다. 만든 기록이나 거기 띄운 worker 가 있으면 처음 꺼낸 커밋으로 넘겨짚지 않는다
function linkedNumbers(repo: string, base: string, path: string, { heads, tip: now }: Seen, workerHere: boolean): Numbers {
  // 읽지 못한 기록이 이 자리의 worker 와 열린 PR 을 가리킬 수 있다
  const broken = brokenLaunch(repo)
  if (broken) return { failed: `띄우기 기록 ${broken} 을 읽지 못했다` }
  const moves = headMoves(path)
  if ("failed" in moves) return moves
  // 같은 자리에 다시 만든 워크트리에는 옛 worker 의 띄우기 기록과 로컬 브랜치가 남아 있을 수 있다. 여기서 꺼낸 적 없는 커밋이면 이 자리의 작업이 아니다
  const wasHere = (tip: string) => tip === now || moves.shas.includes(tip)
  const record = tempRecordAt(repo, path)
  const numbers = typeof record !== "string" && "until" in record && "pr" in record.until ? [record.until.pr] : []
  const namesakes: string[] = []
  for (const { branch, tip } of heads) {
    for (const [name] of ownCandidates(repo, base, branch)) {
      const listed = prList(repo, name)
      if (!listed.ok) return { failed: `worker 브랜치 ${name} 의 PR 조회 실패` }
      for (const pr of listed.prs) {
        const belongs = wasHere(tip) ? provenOwn(repo, name, tip, pr) : "other"
        if (belongs === "unknown") return { failed: unread(repo, pr) }
        if (belongs === "own") numbers.push(Number(pr.number))
        else if (name === branch) namesakes.push(`#${pr.number}`)
      }
    }
  }
  if (numbers.length) return { numbers: [...new Set(numbers)] }
  // 저절로 풀리지 않는 것만 찾지 못한 것이다. 지금 읽지 못한 기록은 PR 을 가리킬 수 있다
  if (record !== "none" && "why" in record) return record.stuck ? { none: record.why } : { failed: record.why }
  if (record !== "none") return { none: "만든 기록의 끝나는 조건이 PR 이 아니고, 거기 띄운 worker 의 PR 도 없다" }
  if (namesakes.length) return { none: `브랜치 이름이 같은 PR ${namesakes.join(", ")} 이 거기 띄운 worker 의 것인지 확정하지 못했다` }
  if (workerHere || launchesAt(repo, path).length) return { none: "거기 띄운 worker 의 PR 이 없다" }

  const { first } = moves
  if (!first) return { none: "만든 기록이 없고, 처음 꺼낸 커밋도 알 수 없다" }
  const holding = pullsHolding(repo, first)
  if ("why" in holding) return { failed: holding.why }
  return holding.numbers.length ? holding : { none: `만든 기록이 없고, 처음 꺼낸 커밋 ${first.slice(0, 12)} 가 든 PR 도 없다` }
}

// PR 하나가 끝났는지. 상태는 늘 캐시 없이 읽는다. what 은 까닭에 적을 PR 의 이름이다
function endState(repo: string, n: number, what: string): { state: string } | { why: string } {
  const view = github().pulls.viewJson(n, "state", { cwd: repo, cache: false })
  if (!view.ok) return { why: `${what} #${n} 조회 실패 (${oneLine(failureText(view.failure), 200)})` }
  const state = String(view.value?.state)
  if (state === "OPEN") return { why: `${what} #${n} 이 열려 있다` }
  return state === "MERGED" || state === "CLOSED" ? { state } : { why: `${what} #${n} 의 상태를 알 수 없다 (${state})` }
}

// 지금 HEAD 가 든 PR. 원격에 없는 병합이면 합친 양쪽이 든 PR 이다. 합쳐 보기만 한 병합은 어느 PR 에도 없고 원격에 없는 커밋으로도 세지 않는다
function pullsAtHead(repo: string, tip: string): ReturnType<typeof pullsHolding> {
  const listed = git(repo, ["rev-list", "--topo-order", "--reverse", "--parents", tip, "--not", `--glob=${REMOTE_HEADS}*`])
  if (listed.code !== 0) return { why: `HEAD 의 이력을 읽지 못했다: ${oneLine(listed.stderr, 200)}` }
  const local = new Map(
    listed.stdout
      .split("\n")
      .map((row) => row.split(" "))
      .map(([sha, ...parents]) => [sha, parents] as const),
  )
  const numbers = new Set<number>()
  const seen = new Set<string>()
  for (const queue = [tip]; queue.length;) {
    const sha = queue.pop()!
    if (seen.has(sha)) continue
    seen.add(sha)
    const holding = pullsHolding(repo, sha)
    if ("why" in holding) return holding
    for (const n of holding.numbers) numbers.add(n)
    const parents = local.get(sha) ?? []
    if (!holding.numbers.length && parents.length > 1) queue.push(...parents)
  }
  return { numbers: [...numbers] }
}

// 하나라도 열려 있거나 상태를 모르면 끝난 것이 아니다.
// 지금 HEAD 가 든 PR 은 막는 근거로만 쓴다. 다른 PR 의 커밋으로 옮겨 일하고 있을 수 있어서다. 끝났어도 연결된 PR 로 세지 않는다
function linkedPr(repo: string, base: string, path: string, target: Seen, workerHere: boolean): Linked {
  const found = linkedNumbers(repo, base, path, target, workerHere)
  if ("failed" in found) return { kind: "blocked", why: `연결된 PR 을 확인하지 못했다 (${found.failed})` }
  const numbers = "none" in found ? [] : found.numbers
  const states: string[] = []
  for (const n of numbers) {
    const end = endState(repo, n, "연결된 PR")
    if ("why" in end) return { kind: "blocked", why: end.why }
    states.push(`#${n} ${end.state}`)
  }
  const here = pullsAtHead(repo, target.tip)
  if ("why" in here) return { kind: "blocked", why: `지금 HEAD 가 든 PR 을 확인하지 못했다 (${here.why})` }
  for (const n of here.numbers.filter((other) => !numbers.includes(other))) {
    const end = endState(repo, n, "지금 HEAD 가 든 PR")
    if ("why" in end) return { kind: "blocked", why: end.why }
  }
  if ("none" in found) return { kind: "none", why: found.none }
  return { kind: "ended", prs: states.join(", ") }
}

// 작업 폴더가 없는(bare) git 저장소인지. 이름을 바꾼 .git 도 여기에 걸린다
const bareRepo = (dir: string) => existsSync(join(dir, "HEAD")) && isDir(join(dir, "objects")) && isDir(join(dir, "refs"))

const isRepo = (dir: string) => existsSync(join(dir, ".git")) || bareRepo(dir)

// 폴더 안에서 git 저장소를 찾는다. 찾은 저장소의 안은 더 보지 않고, 심볼릭 링크는 따라가지 않는다
function reposUnder(root: string, top: string): string[] {
  const found: string[] = []
  for (const queue = [top]; queue.length;) {
    const dir = queue.pop()!
    const at = join(root, dir)
    if (isRepo(at)) found.push(`${dir}/`)
    else for (const entry of readdirSync(at, { withFileTypes: true })) if (entry.isDirectory()) queue.push(join(dir, entry.name))
  }
  return found
}

// 안에 든 다른 git 저장소. status 는 그 폴더 이름만 내고 안의 커밋은 알리지 않는다. bare 저장소는 파일로 나온다.
// 이름으로 통째로 버리는 무시 폴더(droppedDirs)와 추적하는 파일이 있는 폴더의 저장소는 status 에 나오지 않아 직접 찾는다
function nestedRepos(path: string, { droppedDirs }: Seen): string[] {
  const status = shown("커밋 안 된 파일", path, "--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none")
  const listed = statusEntries(status).flatMap(({ path: file }) => {
    if (file.endsWith("/")) return [file]
    return basename(file) === "HEAD" && bareRepo(join(path, dirname(file))) ? [`${dirname(file)}/`] : []
  })
  const tracked = new Set<string>()
  for (const file of shown("추적하는 파일", path, "ls-files", "-z").split("\0")) {
    for (let dir = dirname(file); dir !== "." && !tracked.has(dir); dir = dirname(dir)) tracked.add(dir)
  }
  const inside = [...tracked].filter((dir) => isRepo(join(path, dir))).map((dir) => `${dir}/`)
  return [...new Set([...listed, ...inside, ...droppedDirs.flatMap((dir) => reposUnder(path, dir))])]
}

// 사라질 것이 커밋 안 된 변경과 추적하지 않는 파일뿐인지. status 에 안 보이게 표시한 파일은 일부러 고쳐 둔 것일 수 있어 사용자에게 묻는다
function onlyFiles(path: string, { temp, stuck, stopped, autostash, sequence, keptIgnored }: Seen): boolean {
  if (!temp || temp.left.length || temp.rest.length || stuck.length || stopped || autostash.length || sequence || keptIgnored.length) return false
  return !hiddenFiles(shown("status 에 안 보이게 표시한 파일", path, "ls-files", "-v", "-z")).length
}

type Ended = { path: string; lines: string[]; confirm: string; workerHere: boolean }
type Reason = { path: string; why: string }
type Groups = { together: Ended[]; ask: Ended[]; unfound: Reason[]; untouched: Reason[] }

const isStop = (e: unknown): e is Error => e instanceof Refused || e instanceof LookupError
const messageOf = (e: unknown): string => oneLine(String((e as Error)?.message ?? e), 300)

async function sortOut(repo: string, base: string): Promise<Groups> {
  const groups: Groups = { together: [], ask: [], unfound: [], untouched: [] }
  // 워크트리마다 모든 Run 의 worker 를 다시 읽지 않는다. 지울 때는 remove 가 새로 읽는다
  const workers = cached<WorkerRow[]>(allWorkers)
  const paths = worktrees(repo)
    .filter(([, branch]) => !branch)
    .map(([path]) => realPath(path))
  for (const path of paths.sort()) {
    try {
      if (!isDir(path)) throw new Refused("폴더가 없고 git 등록만 남았다")
      const rebasing = rebasingBranch(path)
      if (rebasing) throw new Refused(`브랜치 ${rebasing} 를 rebase 하던 워크트리다`)
      const session = sessionBase(path)
      if (session) throw new Refused(session)
      const target = await inspect(repo, base, { path }, workers)
      const workerHere = (await workers()).some((row) => workerWorktree(row) === path)
      const linked = linkedPr(repo, base, path, target, workerHere)
      if (linked.kind === "blocked") throw new Refused(linked.why)
      if (linked.kind === "none") {
        groups.unfound.push({ path, why: linked.why })
        continue
      }
      const lines: string[] = []
      describe(repo, base, target, (line) => lines.push(line))
      lines.splice(1, 0, `연결된 PR: ${linked.prs}`)
      const nested = nestedRepos(path, target)
      if (nested.length) lines.push(`안에 든 다른 git 저장소 ${nested.length}개: ${nested.join(", ")}. 그 안의 커밋이 원격에 있는지는 보지 않았다`)
      groups[!nested.length && onlyFiles(path, target) ? "together" : "ask"].push({ path, lines, confirm: confirmation(target), workerHere })
    } catch (e) {
      // 하나를 읽다 난 오류가 다른 것을 막지 않는다
      groups.untouched.push({ path, why: isStop(e) ? e.message : `확인하지 못했다 (${messageOf(e)})` })
    }
  }
  return groups
}

// 묶음에 든 경로와 경로마다의 지문을 모두 섞는다. 하나가 바뀌거나 들고 나면 달라진다
function groupConfirmation(together: Ended[]): string {
  const seen = together.map(({ path, confirm }) => [path, confirm])
  return createHash("sha256").update(JSON.stringify(seen)).digest("hex").slice(0, 16)
}

function show(repo: string, { together, ask, unfound, untouched }: Groups, given: string): void {
  const command = (rest: string) => `${orchWord()} cleanup discard ${rest}${given}`
  const one = (path: string) => command(`${shQuote(path)} --repo ${shQuote(repo)}`)
  out(`함께 버릴 수 있음 ${together.length}개: PR 이 끝났고, 사라질 것이 커밋 안 된 변경과 추적하지 않는 파일뿐이다`)
  for (const { lines } of together) lines.forEach((line, i) => out(`${i ? "    " : "  "}${line}`))
  if (together.length) out(`  목록을 읽고 모두 버리려면: ${command(`--ended --repo ${shQuote(repo)} --confirm ${groupConfirmation(together)}`)}`)
  out(`사용자에게 물을 것 ${ask.length}개: PR 은 끝났지만 다시 만들 수 없는 것이 사라진다. 버려도 되는지 사용자에게 묻고 하나씩 버린다`)
  for (const { path, lines } of ask) {
    lines.forEach((line, i) => out(`${i ? "    " : "  "}${line}`))
    out(`    버리라고 하면: ${one(path)}`)
  }
  out(`PR 을 찾지 못함 ${unfound.length}개: 쓰지 않는 것이면 하나씩 버린다`)
  for (const { path, why } of unfound) {
    out(`  ${path}: ${why}`)
    out(`    버리려면: ${one(path)}`)
  }
  out(`건드리지 않음 ${untouched.length}개`)
  for (const { path, why } of untouched) out(`  ${path}: ${why}`)
  out("stash 는 지우지 않는다")
}

async function discardTogether(repo: string, base: string, confirm: string): Promise<number> {
  const { together } = await sortOut(repo, base)
  if (!together.length || groupConfirmation(together) !== confirm) {
    throw new Refused("미리 본 뒤 함께 버릴 묶음이나 그 내용이 바뀌었다. 아무것도 지우지 않았다. --confirm 없이 다시 보고 확인한다")
  }
  const removed: string[] = []
  const skipped: { path: string; reason: string }[] = []
  let failed = false
  for (const item of together) {
    const { path } = item
    // 처음 꺼낸 커밋으로 찾은 PR 이 다시 열린 것은 discard 의 확인에 걸리지 않는다
    const recheck = (target: Seen) => {
      const linked = linkedPr(repo, base, path, target, item.workerHere)
      if (linked.kind !== "ended") throw new Refused(linked.why)
    }
    try {
      const code = await remove(repo, base, { path }, item.confirm, { recheck, removed: async (at) => void removed.push(at) })
      failed ||= code !== 0
    } catch (e) {
      failed = true
      const reason = isStop(e) ? e.message : messageOf(e)
      // 지운 뒤의 뒷일에서 난 오류는 남긴 것이 아니다
      if (removed.includes(path)) out(`지운 뒤 처리 실패 ${path}: ${reason}`)
      else {
        skipped.push({ path, reason })
        out(`남김 ${path}: ${reason}`)
      }
    }
  }
  out(`임시 워크트리 ${removed.length}개를 지우고 ${skipped.length}개를 남겼다`)
  if (removed.length) await announce(repo, base, removed, skipped)
  return failed ? 1 : 0
}

// confirm 이 없으면 묶음만 보이고 아무것도 지우지 않는다. given 은 안내하는 명령에 붙일 옵션이다. 돌려주는 값은 종료 코드다
export async function discardEnded(repo: string, base: string, confirm: string | undefined, given: string): Promise<number> {
  if (confirm !== undefined) return locked(repo, () => discardTogether(repo, base, confirm))
  show(repo, await sortOut(repo, base), given)
  return 0
}
