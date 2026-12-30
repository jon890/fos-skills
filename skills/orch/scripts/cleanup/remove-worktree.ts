// 터미널 소유 상태와 작업 디렉터리 사용자를 확인하고 발행한 깨끗한 워크트리를 지운다.
//
// 사용법, 옵션, 종료 코드는 lib/help/cleanup.ts 의 WORKTREE 가 소유한다(`orch cleanup worktree --help`).
// 짧은 출력(진입점의 orch cleanup worktree, lib/output.ts): REMOVED <경로>, REMOVED branch:<브랜치>, KEPT <대상> <이유>, ABSENT <경로>,
// NOT-WORKTREE <경로>, REFUSED <이유 첫 줄>, CLOSED <터미널> 과 Docker 줄의 판정(lib/cleanup/docker.ts 의 dockerShortLine)만 낸다.
// 거부하는 경우: 그 경로를 쓰는 프로세스가 --wait 초 뒤에도 남았다, 커밋 안 된 변경이 있다,
// 원격 어디에도 없는 커밋이 있다, HEAD 가 --merged-head 의 조상이 아니다, 안에 다른 워크트리나 다른 git 저장소가 있다, 진행 중인 rebase, git am, merge, cherry-pick, revert, bisect, git notes merge 가 있다. 이유를 출력한다.
// 안쪽 워크트리: git 이 무시하는 폴더에 있으면 `git worktree remove` 가 막지 않고 그 안의 커밋 안 된 변경까지 지운다. 폴더가 이미 없는 등록은 세지 않는다.
// 안쪽 저장소: 추적 파일이 있는 폴더나 무시 폴더에 따로 만든 git 저장소는 git status 가 깨끗해도 그 안의 커밋과 함께 사라진다(lib/cleanup/nested-repos.ts).
// 진행 중인 rebase: 멈춘 동안 git status 가 깨끗하고 HEAD 가 원격에 있을 수 있지만, 커밋 안 된 변경은 rebase 폴더의 autostash 만 가리킨다.
//     `git merge --autostash` 가 커밋 전에 멈춰도 같다. 그 변경은 MERGE_AUTOSTASH 만 가리킨다.
//     충돌을 한쪽으로만 풀고 커밋하지 않은 merge(MERGE_HEAD)와 bisect(BISECT_LOG)도 상태가 깨끗해 보인다.
// 브랜치 없는 워크트리는 지우기 바로 앞에서 HEAD 를 다시 읽는다. 확인한 뒤 생긴 커밋은 워크트리와 함께 사라진다.
// --look: 정리(cleanup sweep)가 마지막 확인 앞에서 읽은 값(lib/cleanup/last-look.ts)이다. 지우기 바로 앞에서 worker 의 기록(owner-records.ts), 사라질 파일과 이 값을 다시 읽어,
//     다르거나 읽지 못하면 `남김:` 으로 끝난다. --keep-ignored 를 함께 주면 남길 무시 파일이 하나라도 있을 때도 남긴다.
// 쓰는 프로세스는 지우기 바로 앞에서도 한 번 더 본다. 기다림이 끝난 뒤 원격을 받는 동안 시작한 것이 있으면 다시 기다리지 않고 거부한다.
// 원격 확인: 지금 있는 원격 추적 ref 로 잃을 커밋이 없어 보여도, 지우기 전에 원격을 한 번 받아 받은 ref 만 근거로 다시 센다(steps/shared.ts 의 RemoteProof).
//     받는 동안 생긴 커밋과 파일을 잃지 않게, 받았으면 HEAD, 커밋, 사라질 파일을 처음부터 다시 본다(settledRefusal).
//     아직 fetch 하지 않은 저장소에는 원격에서 지워졌거나 다시 쓰인 브랜치의 옛 커밋이 남아 있다. 받지 못하면 지우지 않고 이유와 할 일을 낸다.
//     받지 않는 경우: --merged-head 로 확인했다, 이미 원격에 없는 커밋이 있어 거부한다, 정리(cleanup sweep)가 이번에 받은 ref 를 --fetched 로 넘겼다.
// 해시가 달라도 원격에 제목과 변경이 모두 같은 커밋이 있으면 rebase 된 것으로 보고 세지 않는다(onRemoteByChange). 공백만 달라도 다른 커밋이다.
// 제목만 같은 커밋은 센다. squash 머지는 제목이 달라 센다. 그때 --merged-head 를 주면 그 커밋의 조상은 원격에 있는 것으로 센다.
// 숨긴 파일: `git update-index` 의 --skip-worktree 나 --assume-unchanged 로 숨긴 파일은 고쳐도 git status 에 나오지 않는다. 내용이 색인과 다르면
//     커밋 안 된 변경으로 보고 이름을 낸다(hiddenChanges). 내용이 같거나 sparse checkout 으로 작업 폴더에 없는 파일은 막지 않는다.
// 무시된 설정 파일: git status 는 git 이 무시하는 파일을 보이지 않아 `.env` 같은 파일이 말없이 사라졌다. 이름이 설정 파일이고
//     (isLocalConfig) 주 checkout 의 같은 자리에 같은 내용이 없으면 거부하고 파일 이름을 낸다. 내용은 내지 않는다. 아래는 막지 않는다.
//       - node_modules, 빌드 결과처럼 다시 만들 수 있는 폴더 안(GENERATED). git 이 추적하는 파일이 있는 폴더는 이름이 같아도 본다
//       - 심볼릭 링크. 링크를 지워도 원본은 남는다. 아래 주 checkout 의 링크가 걸리는 경우는 뺀다
//       - orch 가 워크트리에 두는 파일(OWN_FILES). 복사한 뒤 규칙을 더해 주 checkout 의 것과 내용이 다르다
//     주 checkout 의 같은 자리가 링크를 거쳐 그 워크트리 안에서 끝나면 내용이 같아도 없는 것으로 센다. 지우면 원본이 사라진다.
//     그때는 워크트리의 원본을 지우지 말라고 덧붙인다
// 유휴 셸: 점유 프로세스가 OMC session-end hook 뿐이 아니면, 먼저 lib/cleanup/idle-shells.ts 의 idleShellVerdict 로 Orca 기본 셸만 쥐었는지 본다.
// 닫을 것이면 소유 상태를 다시 읽고 그 터미널을 `orca terminal close` 로 닫은 뒤 셸이 끝나기를 IDLE_GRACE 초까지 기다린다.
// 살아 있는 dispatch 의 워크트리와 터미널(모든 Run)은 남긴다. sweep 등이 부르는 자동 정리는 끝난 worker 의 워크트리에서만 셸을 닫는다.
// 직접 지목한 워크트리는 worker 기록이 없어도 빈 셸을 닫는다. 커밋 안 된 변경 등의 거부 조건에 걸리면 셸을 닫기 전에 멈춘다. 출력 줄은 `유휴 셸 터미널 닫음 <handle>` 이나
// `유휴 셸 터미널을 닫지 않는다: <이유>` 다. 그 경로에 Orca 터미널이 없으면 아무 줄도 내지 않는다.
// 출력 줄: 경로가 디렉터리가 아니면 `없음: <경로>`, 거부하면 `거부: <이유>`, 사용자 보유 터미널이나 소유 상태 조회 실패면
// `남김: <이유> (<경로>)` 다. 소유 판정은 lib/cleanup/ownership.ts 의 blocker 다.
// 이 세션의 기준 폴더(ORCH_SESSION_CWD)이거나 그 폴더를 품은 워크트리도 `남김:` 이다(lib/cleanup/ownership.ts 의 sessionBase).
// --delete-branch: 워크트리가 브랜치에 있으면 열린 PR 이 없음을 확인한 뒤 브랜치를 지운다.
// PR 이 열려 있거나 조회에 실패하면 브랜치를 남긴다. detached 면(리뷰 worker 가 PR head 에서 리뷰한 경우)
// 그 워크트리를 만든 브랜치(lib/review/review.ts 의 originBranch)를 아래를 모두 채울 때만 지운다. 판정은 워크트리를 지운 뒤에 한다.
//     - 리뷰 브랜치 이름(lib/review/review.ts 의 reviewPrOfBranch)이다
//     - 그 리뷰가 끝났다. PR 이 MERGED 나 CLOSED 이고 모든 Run 의 살아 있는 dispatch 가 그 PR 의 리뷰 지시서를 쓰지 않는다(lib/review/review.ts 의 reviewKeepReason)
//     - 원격에 없는 커밋(--merged-head 의 조상은 뺀다)이 없다
// 리뷰 브랜치 이름이 아니어도 띄우기 기록의 지시서가 PR 전 검증 지시서면(lib/review/review.ts 의 verifySpecAt) 아래를 모두 채울 때 지운다.
//     - 모든 Run 의 살아 있는 dispatch 가 그 지시서를 쓰지 않는다
//     - upstream 이 없고 원격에 없는 커밋이 없다(lib/review/review.ts 의 verifyOriginKept)
// 하나라도 아니면 지우지 않고 `브랜치 남김 <브랜치>: <이유>` 를 낸다. 다른 워크트리가 그 브랜치에 있으면 git 이 거절해 남는다.
// 위 조건을 확인한 뒤 브랜치에 커밋이 생겼으면 그 커밋이 사라지지 않게 같은 줄로 알리고 남긴다(lib/cleanup/delete-branch.ts).
// 워크트리를 지웠으면 브랜치를 남겨도 종료 코드는 0 이다. 환경 변수 GH 로 gh 실행 파일을 바꾼다.
// 워크트리를 지운 뒤 그 경로에 귀속된 Docker 컨테이너와 compose 네트워크를 지운다(lib/cleanup/docker.ts, 판정은 lib/cleanup/docker.ts 머리 주석).
// 같은 때 그 워크트리를 쓰던 끝난 dispatch 의 라벨 자원(컨테이너, 이미지, 볼륨)도 회수한다. 모든 Run 의 worker 목록을 읽지 못하면
// 라벨 회수만 건너뛰고 `Docker 정리 건너뜀: <이유>` 를 낸다. 회수하지 못한 자원은 다음 cleanup sweep 이 다시 회수한다.
// Docker 를 쓸 수 없으면 `Docker 정리 건너뜀: <이유>` 한 줄만 내고 종료 코드는 그대로 0 이다. 환경 변수 DOCKER 로 docker 실행 파일을 바꾼다.
// 이벤트: 워크트리를 지웠으면 Docker 정리와 출력이 끝난 뒤 after-cleanup 을 한 번 낸다. 입력은 discard.ts 와 같은 모양이고 removed 는 지운 경로 하나다.
//     거부했거나 남겼거나 없는 경로면 내지 않는다. 핸들러의 실패와 시간 초과는 `HOOK-FAIL` 줄만 내고 종료 코드를 바꾸지 않는다.
//     --skip-event 를 주면 내지 않는다. cleanup sweep 은 워크트리마다 이 명령을 부르고 저장소의 정리가 끝난 뒤 스스로 한 번 내므로 이 옵션을 넘긴다.
//     orch 루트가 같은 after-cleanup 핸들러가 이 명령을 불렀으면 다시 내지 않고 한 줄로 알린다(insideAfterCleanup). 바깥 실행이 이벤트의 잠금을 쥐고 있어,
//     또 내면 서로 기다리다 핸들러가 시간 제한에 끊긴다. 이때 지운 워크트리의 뒷정리는 그 핸들러가 맡는다.
// 환경 변수 ORCA 로 orca 실행 파일을 바꾼다. PATH 의 lsof, ps, sleep 을 부르고 git 2.31 이상이 필요하다.
//
// 옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts).
// 거부, 남김 줄 끝에는 lib/help/next.ts 로 `다음: <할 일>` 을 붙인다.

