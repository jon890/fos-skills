// orch 작업 폴더에 남은 끝난 산출물을 휴지통 폴더로 옮긴다. 지우지 않으므로 되살릴 수 있다.
// 그래서 worker 가 넘긴 산출물도 사용자에게 묻지 않고 옮긴다(사용자 결정 2026-10-24).
//
// 기본은 옮길 후보만 보인다. `--apply` 를 주면 옮긴다. 몇 번을 돌려도 같은 상태에서는 같은 결과다.
//
// 옮기는 것 (<orch> 는 orch 작업 폴더다. lib/paths.ts 의 orchDir 이 정한다):
//     - <orch>/handoff/(옛 worker 반환 자리): --run 과 상관없이 가장 먼저 본다. 정리할 것은 휴지통, 나머지는 <orch>/from-workers/ 의 같은 상대 경로로
//       파일마다 옮기고 대응을 남긴다(lib/cleanup/legacy-handoff.ts). --orch-dir 로 다른 폴더를 주면 보지 않는다. 짧은 줄은 MOVED, WOULD-MOVE, TRASHED, WOULD-TRASH,
//       LEGACY-HANDOFF-REAPPEARED 다. --apply 이면 끝에 새 자리가 없어진 대응을 지운다
//     - <orch>/queue/*.out: 끝 표시가 있고 보존 기한이 지난 로그. 열린 PR 이나 실행 중인 로그는 남긴다
//     - <orch>/specs/spec-*.md: 아래가 모두 참인 지시서. spec-common.md 는 남긴다
//         · 지시서의 `보드 항목 id: x` 항목이 보드에서 done 이다. 보드를 읽었고 항목이 done 이 아니면
//           아직 쓰는 지시서다(띄우기 전, PR 이 여럿인 일의 중간). 보드를 읽지 못해도 남긴다. 보드에 항목이 없으면(done 을 먼저
//           비운 경우) 지시서를 만든 뒤에 머지된 PR 이 있을 때만 끝난 것으로 본다(같은 브랜치 이름을 다시 쓴 새 지시서를 지키려는 것). 그 줄이 없는 지시서는 이 조건을 건너뛴다
//           줄을 읽는 규칙은 lib/spec/spec.ts 의 boardIdsOf 가 소유한다. id 가 여럿이면 모두 본다. 다른 항목에 합친 항목은 합친 항목의 상태를 따른다
//         · 백틱이 없어 읽지 못한 `브랜치:` 줄이 없다. 있으면 그 브랜치에 열린 PR 이 있는지 몰라 남긴다
//         · 지시서의 `브랜치:` 가 모두 원격과 워크트리에 없고 그 브랜치의 열린 PR 도 없다. 워크트리 목록을 읽지 못하면 지시서를 옮기지 않는다.
//           후보가 있을 때 원격 브랜치 목록을 한 번 읽는다. 목록이 비거나 온전히 읽지 못하면 지시서를 남긴다
//         · 열린 PR 목록을 읽지 못하면 아무것도 옮기지 않는다
//         · 살아 있는 dispatch 의 `--spec` 줄이 가리키는 지시서가 아니다. 원격 조회 전에 빼고, 옮길 때도 lib/spec/spec.ts 의 deleteSpecs 가 확인한다.
//           살아 있는 지시서 목록(liveSpecPaths)을 읽지 못하면 지시서마다 판정하지 않고 아무것도 옮기지 않는다.
//           Run 없는 task-list 가 거절되면 모든 Run 의 Task 목록을 모은다. 일부라도 읽지 못하면 남기고 --run 재실행 명령을 알린다.
//           브랜치가 모두 머지됐다는 이유로 아직 일하는 worker 의 지시서를 옮긴 일이 있었다
//         · 띄우기 대기열에 없고, 최근 dispatch 가 성공으로 끝나지 않아 정리 단계에서 남긴 지시서도 아니다.
//         · 목록을 만든 뒤 파일이 없거나, 본문을 읽은 뒤 수정 시각을 확인하기 전에 없으면 그 지시서만 건너뛴다. 다른 정리가 먼저 옮긴 것이다. 권한과 그 밖의 오류는 그대로 드러나 정리가 멈춘다
//     - <orch>/<폴더>: 안의 파일까지 --folder-days 일 넘게 바뀌지 않았고, 보드 파일에 이름이 없고 <orch>/.keep 에도 없는 폴더
//       (lib/paths.ts 에 정의한 orch 폴더는 건드리지 않는다. from-workers 는 아래 줄이 따로 본다. 옛 handoff 도 빼고 옮기기 단계만 다룬다)
//     - <orch>/from-workers/ 의 끝난 산출물: 머지되거나 닫힌 PR 의 것, 이름 꼴 밖이거나 워크트리가 없어진 pending 으로
//       cleanup.handoff_days(기본 3)일이 지난 것. 판정은 lib/cleanup/folder-retention.ts 의 handoffCandidates 다. --run 이면 보지 않는다.
//       옮기지 않은 지식 파일이 있으면 knowledge/ 는 남긴다. 옮김 기록을 읽지 못하면 경고 줄(stderr)을 내고 지금 규칙을 따른다.
//       진행 중이거나 띄우기를 기다리는 지시서가 가리키는 것은 남긴다(같은 파일의 liveSpecHold).
//       그 PR 의 worker 가 살아 있거나 PR 과 worker 를 조회하지 못하면 남긴다(steps/live-prs.ts)
//       <orch>/data/ 는 여기서 보지 않는다(정기 정리가 본다)
//     - <previews>/<폴더나 파일>: 미리보기 폴더. 기본은 <orch>/previews 이고 설정의 cleanup.previews 가 null 이면 보지 않는다.
//       판정은 정기 정리와 같은 lib/cleanup/folder-retention.ts 의 previewCandidates 이고 --run 과 상관없이 본다. 아직 쓰는 승인 카드(열림,
//       닫힌 지 30분 안, 누른 지 --folder-days 일 안)와 <previews>/.keep 의 이름, 끝나지 않은 보드 항목의 이름은 남긴다. 보드 파일 본문
//       검색은 쓰지 않는다. 승인 파일이나 보드 파일을 읽지 못하면 미리보기를 옮기지 않는다(보드 파일이 없으면 지킬 항목이 없다).
//       누른 지 --folder-days 일이 지난 승인 카드는 옮긴 뒤 닫고 `APPROVAL-EXPIRED <카드 id> <Run> <제목>` 줄을 낸다(미리 보기는 줄만)
//     - <orch> 아래 --data-ext 확장자 파일(기본 csv, tsv) 중 --data-days 일 넘게 지난 것. orch 관리 폴더와 from-workers, 옛 handoff 안은 뺀다
//       (DB 에서 뽑은 원본은 쓰고 나서 지운다)
//     - 위 폴더와 파일은 이름이 끝나지 않은 보드 항목(status 가 done 이 아닌 항목)의 id 와 같거나 `<id>-`, `<id>.`, `<id>_` 로 시작하면
//       기한이 지나도 남긴다(`남긴다 <상대경로>: 보드 항목 <id> 가 아직 끝나지 않았다`, stderr). 그 항목의 발표 자료와 조사 보고서를 지키려는 것이다.
//       이렇게 남긴 폴더와 .keep 에 적은 폴더는 안의 데이터 파일도 남긴다. 보드 파일이 있는데 읽지 못하면 폴더와 데이터 파일을 모두 남긴다
//
// Run 범위(--run 을 줄 때. Run 규칙은 docs/features/orch/orch-main-coordinator/design.md):
//     그 Run 의 Task 가 쓴 지시서(`orca orchestration task-list --run <Run>` 의 spec 이 가리키는 경로)와 그 지시서의 PR 본문만 옮긴다.
//     옛 위치의 PR 본문은 지시서 폴더의 부모에 있는 pr-<이름>.md 다(지금은 worker 세션 임시 폴더에 둔다). 이름 규칙은 lib/spec/spec.ts 의 specCandidates 이고, 지시서 이름은 spec- 를 뗀 파일 이름이다.
//     다른 세션이 띄운 일의 산출물을 옮기지 않으려는 것이다. 정리는 그 세션이 띄운 것만 한다.
//     - 그 Run 의 Task 가 쓰지 않은 지시서는 `지시서를 남긴다 <경로>: Run <Run> 의 Task 가 쓴 지시서가 아니다`(stderr)
//     - task-list 를 읽지 못하면 지시서는 옮기지 않는다
//     - 큐 로그, 폴더, csv 는 Run 에 묶을 수 없어 옮기지 않는다. 미리보기는 Run 과 상관없이 위 판정으로 옮긴다. 옮길 조건에 맞는 것마다
//       `남긴다 <상대경로>: --run 을 주면 그 Run 의 지시서와 PR 본문만 옮긴다`(stderr)
//     --run 이 없으면 저장소 전체를 보고 stderr 에 `경고: --run 이 없어 …` 한 줄을 낸다. 사용자가 직접 돌릴 때의 경로다.
//     설정 파일의 cleanup.run 도 --run 과 같다.
//
// 남길 폴더는 .keep 에 한 줄에 하나씩 이름을 적는다.
// 휴지통 안에서는 <휴지통>/<그 폴더 이름>/<상대 경로> 로 두고, 같은 이름이 있으면 번호를 붙여 덮어쓰지 않는다.
//
// 출력: 지시서가 아닌 후보는 `후보 <상대경로>`, 옮긴 뒤에는 `옮김 <상대경로>` 다. 지시서는 deleteSpecs 의 문구를 그대로 낸다
//     (`지시서를 휴지통으로 옮길 것 …`, `지시서 옮김 … -> …`, `지시서를 남긴다 …: <이유>`. 남긴다 줄은 stderr 다).
//     줄은 후보의 깊이 순이고 지시서 줄도 그 차례에 섞인다. --apply 이면 끝에 `휴지통 폴더: <--trash 에 준 경로>` 를 낸다
//
// 옵션의 뜻, 기본값, 종료 코드는 lib/help/cleanup.ts 의 HANDOFF 가 소유한다(`orch cleanup handoff --help`).
// --config 의 JSON 은 「cleanup」 절을 읽고 키는 옵션 이름의 하이픈을 밑줄로 바꾼 것이다. 명령줄이 우선한다. 옵션은 고유 접두로 줄여 쓸 수 있다.
//
// GH, GIT, ORCA 환경 변수로 실행 파일을 바꾼다.
//
// 짧은 출력(진입점의 orch cleanup handoff, lib/output.ts): WOULD-TRASH <파일>(dry-run), TRASHED <파일>, TRASH-DIR <폴더> 다. 지시서 줄도 같은 낱말이다.
// 1 은 보드가 옛 형식(items 객체, status goal)이라 살아 있는 항목을 가리지 못할 때다. 2 는 orch 작업 폴더를 옮기기 전(lib/paths.ts 「옛 구조」)도 든다