import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { orchWord } from "../lib/commands.ts"
import { fire } from "../lib/coordinator/events.ts"
import { deleteBranch } from "../lib/cleanup/delete-branch.ts"
import { keptIgnored, lookAt } from "../lib/cleanup/last-look.ts"
import { lateReason } from "../lib/cleanup/late-records.ts"
import { brokenOwnerReason } from "../lib/cleanup/owner-records.ts"
import { dockerCleanup, dockerShortLine, finishedReclaims, reclaimCandidates, sharedProjects } from "../lib/cleanup/docker.ts"
import { nestedReposCheck } from "../lib/cleanup/nested-repos.ts"
import { otherRepoProblem } from "../lib/cleanup/orphan-repos.ts"
import { innerWorktree, listedWorktrees } from "../lib/cleanup/verify-records.ts"
import { loadConfig } from "../lib/config.ts"
import type { Reclaim } from "../lib/cleanup/docker.ts"
import { realPath } from "../lib/fs.ts"
import { orchDir } from "../lib/paths.ts"
import { WORK_FOLDER_NAMES } from "../lib/work-folder.ts"
import { defaultBase, git as gitIn } from "../lib/git.ts"
import { github } from "../lib/github/port.ts"
import {
  changedShell,
  closeRechecked,
  closeTerminal,
  holderRows,
  idleShellVerdict,
  orcaPtyProcesses,
  orcaTerminals,
  protectedShellReason,
  ptyKeepReason,
  terminalExited,
} from "../lib/cleanup/idle-shells.ts"
import { LookupError, allWorkers, blocker, rowHandles, sessionBase, workerWorktree } from "../lib/cleanup/ownership.ts"
import { LIVE_DISPATCH } from "../lib/worker/workers.ts"
import { isLive } from "../lib/worker/worker-state.ts"
import { RemoteProof, isRemoteRef, keepMarkReason, lockedWorktrees, revArgs, under } from "./steps/shared.ts"
import { liveReviews, liveVerify, originBranch, reviewKeepReason, reviewPrOfBranch, reviewPrState, verifyOriginKept, verifySpecAt } from "../lib/review/review.ts"
import { allLiveSpecPaths } from "../lib/spec/spec.ts"
import { NO_LIMIT_MS, run, withRun } from "../lib/proc.ts"
import type { RunOptions, Runner } from "../lib/proc.ts"
import type { RunResult } from "../lib/proc.ts"
import { cwdHolders } from "../lib/process.ts"
import { emit, short } from "../lib/output.ts"
import { CLEANUP_NEXT, WORKTREE } from "../lib/help/cleanup.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import { nextAction, splitNext, withNext } from "../lib/help/next.ts"
import type { Rule } from "../lib/output.ts"
import { folderDoubt } from "../lib/folder-place.ts"

// 할 일을 붙일 줄. 지운 줄과 진행 줄에는 붙이지 않는다
const NEEDS_NEXT = /^(?:거부:|남김:|브랜치 남김|없음:|git worktree 가 아니다|유휴 셸 터미널 닫기 실패)/
const HOOK = /--omc-session-end-worker|hooks\/session-end\/worker\.js/
// 조상을 따라 올라가는 최대 단계. ps 출력의 부모 고리가 꼬여도 끝나게 한다
const MAX_DEPTH = 50
// 살펴볼 같은 제목의 원격 커밋 수. 바뀐 파일이 같은 것만 비교하므로 넉넉히 둔다. 그 안에 없으면 원격에 없는 커밋으로 센다
const MAX_CANDIDATES = 100
// 다시 만들 수 있는 폴더의 이름. 무시된 설정 파일을 찾을 때 들어가지 않는다
const GENERATED = new Set(
  "node_modules build dist out target coverage vendor venv .venv .gradle .next .nuxt .output .svelte-kit .turbo .cache .parcel-cache .tox .terraform .dart_tool Pods DerivedData __pycache__".split(
    " ",
  ),
)
// orch 가 워크트리에 두는 것. 설정은 worker/make-worktree.ts 가 복사하고 deny 규칙을 더한다. 지시서 사본은 lib/launch/worker-spec-copy.ts 가 둔다
const OWN_FILES = new Set([".claude/settings.local.json", ...WORK_FOLDER_NAMES.map((name) => `${name}/worker-specs`)])
// 거부 줄에 이름을 낼 설정 파일과 숨긴 파일 수
const CONFIGS_SHOWN = 10
// 유휴 셸 터미널을 닫은 뒤 그 셸이 끝나기를 기다리는 시간(초)
const IDLE_GRACE = 10

function given(value: unknown): boolean {
  return value !== undefined && value !== null && value !== ""
}

// worker 행의 resource.worktreeId(`<저장소 id>::<경로>`)에 적힌 경로의 실경로. 없으면 null 이다.
// 절대 경로가 아니면 지금 작업 폴더를 기준으로 풀려 다른 워크트리와 같아질 수 있어 없는 것으로 본다.
// lib/cleanup/ownership.ts 의 workerWorktree 는 workspace 도 본다. 여기서 쓰면 셸을 닫는 경우가 늘어, 사람이 연 셸을 지키려고 따로 둔다
function worktreeOf(row: Record<string, unknown>): string | null {
  const resource = row.resource
  const id = typeof resource === "object" && resource !== null ? String((resource as Record<string, unknown>).worktreeId ?? "") : ""
  const at = id.indexOf("::")
  const path = at < 0 ? "" : id.slice(at + 2)
  return isAbsolute(path) ? realPath(path) : null
}

// 짧은 출력(진입점의 orch cleanup worktree)의 줄 규칙. cleanup-sweep 은 이 스크립트를 경로로 불러 지금 줄을 읽는다
const SHORT_RULES: Rule[] = [
  [/^removed (\/.+|\S+)$/, (m) => `REMOVED ${m[1]}`],
  [/^deleted branch (\S+)/, (m) => `REMOVED branch:${m[1]}`],
  [/^브랜치 남김 (\S+): (.*)/, (m) => `KEPT branch:${m[1]} ${m[2]}`],
  [/^남김: (남김 표시 \(.*\)|.*?) \((\/.+?|\S+)\)(?:\. 근거: (.*))?$/, (m) => `KEPT ${m[2]} ${m[1]}${m[3] ? ` 근거: ${m[3]}` : ""}`],
  [/^없음: (\/.+|\S+)/, (m) => `ABSENT ${m[1]}`],
  [/^git worktree 가 아니다: (\/.+|\S+)/, (m) => `NOT-WORKTREE ${m[1]}`],
  [/^거부: ([^\n]*)/, (m) => `REFUSED ${m[1]}`],
  [/^유휴 셸 터미널 닫음 (\S+)/, (m) => `CLOSED ${m[1]}`],
  [/^유휴 셸 터미널 닫기 실패 (\S+)/, (m) => `FAILED terminal:${m[1]}`],
  [/^(?:Docker |라벨 없어 남김 )/, (m) => dockerShortLine(m.input) ?? null],
]