import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { gitBin } from "../lib/git.ts"
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, normalize, relative, resolve, sep } from "node:path"
import { parseArgs } from "node:util"
import { SWEEP_RETENTION_KEYS } from "../core/config.ts"
import { expandArgs } from "../lib/args.ts"
import { CLEANUP_KEYS, ConfigError, loadConfig } from "../lib/config.ts"
import { cleanupSettings } from "../lib/cleanup/cleanup-settings.ts"
import { inside, isFile, realPath } from "../lib/fs.ts"
import { mainCheckout } from "../lib/git.ts"
import { github, jsonResult } from "../lib/github/port.ts"
import {
  expireApprovals,
  handoffCandidates,
  itemStatuses,
  keepNames,
  liveItemOf,
  liveSpecHold,
  newestMtime,
  nfc,
  PREVIEW_GRACE_MS,
  previewCandidates,
  prsOf,
  reasonText,
} from "../lib/cleanup/folder-retention.ts"
import type { HandoffHost } from "../lib/cleanup/folder-retention.ts"
import { migrateLegacyHandoff, pruneMoves } from "../lib/cleanup/legacy-handoff.ts"
import { harvestKeep } from "../lib/records/knowledge-harvest.ts"
import type { ExpiredCard } from "../lib/cleanup/folder-retention.ts"
import type { Approval } from "../core/approvals.ts"
import { approvalsShared, readApprovals } from "../lib/board/approvals.ts"
import { livePrHold, livePrs } from "./steps/live-prs.ts"
import { lookupOf, prefetchPrs } from "./steps/prs.ts"
import { rebasingBranch, RepoError, worktrees } from "./steps/shared.ts"
import { liveOrQueuedSpecs, queuedSpecPaths, unsuccessfulSpecPaths } from "./steps/specs.ts"
import { liveTerminals } from "./steps/terminals.ts"
import { workerSnapshot } from "../lib/cleanup/ownership.ts"
import { launchesAt } from "../lib/launch/launched.ts"
import { lsofOpenedBy, queueLogCandidates } from "../lib/queue/queue-logs.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { FILES, NAMES, orchDir, requireMigrated } from "../lib/paths.ts"
import { STATE_ROOT_NAMES } from "../lib/state-layout.ts"
import { run } from "../lib/proc.ts"
import { orchWord } from "../lib/commands.ts"
import { shQuote } from "../lib/py.ts"
import { validBranch } from "../lib/spec/spec-frontmatter.ts"
import { boardIdsOf, branchesOf, branchUnreadable, deleteSpecs, liveSpecPaths, runSpecPaths, specCandidates } from "../lib/spec/spec.ts"
import { emit } from "../lib/output.ts"
import { HANDOFF } from "../lib/help/cleanup.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import { boardFormatProblem } from "../../../../modules/work-board/format.ts"
import type { Rule } from "../lib/output.ts"