function out(line: string): void {
  // 여러 줄 거부는 첫 줄만 규칙을 탄다
  const { head, action } = splitNext(short() ? line.split("\n")[0] : line)
  const next = action ?? (NEEDS_NEXT.test(head) ? nextAction(head, CLEANUP_NEXT) || null : null)
  emit(head, SHORT_RULES, { write: (text) => void process.stdout.write(`${withNext(text.replace(/\n$/, ""), next)}\n`) })
}

function err(line: string): void {
  process.stderr.write(`${line}\n`)
}

// 옛 명령은 git 호출에 시간 제한을 두지 않았다. 큰 워크트리의 remove 가 기본 60초에 끊기지 않게 한다.
// blob 을 나중에 받는 partial clone 에서는 비교만 해도 git 이 안에서 fetch 하고 자동 gc 를 백그라운드로 남긴다. 그 gc 의 작업 폴더가
// 워크트리라, 지우기 바로 앞의 조회가 폴더를 쓰는 다른 프로세스로 본다. 그래서 이 호출에서만 끈다. -c 는 git 이 안에서 띄우는 fetch 에도 넘어간다.
// gc.auto=0 은 maintenance 를 여전히 띄워 쓰지 않는다
function git(repo: string, args: string[], opts: Pick<RunOptions, "env" | "input"> = {}): RunResult {
  return gitIn(repo, ["-c", "maintenance.auto=false", ...args], { ...opts, timeoutMs: NO_LIMIT_MS })
}

function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

// 그 경로를 쓰는 pid. 조회하지 못하면 거부 줄을 내고 null 이다
function usingPids(target: string): string[] | null {
  const listing = cwdHolders(target)
  if (listing.ok) return [...new Set(listing.holders.map((h) => String(h.pid)))].sort()
  out("거부: cwd 프로세스 조회 실패")
  return null
}

// 1초 쉰다. setTimeout 이 아니라 sleep 명령을 부른다. 테스트가 PATH 앞의 가짜 sleep 으로 시계를 넘기기 때문이다.
function pause(): void {
  const done = run(["sleep", "1"])
  if (done.code !== 0) throw new Error(`sleep 1 이 종료 코드 ${done.code} 로 끝났다: ${done.stderr.trim()}`)
}

// 그 경로를 쓰는 pid 마다 OMC session-end hook 이거나 그 자손인지. ps 를 읽지 못하면 null 이다.
function hookHolders(holders: string[]): string[] | null {
  const processes = run(["ps", "-axo", "pid=,ppid=,command="])
  if (processes.code !== 0) return null
  const parents = new Map<string, string>()
  const hooks = new Set<string>()
  for (const line of processes.stdout.split("\n")) {
    const row = /^\s*(\S+)\s+(\S+)\s+(\S.*)$/.exec(line)
    if (!row) continue
    parents.set(row[1], row[2])
    if (HOOK.test(row[3])) hooks.add(row[1])
  }
  return holders.filter((holder) => {
    let ancestor: string | undefined = holder
    for (let i = 0; i < MAX_DEPTH; i++) {
      if (hooks.has(ancestor)) return true
      ancestor = parents.get(ancestor)
      if (ancestor === undefined || ancestor === "0") return false
    }
    return false
  })
}

// 사람이 만든 설정으로 보이는 파일 이름. `.env`, `.env.<이름>`, `.envrc`, `<이름>.env`, `*.local.*` 다.
// `.env.example` 같은 견본은 값이 없어 뺀다. worker 가 무시된 폴더에 받은 다른 저장소에도 흔히 들어 있다
function isLocalConfig(name: string): boolean {
  if (/^\.env\.(?:example|sample|template)$/.test(name)) return false
  return name === ".envrc" || name.startsWith(".env.") || name.endsWith(".env") || name.includes(".local.")
}

// 주 checkout 의 그 자리가 링크를 거쳐 지울 워크트리 안에서 끝나는지. 없거나 실경로를 확인하지 못하면 던진다. native 는 OS 의 realpath 다
function endsInTarget(target: string, main: string, path: string): boolean {
  return under(realpathSync.native(join(main, path)), realpathSync.native(target))
}

// 워크트리를 지워도 주 checkout 의 같은 자리에 같은 내용이 남는지. 확인하지 못하면 남지 않는 것으로 본다
function keptInMain(target: string, main: string, path: string): boolean {
  try {
    return !endsInTarget(target, main, path) && readFileSync(join(main, path)).equals(readFileSync(join(target, path)))
  } catch {
    return false
  }
}

// 머리 주석의 「무시된 설정 파일」 가운데 지우면 사라지는 것의 경로. 찾지 못하면 던진다.
// git status 가 깨끗한 워크트리에서만 맞다. 그때 추적하지 않는 파일은 모두 git 이 무시하는 파일이다.
// 추적 여부는 걸린 것이 있을 때 한 번에 묻는다. 보통 워크트리에서 git 을 한 번만 더 부르게 하려는 것이다
function lostConfigs(target: string, main: string): string[] {
  const lost: string[] = []
  let dirs = [""]
  while (dirs.length) {
    const files: string[] = []
    const generated: string[] = []
    while (dirs.length) {
      const dir = dirs.pop() as string
      for (const entry of readdirSync(join(target, dir), { withFileTypes: true })) {
        const path = dir ? `${dir}/${entry.name}` : entry.name
        if (entry.name === ".git" || OWN_FILES.has(path)) continue
        if (entry.isDirectory()) (GENERATED.has(entry.name) ? generated : dirs).push(path)
        else if (!isLocalConfig(entry.name)) continue
        else if (entry.isFile() && !keptInMain(target, main, path)) files.push(path)
        // 링크는 지워도 가리키는 파일이 남지만, 그 파일도 워크트리 안이면 주 checkout 의 링크가 끊어진다
        else if (entry.isSymbolicLink() && existsSync(join(main, path)) && endsInTarget(target, main, path)) files.push(path)
      }
    }
    if (!files.length && !generated.length) break
    const listed = git(target, ["--literal-pathspecs", "ls-files", "-z", "--", ...files, ...generated])
    if (listed.code !== 0) throw new Error(listed.stderr.trim())
    const tracked = listed.stdout.split("\0").filter(Boolean)
    const names = new Set(tracked)
    lost.push(...files.filter((file) => !names.has(file)))
    // 추적하는 파일이 있는 폴더는 소스 폴더다. 그 안도 본다
    dirs = generated.filter((dir) => tracked.some((file) => file.startsWith(`${dir}/`)))
  }
  return lost.sort()
}

function shownNames(names: string[]): string {
  return names.slice(0, CONFIGS_SHOWN).join(", ") + (names.length > CONFIGS_SHOWN ? ` 외 ${names.length - CONFIGS_SHOWN}개` : "")
}

// git 이 core.quotePath=true 로 낸 이름을 바이트로 되돌린다. ASCII 가 아닌 바이트와 제어 문자가 든 이름은 따옴표 안에 `\355` 처럼 적힌다.
// 문자열로 바로 읽으면 UTF-8 이 아닌 이름의 바이트가 바뀌어 그 파일을 찾지 못한다
function pathBytes(shown: string): Buffer {
  if (!shown.startsWith('"')) return Buffer.from(shown)
  const escapes: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" }
  const text = shown.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, code: string) => (code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : (escapes[code] ?? code)))
  return Buffer.from(text, "latin1")
}

// 머리 주석의 「숨긴 파일」 가운데 내용이 색인과 다른 것의 경로. 확인하지 못하면 던진다. git status 가 깨끗한 워크트리에서만 맞다.
// 색인의 사본에서 숨김 표시를 지우고 git 에게 비교를 맡긴다. 줄바꿈 변환, 실행 권한, 링크를 git status 와 같게 보려는 것이다.
// 사용자의 색인은 바꾸지 않는다. 색인 파일이 없으면 추적하는 파일이 없어 숨긴 파일도 없다
function hiddenChanges(target: string): string[] {
  const read = (args: string[], opts: { index?: string; input?: string } = {}, codes = [0]): RunResult => {
    const done = git(target, args, { input: opts.input, env: opts.index ? { GIT_INDEX_FILE: opts.index } : undefined })
    if (!codes.includes(done.code)) throw new Error(done.stderr.trim())
    return done
  }
  const index = read(["rev-parse", "--path-format=absolute", "--git-path", "index"]).stdout.replace(/\n$/, "")
  if (!existsSync(index)) return []
  // `<표시> <모드> <해시> <단계>\t<경로>`. 표시가 소문자면 assume-unchanged, S 나 s 면 skip-worktree 다
  const hidden = read(["-c", "core.quotePath=true", "ls-files", "-v", "--stage"])
    .stdout.split("\n")
    .filter((row) => /^[a-zS] /.test(row))
    // sparse checkout 은 작업 폴더에 두지 않은 파일을 skip-worktree 로 표시한다
    .filter((row) => !/^s /i.test(row) || lstatSync(Buffer.concat([Buffer.from(`${target}/`), pathBytes(row.slice(row.indexOf("\t") + 1))]), { throwIfNoEntry: false }))
  if (!hidden.length) return []
  const dir = mkdtempSync(join(tmpdir(), "orch-hidden-"))
  try {
    const copy = join(dir, "index")
    copyFileSync(index, copy)
    // 같은 내용으로 다시 넣으면 표시가 지워진다
    read(["update-index", "--index-info"], { index: copy, input: hidden.map((row) => `${row.slice(2)}\n`).join("") })
    // 다른 파일이 있으면 1 로 끝나고 `<경로>: needs update` 를 낸다
    const done = read(["update-index", "--really-refresh"], { index: copy }, [0, 1])
    const changed = [...done.stdout.matchAll(/^(.*): needs update$/gm)].map((m) => m[1])
    if (done.code !== 0 && !changed.length) throw new Error(done.stderr.trim())
    return changed
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 워크트리를 지우면 사라지는 파일이 있는 이유. 없으면 null 이다. main 은 주 checkout 이다. cleanup/steps/worktrees.ts 도 부른다.
// 새 파일은 사용자의 status.showUntrackedFiles 설정과 관계없이 센다
export function unsaved(target: string, main: string): string | null {
  const status = git(target, ["-c", "status.showUntrackedFiles=normal", "status", "--porcelain"])
  if (status.code !== 0) return "커밋 안 된 변경이 있는지 확인하지 못했다"
  if (status.stdout.trim()) return "커밋 안 된 변경"
  try {
    const stopped = stoppedWork(target)
    if (stopped) return stopped
    const hidden = hiddenChanges(target)
    if (hidden.length)
      return `커밋 안 된 변경(git status 에 안 보이게 숨긴 파일): ${shownNames(hidden)}. 다음: \`git update-index --no-skip-worktree <파일>\` 과 \`git update-index --no-assume-unchanged <파일>\` 로 다시 보이게 한 뒤 커밋해 push 하거나 버리고 다시 실행한다`
  } catch (e) {
    return `커밋 안 된 변경이 있는지 확인하지 못했다(${(e as Error).message.replace(/\s+/g, " ")})`
  }
  const repos = nestedReposCheck(target)
  if (repos.state !== "pass") return withNext(repos.reason, "그 저장소의 커밋과 파일을 옮기거나 필요 없으면 지운 뒤 다시 정리한다")
  try {
    const lost = lostConfigs(target, main)
    if (!lost.length) return null
    const linked = lost.some((path) => existsSync(join(main, path)) && endsInTarget(target, main, path))
    const warning = linked ? ". 주 checkout 의 링크가 이 워크트리를 가리키는 파일이 있다. 워크트리 안의 원본은 지우지 말고 주 checkout 에 실제 파일로 옮긴다" : ""
    return `주 checkout 에 같은 내용이 없는 설정 파일(git 이 무시한다): ${shownNames(lost)}. 남길 것은 옮기고 필요 없으면 지운 뒤 다시 정리한다${warning}`
  } catch (e) {
    return `git 이 무시하는 설정 파일을 확인하지 못했다(${(e as Error).message.replace(/\s+/g, " ")})`
  }
}

type StoppedName = "am" | "rebase" | "merge" | "cherry-pick" | "revert" | "bisect" | "notes"

export type StoppedGit = {
  name: StoppedName | null
  // 멈춘 rebase 나 merge 가 치워 둔 변경의 커밋. rebase 를 멈춘 사이에 merge 도 멈추면 둘이다
  autostash: string[]
  // 멈춘 cherry-pick 이나 revert 와 그 차례. 처음부터 끝까지가 아니라 지금 멈춘 것부터다. 커밋 하나면 한 줄이다
  sequence: { name: "cherry-pick" | "revert"; steps: string[] } | null
  // merge 가 멈췄는데 MERGE_HEAD 가 없는지. `git merge --squash --autostash` 가 그렇고, --continue 와 --abort 가 실패한다
  headless: boolean
  // 충돌로 멈춘 `git notes merge` 가 있는지. 다른 작업과 함께 멈출 수 있고, 그때 name 은 다른 작업이다
  notes: boolean
  // 멈춘 작업의 파일 가운데 읽지 못한 것
  unread: string | null
  // 노트 merge 가 멈췄는지 확인하지 못한 이유. 커밋 안 된 변경이 있다는 판정을 이것으로 덮지 않게 따로 둔다
  notesUnread: string | null
}

const gitDir = (target: string) => git(target, ["rev-parse", "--absolute-git-dir"])

// 충돌로 멈춘 `git notes merge`. 푼 노트는 이 워크트리의 git 폴더에만 있다. 읽지 못하면 던진다.
// 끝내거나 abort 해도 빈 NOTES_MERGE_WORKTREE 는 남는다. 그래서 안의 파일과, 끝나면 없어지는 NOTES_MERGE_REF 로 본다.
// 이 참조는 symbolic ref 라 reftable 저장소에서도 읽히고, 이름이 같은 태그나 브랜치는 읽지 않는다
function notesMerge(target: string, dir: string): { ref: string; files: string[] } | null {
  const tree = join(dir, "NOTES_MERGE_WORKTREE")
  if (!existsSync(tree)) return null
  const files = readdirSync(tree).sort()
  const ref = git(target, ["symbolic-ref", "-q", "NOTES_MERGE_REF"])
  // 없는 것과 파일이 깨진 것은 종료 코드가 같다
  if (ref.code !== 0 && (ref.code !== 1 || existsSync(join(dir, "NOTES_MERGE_REF")))) throw new Error(`NOTES_MERGE_REF 를 읽지 못했다${ref.stderr.trim() ? `: ${ref.stderr.trim()}` : ""}`)
  return files.length || ref.code === 0 ? { ref: ref.stdout.trim(), files } : null
}

// 멈춘 작업의 내용을 줄인 값. 멈춘 것이 없으면 null 이다. discard 가 미리 본 뒤 같은 이름의 다른 작업으로 바뀌었는지 볼 때 쓴다.
// 치워 둔 변경과 cherry-pick, revert 의 차례는 stoppedGit 이 값으로 내므로 넣지 않는다. 다만 차례 파일이 있거나 둘이 함께 멈췄으면 그 값에 빠지는 커밋이 있어 두 _HEAD 는 여기서도 읽는다
export function stoppedContent(target: string): { value: string | null } | { failed: string } {
  const dir = gitDir(target)
  if (dir.code !== 0) return { failed: dir.stderr.trim() }
  const root = dir.stdout.replace(/\n$/, "")
  const seen: string[][] = []
  const read = (name: string) =>
    void seen.push([
      name,
      createHash("sha256")
        .update(readFileSync(join(root, name)))
        .digest("hex"),
    ])
  try {
    for (const file of ["MERGE_HEAD", "BISECT_LOG"]) if (existsSync(join(root, file))) read(file)
    for (const name of ["CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
      const head = git(target, ["rev-parse", "-q", "--verify", name])
      if (head.code === 0) seen.push([name, head.stdout.trim()])
      else if (head.code !== 1 || existsSync(join(root, name))) throw new Error(`${name} 를 읽지 못했다`)
    }
    for (const folder of ["rebase-apply", "rebase-merge"]) {
      if (!existsSync(join(root, folder))) continue
      seen.push([folder])
      for (const rel of (readdirSync(join(root, folder), { recursive: true }) as string[]).sort()) if (!statSync(join(root, folder, rel)).isDirectory()) read(join(folder, rel))
    }
    const notes = notesMerge(target, root)
    if (notes) {
      // 충돌 없이 합친 노트는 이 커밋에 있다
      const partial = git(target, ["rev-parse", "-q", "--verify", "NOTES_MERGE_PARTIAL"])
      if (notes.ref && partial.code !== 0) throw new Error("NOTES_MERGE_PARTIAL 을 읽지 못했다")
      seen.push([notes.ref, partial.stdout.trim()])
      for (const file of notes.files) read(join("NOTES_MERGE_WORKTREE", file))
    }
  } catch (error) {
    return { failed: (error as Error).message.split("\n")[0] }
  }
  return { value: seen.length ? createHash("sha256").update(JSON.stringify(seen)).digest("hex") : null }
}

// 그 워크트리에서 멈춰 있는 git 작업. 상태는 워크트리마다 있는 git 폴더에 있다. 그 폴더를 읽지 못하면 failed 가 이유다
export function stoppedGit(target: string): StoppedGit | { failed: string } {
  const dir = gitDir(target)
  if (dir.code !== 0) return { failed: dir.stderr.trim() }
  const root = dir.stdout.replace(/\n$/, "")
  const at = (name: string) => join(root, name)
  const has = (name: string) => existsSync(at(name))
  let unread: string | null = null
  const text = (name: string, what: string): string | null => {
    if (!has(name)) return null
    try {
      return readFileSync(at(name), "utf8").trim()
    } catch (error) {
      unread = `${what}(${name})을 읽지 못했다 (${(error as Error).message.split("\n")[0]})`
      return null
    }
  }
  // 이 값들은 참조라서 reftable 저장소에는 파일이 없다. 값이 없으면 종료 코드 1 이고 출력이 없다.
  // 파일이 있는데 값을 읽지 못한 것도 -q 로는 똑같이 끝나므로 없는 것으로 보지 않는다
  const ref = (name: "CHERRY_PICK_HEAD" | "REVERT_HEAD" | "REBASE_HEAD" | "MERGE_AUTOSTASH"): string | null => {
    const done = git(target, ["rev-parse", "-q", "--verify", name])
    const sha = done.stdout.trim()
    if (done.code === 0 && sha) return sha
    if (done.code !== 1 || sha || has(name)) unread = `멈춘 작업의 커밋(${name})을 읽지 못했다${done.stderr.trim() ? ` (${done.stderr.trim().split("\n")[0]})` : ""}`
    return null
  }
  // MERGE_AUTOSTASH 도 참조다. 같은 이름의 태그나 브랜치만 있으면 git 이 그 커밋을 내므로 이름으로 가려낸다.
  // 여러 참조가 이 이름에 맞으면 git 은 이름을 내지 않는다. core.warnAmbiguousRefs 를 끄면 값을 고른 참조의 이름을 낸다
  const mergeStash = (): string | null => {
    const sha = ref("MERGE_AUTOSTASH")
    if (!sha) return null
    const name = git(target, ["-c", "core.warnAmbiguousRefs=false", "rev-parse", "--symbolic-full-name", "MERGE_AUTOSTASH"]).stdout.trim()
    if (name === "MERGE_AUTOSTASH") return sha
    if (!name.startsWith("refs/")) unread = "멈춘 작업이 치워 둔 변경(MERGE_AUTOSTASH)인지 확인하지 못했다"
    return null
  }
  const stashed = "멈춘 작업이 치워 둔 변경"
  const rebaseStash = ["rebase-merge/autostash", "rebase-apply/autostash"].find(has)
  const merged = has("MERGE_AUTOSTASH") ? text("MERGE_AUTOSTASH", stashed) : mergeStash()
  const autostash = [rebaseStash ? text(rebaseStash, stashed) : null, merged].filter((sha) => sha !== null)
  const rebase = has("rebase-merge") || has("rebase-apply")
  // rebase 가 스스로 둔 CHERRY_PICK_HEAD 는 REBASE_HEAD 와 같다. 다르면 rebase 를 멈춘 사이에 사람이 한 cherry-pick 이다
  const picked = ref("CHERRY_PICK_HEAD")
  const pick = picked && rebase && picked === ref("REBASE_HEAD") ? null : picked
  const revert = pick ? null : ref("REVERT_HEAD")
  // 여러 커밋의 차례에서 하나를 커밋한 뒤에는 sequencer 만 남는다
  const head = pick ?? revert
  let sequence: StoppedGit["sequence"] = null
  if (head || has("sequencer")) {
    const todo = (text("sequencer/todo", "멈춘 작업의 차례") ?? "").split("\n").filter((line) => line && !line.startsWith("#"))
    const name = revert || (!head && todo[0]?.startsWith("revert")) ? "revert" : "cherry-pick"
    sequence = { name, steps: todo.length || !head ? todo : [`${name === "revert" ? "revert" : "pick"} ${head}`] }
  }
  let notes = false
  let notesUnread: string | null = null
  try {
    notes = notesMerge(target, root) !== null
  } catch (error) {
    notesUnread = `멈춘 git notes merge 가 있는지 확인하지 못했다 (${(error as Error).message.split("\n")[0]})`
  }
  const name = has("rebase-apply/applying")
    ? "am"
    : rebase
      ? "rebase"
      : merged !== null || has("MERGE_AUTOSTASH") || has("MERGE_HEAD")
        ? "merge"
        : (sequence?.name ?? (has("BISECT_LOG") ? "bisect" : notes ? "notes" : null))
  return { name, autostash, sequence, headless: name === "merge" && !has("MERGE_HEAD"), notes, unread, notesUnread }
}

// 멈춘 git 작업 때문에 지울 수 없는 이유. 없으면 null 이다. cleanup/steps/worktrees.ts 도 부른다
export function stoppedWork(target: string): string | null {
  const found = stoppedGit(target)
  if ("failed" in found) return `커밋 안 된 변경이 있는지 확인하지 못했다(${found.failed})`
  const { name, headless } = found
  const unread = found.unread ?? found.notesUnread
  if (name === null) return unread && `커밋 안 된 변경이 있는지 확인하지 못했다(${unread})`
  // 바뀐 내용이 없는 차례에서 --continue 는 실패하고 --skip 을 쓰라고 한다
  const skip = name === "cherry-pick" || name === "revert" ? `(바뀐 내용이 없는 차례는 \`git ${name} --skip\` 으로)` : ""
  if (name === "notes") return "진행 중인 git notes merge 가 있다. 다음: `git notes merge --commit` 이나 `git notes merge --abort` 로 끝낸 뒤 다시 실행한다"
  // --quit 은 치워 둔 변경을 stash 목록으로 옮긴다
  const finish =
    name === "bisect" ? "`git bisect reset` 으로" : headless ? "`git merge --quit` 으로(치워 둔 변경은 stash 목록에 남는다)" : `\`git ${name} --continue\` 나 \`git ${name} --abort\` 로${skip}`
  return `진행 중인 ${name === "am" ? "git am 이" : name === "cherry-pick" ? "cherry-pick 이" : `${name} 가`} 있다. 다음: ${finish} 끝낸 뒤 다시 실행한다`
}

type Listed = { sha: string; parents: string[]; subject: string; files: string }

// log 가 고른 커밋들의 부모, 제목, 바뀐 파일 이름. 읽지 못하면 null 이다
function listCommits(target: string, args: string[]): Listed[] | null {
  const listed = git(target, ["log", "--format=%x00%H%x00%P%x00%s%x00", "--name-only", "--no-renames", ...args])
  if (listed.code !== 0) return null
  const cells = listed.stdout.split("\0").slice(1)
  const rows: Listed[] = []
  for (let i = 0; i + 3 < cells.length; i += 4) rows.push({ sha: cells[i], parents: cells[i + 1].split(" ").filter(Boolean), subject: cells[i + 2], files: cells[i + 3].trim() })
  return rows
}

// rebase 로 해시만 바뀐 커밋인지. 원격에 제목이 들고 변경이 같은 커밋이 있으면 true 다. 확인하지 못하면 false 다.
// 변경이 같은지는 commit 을 원격 커밋의 부모 위에 다시 얹은 트리가 그 원격 커밋의 트리와 같은지로 본다(git merge-tree --merge-base, git 2.40 이상).
// diff 를 비교하면 공백(git cherry, git patch-id), 되풀이되는 블록에서 고친 자리, 바이너리와 서브모듈의 차이를 놓친다. 트리는 이것을 모두 담는다.
// 바뀐 파일 이름도 같아야 한다. 합치기 드라이버(.gitattributes 의 merge)가 한쪽 변경을 버린 트리를 같은 것으로 보지 않게 한다.
// 후보는 commit 의 조상이 아닌 원격 커밋 가운데 메시지에 그 제목이 든 최근 MAX_CANDIDATES 개다. 병합 커밋은 비교하지 않는다.
// -F 는 제목을 정규식이 아니라 글자 그대로 찾게 해 괄호나 점이 든 제목도 맞게 한다
function onRemoteByChange(target: string, commit: string, refs: string[]): boolean {
  const own = listCommits(target, ["-1", commit])?.[0]
  if (!own?.subject || own.parents.length !== 1) return false
  const found = listCommits(target, [...revArgs(refs), "-F", `--grep=${own.subject}`, "-n", String(MAX_CANDIDATES), "--not", commit]) ?? []
  return found.some((other) => {
    if (other.parents.length !== 1 || other.files !== own.files) return false
    const tree = git(target, ["rev-parse", `${other.sha}^{tree}`])
    const replayed = git(target, ["merge-tree", "--write-tree", "--name-only", "--no-messages", `--merge-base=${own.parents[0]}`, other.parents[0], commit])
    return tree.code === 0 && replayed.code === 0 && replayed.stdout.trim() === tree.stdout.trim()
  })
}

// commit 의 이력 가운데 tips 에 없는 것이 모두 rebase 로 해시만 바뀌어 tips 에 있는지. 확인하지 못하면 false 다
export function rewrittenInto(target: string, commit: string, tips: string[]): boolean {
  const commits = git(target, ["rev-list", commit, "--not", ...tips])
  return commits.code === 0 && commits.stdout.split("\n").every((sha) => !sha || onRemoteByChange(target, sha, tips))
}

function treeEntries(repo: string, commit: string): Map<string, string> | null {
  const tree = git(repo, ["ls-tree", "-r", "-z", commit])
  if (tree.code !== 0 || tree.stdout.includes("\uFFFD")) return null
  const entries = new Map<string, string>()
  for (const row of tree.stdout.split("\0").filter(Boolean)) {
    const tab = row.indexOf("\t")
    if (tab < 0 || entries.has(row.slice(tab + 1))) return null
    entries.set(row.slice(tab + 1), row.slice(0, tab))
  }
  return entries
}

// 제목이 달라지는 squash 는 갈라진 뒤의 전체 변경을 기준의 한 커밋과 비교한다.
// 바뀐 경로에서 앞뒤 모드와 객체 ID 가 모두 같아야 한다. 공백·바이너리 변경이나 한쪽을 버리는 merge driver 에 기대지 않는다.
export function branchChangesRemain(repo: string, tip: string, base: string): boolean {
  const split = git(repo, ["merge-base", "--all", tip, base])
  const parent = split.stdout.trim()
  if (split.code !== 0 || !parent || /\s/.test(parent)) return false
  const before = treeEntries(repo, parent)
  const after = treeEntries(repo, tip)
  const current = treeEntries(repo, base)
  if (!before || !after || !current) return false
  const paths = changedPaths(before, after)
  // 기준에 한 번 들어간 뒤 되돌린 변경은 남긴다. 다른 변경이 섞인 파일은 내용 전체가 있는지 증명하지 못하므로 보수적으로 남긴다.
  if (!paths.length || !paths.every((path) => current.get(path) === after.get(path))) return false
  if (rewrittenInto(repo, tip, [base])) return true
  const candidates = listCommits(repo, ["--first-parent", "-n", String(MAX_CANDIDATES), base, "--not", parent]) ?? []
  return candidates.some((candidate) => {
    if (candidate.parents.length !== 1) return false
    const oldTree = treeEntries(repo, candidate.parents[0])
    const newTree = treeEntries(repo, candidate.sha)
    if (!oldTree || !newTree) return false
    return changedPaths(oldTree, newTree).length === paths.length && paths.every((path) => oldTree.get(path) === before.get(path) && newTree.get(path) === after.get(path))
  })
}

function changedPaths(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path))
}

// 원격에 없는 커밋이 있거나 있는지 모르는 이유. 없으면 null 이다. count 는 그 ref 들에 없는 커밋 수이고, 세지 못하면 -1 이다
function unpushedReason(proof: RemoteProof, count: (refs: string[]) => number): string | null {
  const lost = proof.lost((refs) => count(refs) || null)
  if (!lost) return null
  if (lost.why !== null) return `원격에 없는 커밋이 있는지 확인하지 못했다(${lost.why})`
  return lost.left === -1 ? "원격에 없는 커밋 조회 실패" : `원격에 없는 커밋 ${lost.left} 개`
}

// 워크트리의 HEAD 에 원격에 없는 커밋이 있거나 있는지 모르는 이유. 없으면 null 이다. cleanup/steps/worktrees.ts 도 부른다
export function remoteLoss(target: string, proof: RemoteProof): string | null {
  return unpushedReason(proof, (refs) => {
    const commits = git(target, ["rev-list", "HEAD", "--not", ...revArgs(refs)])
    return commits.code === 0 ? commits.stdout.split("\n").filter((commit) => commit && !onRemoteByChange(target, commit, refs)).length : -1
  })
}

// 사라질 파일, --merged-head 와 맞지 않는 HEAD, 원격에 없는 커밋 가운데 걸린 것의 거부 줄. 지워도 되면 null 이다.
// 유휴 셸을 닫기 전에도 부른다. 어차피 거부할 워크트리의 터미널을 먼저 닫지 않으려는 것이다
function refusal(target: string, main: string, mergedHead: string, proof: RemoteProof): string | null {
  const loss = unsaved(target, main)
  if (loss) return `거부: ${target} 에 ${loss}`
  const listed = listedWorktrees(main)
  if (!listed) return "거부: 워크트리 목록 조회 실패"
  const inner = innerWorktree(
    listed.filter(({ path }) => existsSync(path)),
    target,
  )
  if (inner) return `거부: ${target} 안에 다른 워크트리가 있다(${inner}). 다음: 그 워크트리를 먼저 정리하고 다시 실행한다`
  if (mergedHead) {
    // HEAD 가 머지된 커밋의 조상이면 HEAD 의 모든 커밋이 그 조상이라 더 볼 것이 없다
    if (git(target, ["merge-base", "--is-ancestor", "HEAD", mergedHead]).code === 0) return null
    return `거부: ${target} 의 HEAD 가 머지된 커밋 ${mergedHead} 와 같지도 그 조상도 아니다`
  }
  const lost = remoteLoss(target, proof)
  return lost && `거부: ${target} 에 ${lost}`
}

// refusal 과 그것이 확인한 HEAD. 확인하다 원격을 받았으면 그동안(원격마다 최대 2분) 커밋이나 파일이 생겼을 수 있어 처음부터 다시 본다.
// 원격마다 한 번만 받으므로 되풀이는 곧 끝난다. HEAD 는 먼저 읽어야 확인하는 사이에 생긴 커밋도 달라진 것으로 보인다
function settledRefusal(target: string, main: string, mergedHead: string, proof: RemoteProof): { refused: string | null; checked: string } {
  const headNow = (): string => git(target, ["rev-parse", "--verify", "-q", "HEAD"]).stdout.trim()
  const checked = headNow()
  for (;;) {
    const before = proof.fetches
    const refused = refusal(target, main, mergedHead, proof)
    if (refused || proof.fetches === before) return { refused, checked }
    if (headNow() !== checked) return { refused: `거부: ${target} 의 HEAD 가 원격을 받는 동안 바뀌었다. 다음: 다시 실행한다`, checked }
  }
}

function idleTerminals(target: string, listed = orcaTerminals()): ReturnType<typeof orcaTerminals> {
  // Orca 가 준 경로와 target(실경로)을 같은 꼴로 맞춘다. macOS 임시 폴더는 /var 와 /private/var 로 갈린다
  return listed?.map((t) => (typeof t.worktreePath === "string" ? { ...t, worktreePath: realPath(t.worktreePath) } : t)).filter((t) => t.worktreePath === target) ?? null
}

async function directOwnerReason(target: string): Promise<string | null> {
  try {
    const live = (await allWorkers()).filter(isLive)
    if (live.some((row) => workerWorktree(row) === target)) return "살아 있는 worker 가 이 워크트리를 쓴다"
    const terminals = idleTerminals(target)
    if (!terminals) return "터미널 목록 조회 실패"
    const claimed = new Set(live.flatMap((row) => [...rowHandles(row)]))
    return protectedShellReason(terminals, claimed)
  } catch (e) {
    if (!(e instanceof LookupError)) throw e
    return "worker 목록 조회 실패"
  }
}

// 머리 주석의 「유휴 셸」. 닫았으면 true 다. 소유 상태나 끝난 탭을 다시 확인하다 남길 이유가 생기면 그 이유를 내고, 부르는 쪽은 지우지 않고 끝낸다
async function closeIdleShells(target: string, main: string, pids: string[], mergedHead: string, proof: RemoteProof, automatic: boolean): Promise<boolean | { kept: string } | { refused: string }> {
  const terminals = idleTerminals(target)
  if (terminals === null) {
    out("유휴 셸 터미널을 닫지 않는다: 터미널 목록 조회 실패")
    return false
  }
  if (!terminals.length) return false
  const holders = holderRows(pids)
  if (holders === null) {
    out("유휴 셸 터미널을 닫지 않는다: 프로세스 조회 실패")
    return false
  }
  let claimed: Set<unknown>
  let finished: boolean
  try {
    const rows = await allWorkers()
    const live = rows.filter(isLive)
    if (live.some((row) => workerWorktree(row) === target)) return { kept: "살아 있는 worker 가 이 워크트리를 쓴다" }
    claimed = new Set(live.flatMap((row) => [...rowHandles(row)]))
    finished = rows.some((row) => given(row.dispatchId) && !LIVE_DISPATCH.has(String(row.dispatchStatus)) && worktreeOf(row) === target)
  } catch (e) {
    if (!(e instanceof LookupError)) throw e
    out("유휴 셸 터미널을 닫지 않는다: worker 목록 조회 실패")
    return false
  }
  const verdict = idleShellVerdict({ path: target, terminals, holders, claimed })
  if ("keep" in verdict) {
    out(`유휴 셸 터미널을 닫지 않는다: ${verdict.keep}`)
    return false
  }
  // 자동 정리는 끝난 worker 기록을 요구한다. 직접 정리는 사용자가 지목했으므로 빈 셸도 정리한다.
  if (automatic && !finished) {
    out("유휴 셸 터미널을 닫지 않는다: 이 워크트리에 끝난 worker dispatch 기록이 없다(사람이 연 셸일 수 있다)")
    return false
  }
  const { refused } = settledRefusal(target, main, mergedHead, proof)
  if (refused) return { refused }
  // 앞의 소유 확인 뒤에 사용자가 넘겨받았을 수 있다. 닫기 바로 앞에서 다시 본다
  const reason = await blocker(target, new Set(), async () => {
    const rows = await allWorkers()
    const live = rows.filter(isLive)
    if (live.some((row) => workerWorktree(row) === target)) throw new LookupError("확인하는 사이 살아 있는 worker 가 나타났다")
    claimed = new Set(live.flatMap((row) => [...rowHandles(row)]))
    return rows
  })
  if (reason) return { kept: reason }
  const listed = orcaTerminals()
  const freshTerminals = idleTerminals(target, listed)
  if (!listed || !freshTerminals) return { kept: "닫기 직전 터미널 목록 조회 실패" }
  const ptys = freshTerminals.some((terminal) => !terminalExited(terminal)) ? orcaPtyProcesses() : null
  const freshPids = usingPids(target)
  const freshHolders = freshPids && holderRows(freshPids)
  if (!freshHolders) return { kept: "닫기 직전 프로세스 조회 실패" }
  const fresh = idleShellVerdict({ path: target, terminals: freshTerminals, holders: freshHolders, claimed })
  if ("keep" in fresh) return { kept: fresh.keep }
  const noProof = ptyKeepReason(freshTerminals, freshHolders, ptys, listed)
  if (noProof) return { kept: noProof }
  if (
    freshTerminals.some((now) => terminals.some((before) => before.handle === now.handle && changedShell(before, now))) ||
    fresh.close.length !== verdict.close.length ||
    !fresh.close.every((handle) => verdict.close.includes(handle)) ||
    fresh.exited.length !== verdict.exited.length ||
    !fresh.exited.every((handle) => verdict.exited.includes(handle))
  )
    return { kept: "확인하는 사이 터미널 상태가 바뀌었다" }
  let failed = false
  const kept = closeRechecked(fresh, (handle) => {
    if (closeTerminal(handle)) out(`유휴 셸 터미널 닫음 ${handle}`)
    else {
      failed = true
      out(`유휴 셸 터미널 닫기 실패 ${handle}`)
    }
  })
  return kept ? { kept } : failed ? { kept: "유휴 셸 터미널을 닫지 못했다" } : true
}

// 삭제 직전에 열린 PR 을 새로 조회한다. 조회에 실패하면 브랜치를 남긴다.
function attachedBranchKept(repo: string, branch: string): string | null {
  try {
    const listed = github().pulls.list({ state: "open", head: branch, fields: "headRefName", limit: 1 }, { cwd: repo, cache: false, refresh: true, repoFromCwd: true })
    if (!listed.ok || !Array.isArray(listed.value)) return "PR 을 읽지 못했다"
    return listed.value.length ? "PR 이 열려 있다" : null
  } catch {
    return "PR 을 읽지 못했다"
  }
}

// detached 워크트리를 만든 브랜치를 남길 이유(머리 주석의 --delete-branch). 지워도 되면 null
function originKept(repo: string, origin: string, mergedHead: string, verifySpec: string | null, proof: RemoteProof): string | null {
  const inMerged = (commit: string): boolean => Boolean(mergedHead) && git(repo, ["merge-base", "--is-ancestor", commit, mergedHead]).code === 0
  const unpushed = (): string | null =>
    unpushedReason(proof, (refs) => {
      const left = git(repo, ["rev-list", `refs/heads/${origin}`, "--not", ...revArgs(refs)])
      return left.code === 0 ? left.stdout.split("\n").filter((commit) => commit && !inMerged(commit)).length : -1
    })
  const n = reviewPrOfBranch(origin)
  if (n === null) {
    if (verifySpec === null) return "리뷰 브랜치 이름이 아니다"
    const live = liveVerify(allLiveSpecPaths(), verifySpec)
    if (live === null) return "살아 있는 지시서 목록을 읽지 못했다"
    if (live) return "검증 dispatch 가 살아 있다"
    return verifyOriginKept(repo, origin) ?? unpushed()
  }
  const reason = reviewKeepReason(reviewPrState(repo, n), n, liveReviews())
  if (reason) return reason
  // 끝 커밋이 머지된 커밋의 조상이면 모든 커밋이 그 조상이라 원격을 받을 것이 없다
  return inMerged(`refs/heads/${origin}`) ? null : unpushed()
}

// 판정한 쪽의 마지막 확인 뒤에 사라질 것이 생겼는지(머리 주석의 --look). 없으면 null 이다. git 이 막지 않는 것을 가장 늦게 읽는다
function changedSince(repo: string, target: string, look: string, keepIgnored: boolean): string | null {
  const unread = brokenOwnerReason(repo, { path: target })
  if (unread) return unread
  const lost = unsaved(target, repo) ?? (keepIgnored ? keptIgnored(repo, target, repo) : null)
  if (lost) return `지우기 바로 앞에서 다시 보니 ${lost}`
  const now = lookAt(repo, target)
  if (!now.ok) return now.reason
  return now.value === look ? null : "마지막 확인 뒤에 커밋, HEAD 의 기록, 전용 ref, 안에 든 저장소 가운데 바뀐 것이 있다"
}

// 브랜치를 지우고 결과를 낸다. 이미 없는 브랜치면 아무 줄도 내지 않는다
function dropBranch(repo: string, branch: string, checked: string): void {
  const done = deleteBranch(repo, branch, checked)
  if (done.kind === "deleted") out(`deleted branch ${branch}`)
  else if (done.kind !== "gone") out(`브랜치 남김 ${branch}: ${done.reason}`)
}

export const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  "delete-branch": { type: "boolean", default: false },
  "merged-head": { type: "string", default: "" },
  fetched: { type: "string", multiple: true, default: [] as string[] },
  "skip-event": { type: "boolean", default: false },
  // 루프가 꺼진 다른 저장소의 정리(cleanup/steps/orphan-delete.ts)만 쓴다. 도움말에 적지 않는다
  "other-repo": { type: "boolean", default: false },
  // cleanup sweep 만 쓴다. 도움말에 적지 않는다(머리 주석의 --look)
  look: { type: "string", default: "" },
  "keep-ignored": { type: "boolean", default: false },
  wait: { type: "string", default: "0" },
  help: { type: "boolean", short: "h" },
} as const