// from-workers(NAMES 에 있다), 옛 handoff, data 는 폴더 기한 규칙과 csv 규칙에서 뺀다. from-workers 는 lib/cleanup/folder-retention.ts 의 판정으로 따로 옮기고,
// 옛 handoff 는 lib/cleanup/legacy-handoff.ts 의 옮기기 단계만 다룬다.
// data 는 정기 정리가 보드 항목으로 판정한다(lib/cleanup/folder-retention.ts). 상태 파일의 자리(STATE_ROOT_NAMES)는 두 배치 모두 옮기지 않는다.
const RESERVED = new Set([
  ...Object.entries(NAMES)
    .filter(([name]) => !FILES.has(name))
    .map(([, dir]) => dir.split("/")[0]),
  ...STATE_ROOT_NAMES,
  "handoff",
  "data",
])
const DAY = 86400
const RUN_TIMEOUT_MS = 120_000

export const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  repo: { type: "string" },
  config: { type: "string" },
  "gh-host": { type: "string" },
  run: { type: "string" },
  "orch-dir": { type: "string" },
  previews: { type: "string" },
  board: { type: "string" },
  trash: { type: "string" },
  "queue-days": { type: "string" },
  "folder-days": { type: "string" },
  "data-days": { type: "string" },
  "data-ext": { type: "string" },
  apply: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const

// 설정 절의 키(키 정의 표에서 만든 core/config.ts 의 CLEANUP_KEYS)는 옵션 이름의 하이픈을 밑줄로 바꾸고 config, help, not-main 을 뺀 것에
// sweep 전용 키(일수와 orphan)를 더한 것이다. 옵션 표는 키 정의 표에서 만들지 않는다. 두 벌의 키가 어긋나면 시작할 때 던진다(순서는 보지 않는다)
const OPTION_KEYS: readonly string[] = Object.keys(OPTIONS)
  .filter((name) => name !== "config" && name !== "help" && name !== "not-main")
  .map((name) => name.replaceAll("-", "_"))
if ([...OPTION_KEYS, ...SWEEP_RETENTION_KEYS, "orphan"].sort().join() !== [...CLEANUP_KEYS].sort().join()) throw new Error("CLEANUP_KEYS 가 OPTIONS 와 다르다")

class Usage extends Error {}

// 설정의 cleanup.previews 가 null 이다. 미리보기 폴더를 보지 않는다
const OFF = ""

type Args = {
  notMain?: string
  repo: string
  config: string | null
  ghHost: string | null
  run: string | null
  orchDir: string | null
  previews: string | null
  board: string | null
  trash: string | null
  queueDays: number
  folderDays: number
  handoffDays: number
  dataDays: number
  dataExt: Set<string>
  apply: boolean
}

// 짧은 출력(진입점의 orch cleanup handoff)의 줄 규칙. 지시서 줄(lib/spec/spec.ts 의 deleteSpecs)도 같은 낱말로 바꾼다
const SHORT_RULES: Rule[] = [
  [/^후보 (.*)$/, (m) => `WOULD-TRASH ${m[1]}`],
  [/^옮김 (.*)$/, (m) => `TRASHED ${m[1]}`],
  [/^휴지통 폴더: (.*)$/, (m) => `TRASH-DIR ${m[1]}`],
  [/^(?:지시서를|PR 본문을) 휴지통으로 옮길 것 (\/.+|\S+)/, (m) => `WOULD-TRASH ${m[1]}`],
  [/^(?:지시서|PR 본문) 옮김 (\/.+?|\S+)(?: -> .*)?$/, (m) => `TRASHED ${m[1]}`],
  [/^지시서 첨부를 휴지통으로 옮길 것 (\/.+|\S+)/, (m) => `WOULD-TRASH ${m[1]}`],
  [/^지시서 첨부 옮김 (\/.+?|\S+)(?: -> .*)?$/, (m) => `TRASHED ${m[1]}`],
  // 옛 handoff 옮기기(lib/cleanup/legacy-handoff.ts 머리 주석의 줄)
  [/^경고: 옛 handoff\/ 가 다시 생겼다/, () => "LEGACY-HANDOFF-REAPPEARED"],
  [/^옛 handoff 옮김 (.*) -> (.*)$/, (m) => `MOVED ${m[1]} ${m[2]}`],
  [/^옛 handoff 휴지통으로 옮김 (.*?) -> /, (m) => `TRASHED ${m[1]}`],
  [/^옛 handoff 를 옮길 것 (.*) -> (.*)$/, (m) => `WOULD-MOVE ${m[1]} ${m[2]}`],
  [/^옛 handoff 를 휴지통으로 옮길 것 (.*): [^:]*$/, (m) => `WOULD-TRASH ${m[1]}`],
]

function out(line: string): void {
  emit(line, SHORT_RULES)
}

function err(line: string): void {
  process.stderr.write(`${line}\n`)
}

function expandUser(value: string): string {
  if (value === "~") return homedir()
  return value.startsWith("~/") ? join(homedir(), value.slice(2)) : value
}

// ---- 판정 (순수 함수) ----------------------------------------------------------------------------------

function isOld(mtime: number, now: number, days: number): boolean {
  return now - mtime > days * DAY
}

// JSON 이 깨졌으면 null 이다. 깨진 보드는 boardStatuses 가 읽지 못한 보드로 다룬다
function boardFormatProblemOf(text: string): string | null {
  try {
    return boardFormatProblem(JSON.parse(text))
  } catch {
    return null
  }
}

// 보드 JSON 에서 id 별 status(itemStatuses). items 는 목록이다. 옛 형식은 main 이 먼저 멈춘다. 읽지 못하면 null 이다.
function boardStatuses(boardText: string): Map<unknown, unknown> | null {
  let items: unknown
  try {
    items = (JSON.parse(boardText) as { items?: unknown }).items
  } catch {
    return null
  }
  return Array.isArray(items) ? itemStatuses(items) : null
}

// git ls-remote 는 전체 ref 또는 슬래시 뒤에서 시작하는 이름과 맞춘다.
// 옛 지시서의 glob 등 일반 브랜치로 해석할 수 없는 이름은 정리하지 않는다.
function remoteNames(repo: string): Set<string> | null {
  const { code, out } = runOut([gitBin(), "ls-remote", "--exit-code", "--heads", "origin"], repo)
  if (code !== 0 || !out.endsWith("\n") || out.includes("\uFFFD")) return null
  const names = new Set<string>()
  for (const line of out.slice(0, -1).split("\n")) {
    const match = /^(?:[a-f0-9]{40}|[a-f0-9]{64})\t(refs\/heads\/.+)$/.exec(line)
    // @, HEAD 등은 짧은 브랜치 이름으로는 거절해도 전체 참조명으로는 유효하다.
    if (!match || !validBranch(match[1])) return null
    const ref = nfc(match[1])
    names.add(ref)
    for (let i = ref.indexOf("/"); i !== -1; i = ref.indexOf("/", i + 1)) names.add(ref.slice(i + 1))
  }
  return names
}

type PendingSpec = { text: string; mtime: number; branches: string[] }

async function excludeProtected(repo: string, specsDir: string, run: string | null, pending: Map<string, PendingSpec>): Promise<void> {
  if (!pending.size) return
  try {
    const queued = new Set(queuedSpecPaths(repo))
    const unsuccessful = await unsuccessfulSpecPaths(repo, specsDir, run)
    for (const spec of pending.keys()) {
      const path = realPath(spec)
      const reason = queued.has(path) ? "띄우기 대기열에 있다" : unsuccessful.has(path) ? "dispatch 가 성공으로 끝나지 않았다" : null
      if (reason) {
        err(`지시서를 남긴다 ${spec}: ${reason}`)
        pending.delete(spec)
      }
    }
  } catch (e) {
    err(`띄우기 대기열이나 dispatch 이력을 읽지 못해 지시서는 옮기지 않는다: ${(e as Error).message}`)
    pending.clear()
  }
}

function candidateBranches(
  text: string,
  statuses: Map<unknown, unknown> | null,
  openHeads: Set<string>,
  checkedOut: Set<string>,
  mergedHas: (branch: string, since: number) => boolean,
  specMtime: number,
): string[] | null {
  const branches = branchesOf(text)
  if (!branches.length || branchUnreadable(text) || branches.some((b) => !validBranch(b) || openHeads.has(nfc(b)) || checkedOut.has(nfc(b)))) return null
  for (const boardId of boardIdsOf(text)) {
    if (statuses === null) return null
    const status = statuses.get(nfc(boardId))
    if (status !== undefined && status !== "done") return null
    // 보드에 항목이 없으면 done 을 먼저 비운 것일 수도, 아직 띄우지 않은 것일 수도 있다. 머지된 PR 이 있어야 끝난 것으로 본다
    if (status === undefined && !branches.every((branch) => mergedHas(branch, specMtime))) return null
  }
  return branches
}

// 보드 파일 본문에 이름이 들어 있거나 .keep 에 한 줄로 적혀 있는지. 한글의 정규형(NFC, NFD)이 달라도 같은 이름이다
function referenced(name: string, boardText: string, keepLines: Set<string>): boolean {
  return nfc(boardText).includes(nfc(name)) || keepLines.has(name)
}

// 다른 후보 안에 든 후보는 뺀다. 폴더를 옮기면 그 안의 파일은 함께 가기 때문이다.
function dropNested(found: string[]): string[] {
  const depth = (p: string) => p.split(sep).length
  const ordered = [...new Set(found)].sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0))
  const kept: string[] = []
  for (const target of ordered) if (!kept.some((parent) => target.startsWith(parent + sep))) kept.push(target)
  return kept
}

function taken(target: string): boolean {
  try {
    lstatSync(target)
    return true
  } catch {
    return false
  }
}

function uniqueDest(dest: string): string {
  if (!taken(dest)) return dest
  let n = 2
  while (taken(`${dest}.${n}`)) n += 1
  return `${dest}.${n}`
}

// 휴지통이 다른 볼륨이면 rename 이 EXDEV 로 실패하므로 복사한 뒤 지운다.
function movePath(from: string, to: string): void {
  try {
    renameSync(from, to)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e
    cpSync(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true })
    rmSync(from, { recursive: true, force: true })
  }
}

function runOut(argv: string[], cwd: string): { code: number; out: string } {
  const done = run(argv, { cwd, timeoutMs: RUN_TIMEOUT_MS })
  return { code: done.code, out: done.stdout }
}

// 열린 PR 의 head 브랜치 집합(NFC). 읽지 못하면 null 이다.
function openPrHeads(repo: string): Set<string> | null {
  const got = jsonResult<unknown>(github().pulls.list({ state: "open", limit: 200, fields: "headRefName" }, { cwd: repo, timeoutMs: RUN_TIMEOUT_MS, cache: false }))
  if (!got.ok || !Array.isArray(got.data)) return null
  const heads = new Set<string>()
  for (const row of got.data) {
    const head = (row as { headRefName?: unknown } | null)?.headRefName
    if (typeof head !== "string") return null
    heads.add(nfc(head))
  }
  return heads
}

function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

function listDir(dir: string): string[] {
  return readdirSync(dir).sort()
}