export function main(argv: string[], runner?: Runner): Promise<number> {
  return runner ? withRun(runner, () => executeMain(argv)) : executeMain(argv)
}

async function executeMain(argv: string[]): Promise<number> {
  let values
  let positionals
  try {
    ;({ values, positionals } = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS, allowPositionals: true }))
  } catch (e) {
    err(usageError(WORKTREE, `remove-worktree: ${(e as Error).message}`))
    return 2
  }
  if (values.help) {
    process.stdout.write(`${renderHelp(WORKTREE)}\n`)
    return 0
  }
  if (positionals.length !== 1) {
    err(usageError(WORKTREE, "remove-worktree: 워크트리 경로 하나가 필요하다"))
    return 2
  }
  const hookWait = process.env.ORCH_HOOK_WAIT ?? "180"
  if (!/^\d+$/.test(values.wait) || !/^\d+$/.test(hookWait)) {
    err(usageError(WORKTREE, "remove-worktree: --wait 와 ORCH_HOOK_WAIT 는 0 이상의 정수다"))
    return 2
  }
  const badRef = values.fetched.find((ref) => !isRemoteRef(ref))
  if (badRef !== undefined) {
    err(usageError(WORKTREE, `remove-worktree: --fetched 는 refs/remotes/ 로 시작하는 원격 추적 ref 다: ${badRef}`))
    return 2
  }
  const wait = Number(values.wait)
  const mergedHead = values["merged-head"]
  const target = realPath(positionals[0])
  if (!isDir(target)) {
    out(`없음: ${target}`)
    return 1
  }
  // 객체를 읽지 않아 blob 을 받을 일이 없다. 메인 가드 앞의 이 호출은 자동 gc 를 끄는 인자 없이 부른다
  const common = gitIn(target, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { timeoutMs: NO_LIMIT_MS })
  if (common.code !== 0) {
    out(`git worktree 가 아니다: ${target}`)
    return 1
  }
  const repo = dirname(common.stdout.trim())
  // 폴더 이름을 바꾸는 중이거나 어느 폴더인지 모르면 띄운 기록을 믿을 수 없다. 살아 있는 worker 의 워크트리일 수 있어 남긴다
  const unsure = folderDoubt(repo) ?? lateReason(repo, { path: target })
  if (unsure) {
    out(`남김: ${unsure} (${target})`)
    return 1
  }
  // 메인만 살아 있고 루프가 꺼진 저장소에도 써야 해서 메인인지 대신 다른 저장소를 맡은 루프가 불렀는지 본다
  const problem = values["other-repo"] ? otherRepoProblem(repo) : null
  if (problem) {
    err(`remove-worktree: ${problem}`)
    return 1
  }
  const mainGuard = values["other-repo"] ? { code: 0 as const, worktrees: undefined } : guardWrite(repo, "cleanup worktree", values["not-main"], { worktree: target })
  if (mainGuard.code !== 0) return mainGuard.code
  const base = sessionBase(target)
  if (base) {
    out(`남김: ${base} (${target})`)
    return 1
  }
  const marks = lockedWorktrees(repo)
  const mark = marks?.get(target)
  if (!marks || mark !== undefined) {
    out(`남김: ${marks ? keepMarkReason(mark!) : "남김 표시 확인 실패"} (${target})`)
    return 1
  }
  const branch = git(target, ["branch", "--show-current"]).stdout.trim()
  // detached 워크트리를 만든 브랜치. reflog 는 워크트리를 지우면 사라지므로 먼저 읽는다
  const origin = values["delete-branch"] && !branch ? originBranch(target) : null
  // 띄우기 기록은 정리가 지울 수 있으니 워크트리를 지우기 전에 읽는다
  const verifySpec = origin ? verifySpecAt(repo, target) : null

  // 소유 상태는 프로세스 대기 앞과 git worktree remove 바로 앞에서 두 번 본다.
  // 앞의 확인은 사용자 보유 터미널이면 hook 을 기다리지 않고 바로 남기게 한다.
  // 뒤의 확인은 그 뒤의 대기(최대 ORCH_HOOK_WAIT 초)와 git 확인 사이에 사용자가 터미널을 넘겨받은 경우를 잡는다.
  // 앞의 확인만 있으면 그사이 넘겨받은 터미널의 워크트리를 지운다.
  const owned = async (): Promise<boolean> => {
    const reason = (await blocker(target)) || folderDoubt(repo) || lateReason(repo, { path: target, branch })
    if (reason) out(`남김: ${reason} (${target})`)
    return !reason
  }
  if (!(await owned())) return 1

  const proof = new RemoteProof(repo, values.fetched)
  let waited = 0
  // 유휴 셸을 닫았으면 그 셸이 끝나기를 이 초까지 기다린다. 닫기는 한 번만 시도한다
  let grace = 0
  let idleTried = false
  for (;;) {
    const holders = usingPids(target)
    if (holders === null) return 1
    if (holders.length === 0) break
    const hooks = hookHolders(holders)
    if (hooks === null) {
      out("거부: hook 프로세스 조회 실패")
      return 1
    }
    const onlyHooks = hooks.length === holders.length
    if (!onlyHooks && !idleTried) {
      idleTried = true
      const closed = await closeIdleShells(target, repo, holders, mergedHead, proof, values["skip-event"] === true)
      if (typeof closed === "object" && "refused" in closed) {
        out(closed.refused)
        return 1
      }
      if (typeof closed === "object") {
        out(`남김: ${closed.kept} (${target})`)
        return 1
      }
      if (closed) grace = waited + IDLE_GRACE
    }
    const limit = Math.max(onlyHooks ? Math.max(wait, Number(hookWait)) : wait, grace)
    const joined = holders.join(", ")
    if (waited >= limit) {
      const note = hooks.length ? ` 그중 OMC session-end hook ${hooks.join(", ")} 는 스스로 끝난다.` : ""
      out(
        `거부: ${target} 를 쓰는 프로세스 ${holders.length} 개 (pid ${joined}), ${waited}초 기다림.${note} ` + `끝난 dispatch 의 프로세스면 ${orchWord()} cleanup sweep --kill-holders --apply 로 끈다`,
      )
      return 1
    }
    if (!waited && onlyHooks) out(`대기: ${target} 에 OMC session-end hook ${joined} 만 남았다. 끝날 때까지 최대 ${limit}초 기다린다`)
    pause()
    waited++
  }

  const { refused, checked } = settledRefusal(target, repo, mergedHead, proof)
  if (refused) {
    out(refused)
    return 1
  }
  if (!(await owned())) return 1
  if (!values["skip-event"]) {
    const reason = await directOwnerReason(target)
    if (reason) {
      out(`남김: ${reason} (${target})`)
      return 1
    }
  }
  // 위의 대기가 끝난 뒤 원격을 받는 동안(원격마다 최대 2분) 이 폴더를 쓰기 시작한 프로세스가 있을 수 있다
  const late = usingPids(target)
  if (late === null) return 1
  if (late.length) {
    out(`거부: ${target} 를 쓰는 프로세스 ${late.length} 개 (pid ${late.join(", ")})가 확인하는 사이에 시작했다. 다음: 그 프로세스가 끝난 뒤 다시 실행한다`)
    return 1
  }
  // 브랜치에 있는 커밋은 워크트리를 지워도 남고, 브랜치는 아래에서 끝 커밋이 그대로일 때만 지운다
  if (!git(target, ["branch", "--show-current"]).stdout.trim() && git(target, ["rev-parse", "--verify", "-q", "HEAD"]).stdout.trim() !== checked) {
    out(`거부: ${target} 의 HEAD 가 확인한 뒤 바뀌었다. 다음: 다시 실행한다`)
    return 1
  }
  const changed = values.look ? changedSince(repo, target, values.look, values["keep-ignored"]) : null
  if (changed) {
    out(`남김: ${changed} (${target})`)
    return 1
  }
  // 사용자의 설정이 추적하지 않는 파일을 숨겨도, 확인한 뒤 생긴 파일이 있으면 git 이 거부하게 한다
  const removed = git(repo, ["-c", "status.showUntrackedFiles=all", "worktree", "remove", target])
  if (removed.code !== 0) {
    err(withNext(removed.stderr.trim(), "`git worktree list` 와 `git worktree lock` 상태를 확인하고 다시 실행한다"))
    return 1
  }
  // 다른 저장소에서는 옮긴 저장소의 옛 등록이 남아 있을 수 있다. prune 은 git worktree repair 로 되살릴 등록까지 지운다
  if (!mainGuard.worktrees && !values["other-repo"]) git(repo, ["worktree", "prune"])
  out(`removed ${target}`)
  if (values["delete-branch"] && branch) {
    const kept = attachedBranchKept(repo, branch)
    if (kept) out(`브랜치 남김 ${branch}: ${kept}`)
    else dropBranch(repo, branch, checked)
  }
  if (origin) {
    // originKept 가 커밋을 확인하기 전에 읽는다
    const tip = git(repo, ["rev-parse", "--verify", "-q", `refs/heads/${origin}`]).stdout.trim()
    const kept = originKept(repo, origin, mergedHead, verifySpec, proof)
    if (kept) out(`브랜치 남김 ${origin}: ${kept}`)
    else dropBranch(repo, origin, tip)
  }
  // 워크트리는 이미 지웠다. Docker 정리가 무엇으로 실패해도 종료 코드를 바꾸지 않는다
  try {
    // 설정을 읽지 못하면 남길 프로젝트를 알 수 없으므로 Docker 정리를 하지 않는다
    const shared = sharedProjects(loadConfig(repo))
    dockerCleanup({ worktrees: [...new Set([target, resolve(positionals[0])])], sharedProjects: shared, apply: true, log: out, reclaim: await reclaimAt(repo, target) })
  } catch (e) {
    out(`Docker 정리 건너뜀: ${(e as Error)?.message ?? String(e)}`)
  }
  if (values["skip-event"]) return 0
  if (insideAfterCleanup(repo)) out("after-cleanup 을 다시 내지 않는다: 같은 orch 루트의 after-cleanup 핸들러가 부른 명령이다")
  else {
    try {
      await fire("after-cleanup", { removed: [target], skipped: [] }, { repo, base: defaultBase(repo) ?? "main", run: null, out })
    } catch (e) {
      err(`remove-worktree: after-cleanup 을 내지 못했다: ${(e as Error)?.message ?? String(e)}`)
    }
  }
  return 0
}