function mtimeSec(target: string): number {
  return statSync(target).mtimeMs / 1000
}

// 목록을 만든 뒤 다른 정리가 지시서를 옮기면 본문 읽기나 수정 시각 확인이 ENOENT 다.
// 그 항목만 건너뛴다. 권한처럼 다른 오류는 그대로 올라가고, 정리는 거기서 멈춘다.
function listedSpec(spec: string): { text: string; mtime: number } | null {
  try {
    const text = readFileSync(spec, "utf8")
    return { text, mtime: mtimeSec(spec) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

// 워크트리가 쓰는 브랜치(NFC). rebase 로 멈춘 워크트리는 git 이 브랜치를 내지 않아 rebase 상태와 띄우기 기록의 브랜치로 본다. 읽지 못하면 null 이다
function worktreeBranches(repo: string): Set<string> | null {
  const listed = runOut([gitBin(), "worktree", "list", "--porcelain"], repo)
  if (listed.code !== 0) return null
  const found = new Set<string>()
  for (const block of listed.out.split("\n\n")) {
    const path = /^worktree (.*)$/m.exec(block)?.[1]
    const branch = /^branch refs\/heads\/(.*)$/m.exec(block)?.[1]
    if (branch) found.add(nfc(branch))
    else if (path) for (const name of [rebasingBranch(path), ...launchesAt(repo, path).map((launch) => launch.branch)]) if (name) found.add(nfc(name))
  }
  return found
}

// 확장자가 dataExt 에 드는 파일. 최상위 orch 관리 폴더와 모든 깊이의 bin 폴더 안은 들어가지 않는다.
function dataFiles(dir: string, dataExt: Set<string>, topLevel = true): string[] {
  const found: string[] = []
  for (const name of listDir(dir)) {
    const target = join(dir, name)
    let entry
    try {
      entry = lstatSync(target)
    } catch {
      continue
    }
    if (entry.isDirectory()) {
      if (name !== "bin" && (!topLevel || !RESERVED.has(name))) found.push(...dataFiles(target, dataExt, false))
    } else if (isFile(target)) {
      const dot = name.lastIndexOf(".")
      if (dot > 0 && dataExt.has(name.slice(dot + 1).toLowerCase())) found.push(target)
    }
  }
  return found
}

// targets 는 깊이 순으로 늘어놓은 후보이고, 그 가운데 끝난 지시서가 specs 다. live 는 살아 있는 지시서 목록이다
// (읽지 못했으면 null). 지시서를 옮길지는 deleteSpecs 가 정한다. prBodies 는 지시서마다 함께 옮길 PR 본문이다(--run 일 때만)
type Found = { targets: string[]; specs: Set<string>; live: Set<string> | null; prBodies: Map<string, string[]>; expired: ExpiredCard[] }

const OUT_OF_RUN = "--run 을 주면 그 Run 의 지시서와 PR 본문만 옮긴다"

// 지시서의 PR 본문 후보. 이름은 spec- 를 뗀 파일 이름이다(머리 주석의 「Run 범위」)
function prBodiesOf(spec: string, text: string): string[] {
  const name = basename(spec, ".md").replace(/^spec-/, "")
  return specCandidates({ specsDir: dirname(spec), name, branch: branchesOf(text)[0] }).prBodies
}

function specRetry(repo: string, run: string | null): string {
  const scope = run === null ? "<RUN_ID>" : shQuote(run)
  return `다시 실행: ${orchWord()} cleanup handoff --repo ${shQuote(repo)} --run ${scope}; Run 선택: orca orchestration run-list 의 id 로 RUN_ID 를 바꾼다`
}

// from-workers 와 옛 handoff 의 판정에 줄 것. 워크트리 목록을 읽지 못하면 null 이라 pending 은 남긴다. 모르는 PR 상태는 빼고 돌려준다
function handoffHost(args: Args, repo: string, now: number): HandoffHost {
  const listed = runOut([gitBin(), "worktree", "list", "--porcelain"], repo)
  const paths =
    listed.code === 0
      ? listed.out
          .split("\n")
          .filter((l) => l.startsWith("worktree "))
          .map((l) => l.slice("worktree ".length).trim())
      : null
  return {
    now: now * 1000,
    days: args.handoffDays,
    worktrees: paths ? new Set(paths.map((p) => basename(p))) : null,
    prStates: (numbers) => {
      const states = new Map<number, string>()
      for (const n of numbers) {
        const got = jsonResult<unknown>(github().pulls.viewJson(String(n), "state", { cwd: repo, timeoutMs: RUN_TIMEOUT_MS }))
        const state = got.ok && got.data && typeof got.data === "object" ? (got.data as { state?: unknown }).state : undefined
        if (typeof state === "string") states.set(n, state)
      }
      return states
    },
  }
}

// 끝난 PR 가운데 살아 있는 worker 가 맡은 것. 워크트리나 터미널 목록을 읽지 못하면 null 이다
async function ownedPrs(repo: string, ended: ReadonlySet<number>): Promise<Set<number> | null> {
  if (!ended.size) return new Set()
  let listed: [string, string][]
  try {
    listed = worktrees(repo)
  } catch (e) {
    if (!(e instanceof RepoError)) throw e
    return null
  }
  if (!listed.length) return new Set()
  const terminals = liveTerminals()
  if (!terminals) return null
  // 브랜치마다 gh 를 부르지 않게 이름을 묶어 먼저 읽는다
  prefetchPrs(
    repo,
    listed.flatMap(([, branch]) => branch || []),
  )
  return livePrs(repo, listed, ended, workerSnapshot().forWorktree, terminals)
}

function specProtection(repo: string, run: string | null) {
  const heads = openPrHeads(repo)
  if (!heads) {
    err("gh 로 열린 PR 을 읽지 못해 지시서는 옮기지 않는다")
    return null
  }
  const checkedOut = worktreeBranches(repo)
  if (!checkedOut) {
    err("git 워크트리 목록을 읽지 못해 지시서는 옮기지 않는다")
    return null
  }
  let reason = "Task 또는 worker 목록의 범위를 확인하지 못했다"
  const live = liveSpecPaths(run, undefined, (message) => {
    reason = message.replace(/\s+/g, " ")
  })
  if (!live) {
    err(`orca 로 살아 있는 dispatch 의 지시서를 읽지 못해 지시서는 옮기지 않는다: ${reason}; ${specRetry(repo, run)}`)
    return null
  }
  return { heads, checkedOut, live }
}

async function candidates(args: Args, repo: string, orch: string, previews: string | null, board: string, now: number): Promise<Found> {
  const found: string[] = []
  // --run 이면 Run 에 묶을 수 없는 후보를 옮기지 않고 까닭을 낸다(머리 주석의 「Run 범위」)
  const push = (target: string, root: string) => {
    if (args.run === null) found.push(target)
    else err(`남긴다 ${join(basename(root), relative(root, target))}: ${OUT_OF_RUN}`)
  }
  const queueLogs = queueLogCandidates({
    dir: join(orch, "queue"),
    days: args.queueDays,
    kind: "handoff",
    host: { now: () => now * 1000, openedBy: lsofOpenedBy, prStates: (numbers) => lookupOf(repo).states(numbers) },
  })
  for (const file of queueLogs) push(file, orch)

  const boardText = isFile(board) ? readFileSync(board, "utf8") : ""
  const statuses = boardStatuses(boardText)
  const specsDir = join(orch, "specs")
  const specFiles = isDir(specsDir)
    ? listDir(specsDir)
        .filter((n) => n.startsWith("spec-") && n.endsWith(".md") && n !== "spec-common.md")
        .map((n) => join(specsDir, n))
    : []
  const finished: string[] = []
  const prBodies = new Map<string, string[]>()
  let mine: Set<string> | null = null
  if (specFiles.length > 0 && args.run !== null) {
    let reason = ""
    mine = runSpecPaths(args.run, (message) => {
      reason = message.replace(/\s+/g, " ")
    })
    if (mine === null) err(`orca 로 Run ${args.run} 의 Task 목록을 읽지 못해 지시서는 옮기지 않는다: ${reason}; ${specRetry(repo, args.run)}`)
  }
  const ownSpecs =
    mine === null
      ? []
      : specFiles.filter((spec) => {
          if ((mine as Set<string>).has(realPath(spec))) return true
          err(`지시서를 남긴다 ${spec}: Run ${args.run} 의 Task 가 쓴 지시서가 아니다`)
          return false
        })
  const judged = args.run === null ? specFiles : ownSpecs
  const pending = new Map<string, PendingSpec>()
  const initial = judged.length ? specProtection(repo, args.run) : null
  if (initial) {
    const { heads, checkedOut, live } = initial
    // 읽지 못하면 머지되지 않은 것으로 본다. 쓰는 지시서를 옮기는 쪽보다 남기는 쪽이 안전하다
    // 지시서를 만든 뒤에 머지된 PR 만 센다. 같은 브랜치 이름을 다시 쓴 새 지시서가 옛 PR 때문에 옮겨지지 않게 한다
    const mergedHas = (b: string, since: number) => {
      const got = jsonResult<unknown>(github().pulls.list({ state: "merged", head: b, limit: 20, fields: "mergedAt" }, { cwd: repo, timeoutMs: RUN_TIMEOUT_MS }))
      if (!got.ok || !Array.isArray(got.data)) return false
      return got.data.some((row) => {
        const at = Date.parse((row as { mergedAt?: unknown } | null)?.mergedAt as string)
        return Number.isFinite(at) && at / 1000 > since
      })
    }
    for (const spec of judged) {
      const listed = listedSpec(spec)
      if (!listed) continue
      const branches = candidateBranches(listed.text, statuses, heads, checkedOut, mergedHas, listed.mtime)
      if (!branches) continue
      if (live.has(realPath(spec))) {
        err(`지시서를 남긴다 ${spec}: 살아 있는 dispatch 가 쓴다`)
        continue
      }
      pending.set(spec, { ...listed, branches })
    }
  }

  // 보드 파일이 없으면 지킬 항목이 없다. 있는데 읽지 못하면 끝나지 않은 항목의 것인지 몰라 폴더와 데이터 파일을 남긴다
  const boardBroken = statuses === null && isFile(board)
  if (boardBroken) err("폴더와 데이터 파일은 남긴다: 보드를 읽지 못했다")
  // 미리보기 폴더를 orch 작업 폴더 안의 다른 이름으로 둘 수 있다. 그 안은 아래의 미리보기 판정만 본다
  const previewRoot = previews === null ? null : realPath(previews)
  const entries: { entry: string; root: string }[] = isDir(orch)
    ? listDir(orch)
        .map((n) => ({ entry: join(orch, n), root: orch }))
        .filter(({ entry }) => isDir(entry) && !RESERVED.has(basename(entry)) && !(previewRoot !== null && inside(previewRoot, realPath(entry))))
    : []
  // 끝나지 않은 보드 항목이 주인인 이름은 보드 파일에 적혀 있지 않아도 남긴다(옛 보드 꼴 등으로 이름 검색이 놓친 경우)
  const liveItems = new Map<string, boolean>()
  const keptByLiveItem = (target: string): boolean => {
    const known = liveItems.get(target)
    if (known !== undefined) return known
    const id = statuses === null ? null : liveItemOf(basename(target), statuses)
    if (id !== null) err(`남긴다 ${join(basename(dirname(target)), basename(target))}: 보드 항목 ${id} 가 아직 끝나지 않았다`)
    liveItems.set(target, id !== null)
    return id !== null
  }
  const keep = keepNames(orch)
  for (const { entry, root } of boardBroken ? [] : entries) {
    // 안의 파일을 고쳐도 폴더 시각은 바뀌지 않아 안쪽까지 본다. 링크로 이은 폴더는 가리키는 폴더를 본다
    if (!isOld(newestMtime(realPath(entry)) / 1000, now, args.folderDays) || referenced(basename(entry), boardText, keep)) continue
    if (keptByLiveItem(entry)) continue
    push(entry, root)
  }

  // 미리보기는 Run 과 상관없이 정기 정리와 같은 판정으로 본다(lib/cleanup/folder-retention.ts 의 previewCandidates, 머리 주석의 「Run 범위」)
  let expired: ExpiredCard[] = []
  if (previews && isDir(previews)) {
    let entries: Approval[] | null = null
    try {
      entries = readApprovals(repo).entries
    } catch (e) {
      err(`미리보기는 남긴다: 승인 파일을 읽지 못했다 (${(e as Error).message.replace(/\s+/g, " ")})`)
    }
    let previewKeep: Set<string> | null = null
    if (entries) {
      try {
        previewKeep = keepNames(previews)
      } catch (e) {
        err(`미리보기는 남긴다: .keep 을 읽지 못했다 (${(e as Error).message.replace(/\s+/g, " ")})`)
      }
    }
    if (entries && previewKeep) {
      // 보드 파일이 없으면 지킬 항목이 없다. 있는데 읽지 못하면 미리보기를 모두 남긴다(만료 카드는 닫는다)
      const previewStatuses = isFile(board) ? statuses : new Map<unknown, unknown>()
      if (previewStatuses === null) err("미리보기는 남긴다: 보드를 읽지 못했다")
      const result = previewCandidates(previews, entries, previewStatuses, previewKeep, {
        now: now * 1000,
        graceMs: PREVIEW_GRACE_MS,
        folderDays: args.folderDays,
        sharedApprovals: approvalsShared(repo),
      })
      for (const { rel, id } of result.live) err(`남긴다 ${join(basename(previews), rel)}: 보드 항목 ${id} 가 아직 끝나지 않았다`)
      found.push(...result.candidates.map(({ path }) => path))
      expired = result.expired
    }
  }

  // from-workers 의 끝난 산출물. 판정은 lib/cleanup/folder-retention.ts 가 소유한다. 정기 정리(steps/state.ts)처럼 그 PR 의 worker 가 살아 있으면 남긴다.
  // 워크트리 목록을 읽지 못하면 pending 은 남긴다
  // 옮기지 않은 지식 파일이 있으면 from-workers/knowledge 를 남긴다(docs/features/knowledge/knowledge-harvest/design.md 「지식 파일 거두기」)
  if (args.run === null) {
    const { keep, warning } = harvestKeep(orch)
    if (warning) err(warning)
    const candidates = handoffCandidates(join(orch, NAMES["from-workers"]), { ...handoffHost(args, repo, now), keep })
    const using = candidates.length ? liveOrQueuedSpecs(repo) : null
    const owned = await ownedPrs(repo, new Set(candidates.flatMap(prsOf)))
    for (const candidate of candidates) {
      const why = liveSpecHold(candidate, using) || livePrHold(candidate, owned)
      if (why) err(`남긴다 ${join(basename(orch), relative(orch, candidate.path))}: ${why}`)
      else push(candidate.path, orch)
    }
  }

  if (isDir(orch) && !boardBroken) {
    for (const file of dataFiles(orch, args.dataExt)) {
      if (!isOld(mtimeSec(file), now, args.dataDays) || keptByLiveItem(file)) continue
      if (previewRoot !== null && inside(realPath(file), previewRoot)) continue
      // 위에서 남기기로 한 폴더 안의 파일과 .keep 에 적은 파일도 남긴다
      const top = relative(orch, file).split(sep)[0]
      if (referenced(top, boardText, keep) || keptByLiveItem(join(orch, top))) continue
      push(file, orch)
    }
  }

  // 다른 후보까지 모두 살핀 뒤 원격을 한 번 읽고, 그동안 보호 상태가 바뀐 지시서는 남긴다.
  await excludeProtected(repo, specsDir, args.run, pending)
  const remote = pending.size ? remoteNames(repo) : null
  if (remote) {
    for (const [spec, before] of pending) {
      if (before.branches.some((b) => remote.has(nfc(b)))) pending.delete(spec)
    }
  }
  const current = remote && pending.size ? specProtection(repo, args.run) : null
  if (current) {
    await excludeProtected(repo, specsDir, args.run, pending)
    const latest = boardStatuses(isFile(board) ? readFileSync(board, "utf8") : "")
    for (const [spec, before] of pending) {
      if (current.live.has(realPath(spec))) continue
      if (before.branches.some((b) => current.heads.has(nfc(b)) || current.checkedOut.has(nfc(b)))) continue
      // 보드에서 항목이 사라지면 머지 여부를 새로 확인해야 하므로 다음 정리까지 남긴다.
      if (boardIdsOf(before.text).some((id) => !latest || latest.get(nfc(id)) !== statuses?.get(nfc(id)))) continue
      const after = listedSpec(spec)
      if (!after || after.text !== before.text || after.mtime !== before.mtime) continue
      finished.push(spec)
      if (args.run !== null) prBodies.set(spec, prBodiesOf(spec, before.text))
    }
  }
  return { targets: dropNested([...found, ...finished]), specs: new Set(finished), live: current?.live ?? null, prBodies, expired }
}

// ---- 진입점 --------------------------------------------------------------------------------------------

function number(value: string, name: string): number {
  const n = value.trim() ? Number(value) : Number.NaN
  if (!Number.isFinite(n)) throw new Usage(`${name} 은 수다: ${value}`)
  return n
}

function parse(argv: string[]): Args | null {
  let values: Record<string, string | boolean | undefined>
  try {
    values = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS, allowPositionals: false }).values as typeof values
  } catch (e) {
    throw new Usage((e as Error).message)
  }
  if (values.help) return null
  const cli = (name: string) => values[name] as string | undefined
  const configFile = cli("config") ?? null
  const given = new Set(
    Object.keys(values)
      .filter((name) => values[name] !== undefined)
      .map((name) => name.replaceAll("-", "_")),
  )
  const config = cleanupSettings(loadConfig(cli("repo") ?? ".", configFile ? { file: configFile } : {}), given)
  const text = (name: string, configured: string | undefined): string | null => cli(name) ?? configured ?? null
  const num = (name: string, configured: number): number => {
    const value = cli(name)
    return value === undefined ? configured : number(value, `--${name}`)
  }
  return {
    notMain: cli("not-main"),
    repo: text("repo", config.repo) ?? ".",
    config: configFile,
    ghHost: text("gh-host", config.gh_host),
    run: text("run", config.run),
    orchDir: text("orch-dir", config.orch_dir),
    // 설정에 null 로 적으면 미리보기 폴더를 보지 않는다. 키가 없으면 기본 폴더다
    previews: cli("previews") ?? (config.previews === null ? OFF : (config.previews ?? null)),
    board: text("board", config.board),
    trash: text("trash", config.trash),
    queueDays: num("queue-days", config.queue_days),
    folderDays: num("folder-days", config.folder_days),
    handoffDays: config.handoff_days,
    dataDays: num("data-days", config.data_days),
    dataExt: new Set(
      (cli("data-ext") ?? config.data_ext)
        .split(",")
        .map((e) => e.trim().toLowerCase().replace(/^\.+/, ""))
        .filter((e) => e),
    ),
    apply: values.apply === true || config.apply,
  }
}

export async function main(argv: string[]): Promise<number> {
  let args: Args | null
  try {
    args = parse(argv)
  } catch (e) {
    if (!(e instanceof Usage || e instanceof ConfigError)) throw e
    err(e instanceof ConfigError ? `handoff-cleanup: ${e.message.replace(/\s+/g, " ")}` : usageError(HANDOFF, `handoff-cleanup: ${e.message}`))
    return 2
  }
  if (args === null) {
    process.stdout.write(`${renderHelp(HANDOFF)}\n`)
    return 0
  }
  if (!(args.config || args.orchDir) && !requireMigrated(args.repo, "handoff-cleanup", "설정 파일을 --config 로 직접 주거나 --orch-dir 로 폴더를 준다")) return 2
  const repo = resolve(args.repo)
  if (args.apply) {
    const mainGuard = guardWrite(repo, "cleanup handoff", args.notMain)
    if (mainGuard.code !== 0) return mainGuard.code
  }
  const mainRoot = mainCheckout(repo)
  const orch = args.orchDir ? realPath(resolve(mainRoot, expandUser(args.orchDir))) : orchDir(repo)
  const previews = args.previews === OFF ? null : args.previews ? realPath(resolve(mainRoot, expandUser(args.previews))) : join(orch, NAMES.previews)
  let board: string
  try {
    board = boardPath(repo, args.board)
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    err(`handoff-cleanup: ${e.message.replace(/\s+/g, " ")}`)
    return 2
  }
  // 옛 형식 보드는 살아 있는 항목을 가리지 못해 작업 파일을 지울 수 있으므로 아무것도 옮기지 않고 멈춘다
  const oldFormat = isFile(board) ? boardFormatProblemOf(readFileSync(board, "utf8")) : null
  if (oldFormat) {
    err(`handoff-cleanup: ${oldFormat}: ${board}`)
    return 1
  }
  const nowMs = Date.now()
  const day = new Date(nowMs)
  const stamp = `${day.getFullYear()}${String(day.getMonth() + 1).padStart(2, "0")}${String(day.getDate()).padStart(2, "0")}`
  // 알릴 때는 받은 꼴 그대로다(옛 명령처럼 상대경로를 절대경로로 바꾸지 않는다). 옮길 때는 cwd 기준으로 푼다
  const shownTrash = args.trash ? normalize(expandUser(args.trash)).replace(/(.)\/+$/, "$1") : join(homedir(), ".Trash", `orch-cleanup-${stamp}`)
  const trash = resolve(shownTrash)
  if (args.ghHost) process.env.GH_HOST = args.ghHost
  if (args.run === null) err("경고: --run 이 없어 저장소 전체를 본다. 다른 세션이 띄운 일의 산출물도 옮길 수 있다. 세션 안에서는 --run 으로 그 Run 만 옮긴다")
  const roots = [orch, previews].filter((r): r is string => Boolean(r))
  // 옛 handoff/ 는 Run 과 상관없이 먼저 옮긴다(lib/cleanup/legacy-handoff.ts). 남긴다 줄은 stderr 다
  if (!args.orchDir || realPath(orch) === realPath(orchDir(repo))) {
    migrateLegacyHandoff(repo, {
      apply: args.apply,
      trash,
      log: (line) => (line.startsWith("옛 handoff 를 남긴다") ? err(line) : out(line)),
      judge: (dir) => handoffCandidates(dir, handoffHost(args, repo, nowMs / 1000)),
      why: (candidate) => reasonText(candidate, args.handoffDays),
    })
  }
  const found = await candidates(args, repo, orch, previews, board, nowMs / 1000)
  // 남긴다 줄은 옛 명령처럼 stderr 로 낸다. PR 본문 줄은 --run 일 때만 온다
  const log = (line: string) => (/^(지시서를|PR 본문을|지시서 첨부를) 남긴다/.test(line) ? err(line) : out(line))
  for (const target of found.targets) {
    // 지시서는 deleteSpecs 한 경로로만 옮긴다. 후보 차례를 지키려고 지시서마다 부른다
    if (found.specs.has(target)) {
      deleteSpecs({ root: orch, specs: [target], prBodies: found.prBodies.get(target) ?? [], live: found.live, mode: { trash }, apply: args.apply, log })
      continue
    }
    // 미리보기 폴더가 orch 작업 폴더 안에 있으면 더 깊은 쪽을 고른다
    const root = roots.filter((r) => target.startsWith(r + sep)).sort((a, b) => b.length - a.length)[0]
    if (root === undefined) {
      err(`정리 대상 폴더(${roots.join(", ")}) 밖이라 건너뛴다: ${target}`)
      continue
    }
    const rel = join(basename(root), relative(root, target))
    if (!args.apply) {
      out(`후보 ${rel}`)
      continue
    }
    const dest = uniqueDest(join(trash, rel))
    mkdirSync(dirname(dest), { recursive: true })
    movePath(target, dest)
    out(`옮김 ${rel}`)
  }
  // 누른 뒤 기한이 지난 카드는 미리보기를 옮긴 뒤 닫는다. 옮기다 실패하면 위에서 멈춰 여기까지 오지 않는다(카드를 닫지 않는다)
  expireApprovals(repo, found.expired, new Set(), args.folderDays, args.apply, out)
  if (args.apply) {
    pruneMoves(repo)
    out(`휴지통 폴더: ${shownTrash}`)
  } else if (found.targets.length > 0) {
    // stdout 은 판정 줄만 내므로 안내는 stderr 다
    err("다음: 후보를 확인하고 같은 명령에 --apply 를 붙이면 휴지통 폴더로 옮긴다")
  }
  return 0
}

// 직접 실행할 때만 돈다. 테스트는 main 을 import 해 부른다
if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (e) {
    err(`handoff-cleanup: ${(e as Error)?.stack ?? String(e)}`)
    process.exitCode = 1
  }
}