// 핸들러 환경의 ORCH_EVENT, ORCH_REPO, ORCH_DIR 은 lib/coordinator/events.ts 가 넣는다. 이벤트의 잠금은 orch 루트에 있으므로 저장소가 아니라 루트를 비교한다.
// 다른 저장소의 핸들러가 불러도 물려받은 ORCH_DIR 이 절대경로라 루트가 같다. 핸들러가 ORCH_DIR 을 비우고 부르면 루트가 달라 이벤트를 낸다
function insideAfterCleanup(repo: string): boolean {
  const { ORCH_EVENT: event, ORCH_REPO: from } = process.env
  return event === "after-cleanup" && !!from && realPath(orchDir(from)) === realPath(orchDir(repo))
}

// 머리 주석의 라벨 회수 대상. 후보가 없으면 worker 목록을 읽지 않는다
async function reclaimAt(repo: string, target: string): Promise<Reclaim[]> {
  const candidates = reclaimCandidates(repo, { worktree: target })
  if (!candidates.length) return []
  try {
    return finishedReclaims(candidates, await allWorkers())
  } catch (e) {
    if (!(e instanceof LookupError)) throw e
    out(`Docker 정리 건너뜀: worker 목록을 읽지 못해 라벨 회수를 하지 않는다 (${e.message})`)
    return []
  }
}

export function reportError(e: unknown): void {
  err(`remove-worktree: ${(e as Error)?.stack ?? String(e)}`)
  process.exitCode = 1
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }, reportError)
}
