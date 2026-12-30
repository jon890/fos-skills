// 상주 루프가 자기 저장소와 자체 루프가 없는 담당 저장소의 대기를 다시 시도하고 지연과 결과를 알린다.
// 부모가 이전 담당의 종료를 확인하기 전에는 결과 복구와 알림만 한다. 재실행 자식은 선점 후 첫 명령을 틱을 거쳐 부모에게 보낸다.
// 부모가 미전송을 확인하면 자기 선점만 풀고, 접수 여부가 불명확하면 다시 보내지 않는다.
// 두 루프가 모두 없으면 등록한 Run 의 루프가 맥 공용 차례 등록부에서 저장소를 찾아 그 Run 의 대기를 다시 시도한다.
//
// 틱과 겹친 확인은 첫 전송의 결과까지 기다리고 다른 저장소도 더 보지 않는다. 끝 확인은 아래처럼 여러 건을 처리한다.
// 한 틱에 여러 건  띄울 여유(lib/machine/machine-capacity.ts 의 launchBlock)가 있는 동안 맨 앞부터 차례로 띄운다(받은 요청 99). 한 건이 자리를 받으면(선점되거나 끝나면) 증원 간격
//                  (머신 설정 capacity.grow_interval_sec)을 기다린 뒤 여유를 다시 보고 다음 건을 띄운다. 여유가 없거나, 다시 대기로 끝나거나
//                  BATCH_MS 가 지나면 새로 띄우기를 멈춘다. 잠금 경쟁과 증원 간격은 기한 안에서 남은 시간을 기다렸다가 다시 시도한다.
//                  띄운 실행은 모두 끝날 때까지 기다려 결과를 알린다.
// 시작 명의        요청의 Run 에 묶인 코디네이터를 조회한다. 조회가 낡은 핸들로 거절되고 이 저장소의 살아 있는 터미널이 하나면 그 핸들로 한 번 더 조회한다.
//                  그래도 확인하지 못하면 자리를 예약하지 않고 용량만 파악해 LAUNCH-WAIT-READY 를 알린다.
// 거절된 시작      그 코디네이터로 띄우기가 거절되면 LAUNCH-WAIT-READY 에 run-use 와 루프를 다시 띄우는 명령을 적는다. 루프는 스스로 run-use 하지 않는다.
// 시도 기록        여유가 없어 시도하지 못해도 맨 앞 항목의 lastTry 를 고쳐 맥 공용 차례 등록부(lib/machine/launch-turn.ts)에 이 저장소가 차례를 기다림을 알린다.
// 인계 중인 기능    그 기능에 끝나지 않은 맥 사이 인계 기록(준비 표시 포함)이 있으면 띄우지 않고 LAUNCH-WAIT-HANDOFF 로 끝낸다(lib/distribution/handoff-hold.ts).
// 클라우드 먼저    표시한 항목(lib/cloud/dispatch.ts)은 맥의 자리와 상관없이 맥 재시도보다 먼저 클라우드에서 시작한다. 시작하지 못한 항목은 같은 틱의 맥 재시도가 띄운다.
//                  아직 클라우드에서 시도하지 않은 항목(cloudFirst)은 맥 재시도가 건너뛴다. 클라우드 시작이 예외로 끝나도 나머지 항목의 맥 재시도는 한다.
// 클라우드에서만    cloudOnly 항목은 맥 재시도가 보지 않는다. 기다려도 풀리지 않거나 시작을 되풀이해 실패한 항목은 클라우드 시작이 결과를 붙이고, 같은 틱에 한 번 알린 뒤 뺀다.
//                  클라우드에서 시작해 볼 루프를 찾지 못한 담당 저장소에서는 이유를 적고 남긴다.
//                  기다리는 동안 지시서를 고쳤을 수 있어 틱의 처음과 맥 재시도 직전에 표시를 지시서의 현재 값으로 맞춘다. 지시서를 읽지 못하면 표시를 그대로 둔다.
//                  읽지 못한 채 남은 항목은 LAUNCH-WAIT-SPEC 으로 한 번만 알리고(cloudSpecLost), 다시 읽힌 뒤 또 잃으면 다시 알린다. 그동안 30분 알림은 보내지 않는다.
// 30분 알림        LAUNCH-WAIT-LONG 둘째 줄에 막는 것을 적는다. 다른 저장소의 차례에 양보했던 경우 지금도 막는 요청이 있는지 다시 본다.
// 실패 알림        LAUNCH-WAIT-FAILED 는 거부 이유 줄(`거부: `, `REFUSED `, `...-REFUSED `)을 맨 앞에 두고 출력 끝을 그 뒤에 붙인다.
//                  거부 이유 줄이 없으면 오류 줄(ERROR_LINE)을 맨 앞에 둔다. 경고 줄로 끝나는 출력의 끝만 보이면 원인이 묻힌다.
//                  전체 출력은 <상태 폴더>/resume/launch-fail-<대기 id>/output.log 에 남기고 알림 끝에 그 경로를 적는다. 비밀값 꼴은 알림과 파일 모두에서 가린다.
//                  resume/ 아래에 두는 것은 끝난 dispatch 의 폴더를 지우는 정리(cleanup/steps/finished-state.ts, cleanup.state_days)가 잠금 없는 이 폴더도 함께 지우기 때문이다.
// 판정 줄 없는 끝  실행이 LAUNCHED 같은 판정 줄 없이 끝났어도 worker-start 를 부르기 직전의 표지(START_CALL)가 있으면 이미 떴을 수 있다.
//                  표지의 워크트리에 살아 있는 dispatch 가 Run 의 worker 목록에 있으면 LAUNCH-WAIT-STARTED 로 알리고, 띄운 기록과 영구 이력
//                  (lib/launch/launched.ts, lib/launch/launch-history.ts)을 따로 보아 빠진 것을 그 행으로 남긴다. 끊긴 원인은 모르므로 종료 코드와 신호를 함께 적는다.
//                  dispatch 가 없거나 목록을 읽지 못하면, 거부 이유 줄이나 worker-start 실패 줄(START-FAIL)이 있을 때만 실패이고 없으면 LAUNCH-WAIT-UNKNOWN 이다.
//                  표지가 없으면 worker-start 전에 멈춘 것이라 지금처럼 실패다. 보드 항목 연결은 하지 않는다.
// 다시 시도        worker-start 를 부르기 전에 띄우기가 LAUNCH-RETRY 줄로 잠깐의 문제라고 알린 실패는 빼지 않고 다음 시각(retry)을 적는다(lib/launch/launch-retry.ts).
//                  그때까지 이 항목을 건너뛰고 뒤의 항목을 띄운다. 다시 시도할 때마다 알리지 않고, 횟수를 다 쓰면 LAUNCH-WAIT-FAILED 로 한 번 알리고 뺀다.
//                  cloudOnly 항목은 여기 들지 않고 클라우드 시작의 재시도 규칙을 따른다.
// 붙잡은 항목      같은 지시서의 후속 지시가 갔는지 모르는 항목(held)은 건너뛴다. 준비하는 사이 붙잡힌 항목도 다시 시도할 때를 잡지 않고 남긴다. 30분 알림은 이유와 확인할 명령을 보인다.
// 열린 PR 상한     설정 pipeline.max_open_prs 에 걸린 새 작업은 prHold 를 적고 건너뛴다. 틱의 처음과 맥에서 띄울 때마다 표시를 다시 맞춰, 줄면 등록한 순서로 띄운다.
//                  메인 저장소는 이번 틱이 이미 읽은 열린 PR 을 쓰고, 담당 저장소는 열린 PR 공유 목록의 캐시를 읽는다. 다시 부른 실행이 상한에 걸리면 그 항목은 이번 틱에 다시 보지 않는다.
// 실행 설정        LAUNCH-WAIT-STARTED 는 「실제 실행: agent= model= effort=」 줄을 함께 보낸다. 값을 확인하지 못하면 「모름」 이다.
// 알림 방식        LAUNCH-WAIT-LONG 과 LAUNCH-WAIT-STARTED 는 DIGEST 로 모으고(lib/coordinator/notice-digest.ts), 실패와 결과 모름은 바로 보낸다.
// 클라우드         중단된 클라우드 시작을 맥 재시도보다 먼저 복구하고, 표시한 항목도 맥 재시도보다 먼저 시작한다(lib/cloud/dispatch.ts). 정리를 기다려 미룬
//                  표시한 항목(cloudPending)은 맥이 막혀 있어도 다시 띄워 본다.
// 담당 저장소      자기 루프가 돌면 그 루프가 맡는다. 클라우드 표시한 항목의 시작은 맡은 메인(lib/cloud/gate.ts 의 cloudKeeper) 하나의 루프가 한다.
//                  그 저장소의 GitHub 연결 실패는 그 호스트에만 표시해(withRepoGithub) 메인 저장소의 단계를 막지 않는다.
//                  같은 저장소를 맡은 다른 메인의 루프는 표시를 지우지 않고 맥의 차례만 다시 시도한다. 맡은 메인이 바뀌는 사이에는 그 저장소의 재시도 잠금이 한 루프만 시작하게 한다.
//                  맡은 메인을 찾지 못하면(ORCH_DIR 을 쓰는 루프는 기본 자리에 등록이 없다) 표시를 지워 맥에서 띄운다. 시작한 세션은 cloud-covered.ts 가 추적한다.
import { constants } from "node:os"
import { dirname, isAbsolute } from "node:path"
import { fileURLToPath } from "node:url"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { findSecret, SECRET_PATTERNS } from "../../core/knowledge-secrets.ts"
import { needsRecovery, recoverClouds, replayLock, startCloudWaits, type CloudDeps } from "../../lib/cloud/dispatch.ts"
import type { OpenPrs } from "../../core/open-pr-limit.ts"
import { atDefaultRoot, cloudEnabled, cloudKeeper, prBaseOf } from "../../lib/cloud/gate.ts"
import { unfinishedClouds } from "../../lib/cloud/records.ts"
import { syncWorkPlaces } from "../../lib/cloud/work-place.ts"
import { specMeta } from "../../lib/spec/spec-frontmatter.ts"
import { launchSkipsPr } from "../../lib/spec/completion.ts"
import { defaultBase, git, mainCheckout } from "../../lib/git.ts"
import { remoteHost } from "../../lib/github/gh-call.ts"
import { ghHostTicks } from "../../lib/github/gh-tick.ts"
import { handoffHold } from "../../lib/distribution/handoff-hold.ts"
import { lastLaunchOfTask, latestTerminal, launchForRetry, launchHistory, recordHistory } from "../../lib/launch/launch-history.ts"
import {
  editLaunchWaits,
  folderBlocks,
  launchClaimActive,
  launchWaitRoot,
  heldText,
  launchWaits,
  newLocalLaunch,
  newWorkOfSpec,
  nextLaunchWait,
  openPrGate,
  refreshLaunchTurn,
  turnRepo,
  releaseCloudFirst,
  REPLAY_FROM,
  REPLAY_ID,
  REPLAY_RUN,
  REPLAY_SKIP,
  START_CALL,
  START_FENCED,
  WAIT_NOTICE_MS,
  onlyWait,
  syncCloudOnly,
  syncOpenPrHold,
  type LaunchWait,
  type OpenPrGate,
} from "../../lib/launch/launch-queue.ts"
import { LAUNCH_RETRY, limitWaiting, nextRetry, readRetry, retryText, retryWaiting } from "../../lib/launch/launch-retry.ts"
import { checkPostponed, type LookupRound, reconcileWaitingAssignments, recoverAssignment } from "../../lib/launch/work-assignment.ts"
import type { Launch } from "../../lib/launch/launched-workers.schema.ts"
import { launchesAt, readLaunch, recordLaunch } from "../../lib/launch/launched.ts"
import { describeWaiter, earlierWaiter, TURN_BUSY_MS, waitingRepositories } from "../../lib/machine/launch-turn.ts"
import { waitingForFolder } from "../../lib/layout/folder-wait.ts"
import { launchBlock, observe, reserveWorker } from "../../lib/machine/machine-capacity.ts"
import { growIntervalSec } from "../../lib/machine/machine-config.ts"
import { workSplit } from "../../lib/machine/work-mode.ts"
import { runAsync, scriptCommand, type RunResult } from "../../lib/proc.ts"
import { checkingSingle, singleStarted, CHANNEL, listen, sendUp, NotSent, RETRY_TIMEOUT_MS, UNSENT, UNCERTAIN, type Ticket } from "../../lib/launch/start-channel.ts"
import { ownsQueueLock, acquireQueueLock, releaseLeftLocks, releaseQueueLock } from "../../lib/queue/queue-lock.ts"
import { LIVE_WORKER } from "../../lib/worker/worker-state.ts"
import { LIVE_DISPATCH, workerFor, workerRows } from "../../lib/worker/workers.ts"
import { DIGEST_KINDS } from "../../lib/coordinator/notice-digest.ts"
import { coveredRepos, launchLoopRuns, otherLaunchLoop, runCoordinators } from "../../lib/coordinator/main-coordinator.ts"
import { repoName } from "../../lib/coordinator/requests.ts"
import { readRunEntries } from "../../lib/coordinator/loop.ts"
import { deliverNotice, notifyRun } from "../../lib/coordinator/run-notice.ts"
import { real } from "../../lib/fs.ts"
import { shQuote } from "../../lib/py.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { replacementHandle, senderRejectedText } from "../../lib/terminal-rebind.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reportHold } from "../launch-owner.ts"
import { log, oneLine } from "./shared.ts"
import { folderDoubt, followsMove, visitOther } from "../../lib/folder-place.ts"

const workerScripts = {
  launch: fileURLToPath(new URL("../../worker/launch-worker.ts", import.meta.url)),
  resume: fileURLToPath(new URL("../../worker/resume-worker.ts", import.meta.url)),
}

// 한 틱에서 새로 띄우기를 시작하는 시간. 지나면 남은 항목은 다음 틱에 띄운다
const BATCH_MS = 5 * 60_000
// 띄운 실행이 자리를 받았는지(선점했는지) 대기 목록을 다시 읽는 간격
const CLAIM_POLL_MS = 500
// 실패 알림 본문의 한도. 거부 이유 줄을 먼저 넣고 남은 자리에 출력 끝을 넣는다
const FAILURE_TEXT_MAX = 4000
const REASON_LINE = /^(?:거부: |REFUSED |[A-Z]+(?:-[A-Z]+)*-REFUSED )/

// 거부 이유 줄이 없을 때 앞에 둘 줄. 이미 떴는지 정하는 판정(probeStarted)에는 쓰지 않는다
const ERROR_LINE = /error:|"code"\s*:|^\s*code\s*:|^(?:START-FAIL|RESUME-FAIL)(?:\s|$)/i
const SECRET_LINE = "(비밀값이 감지되어 이 줄을 가렸다)"
const SECRET_OUTPUT = "(비밀값이 감지되어 출력을 가렸다)"
// SSH 주소의 `git@호스트`. 이메일 꼴에 걸리지만 비밀값이 아니다. 가리면 `git@github.com: Permission denied` 같은 실패 원인이 사라진다
const GIT_HOST = /(?<=^|[\s'"]|ssh:\/\/)git@(?=[A-Za-z0-9-]+\.)/gm
const hasSecret = (text: string) => findSecret(text.replace(GIT_HOST, "")) !== null
const PRIVATE_KEY = SECRET_PATTERNS.filter((row) => row.name === "private-key")

// 비밀값 꼴이 든 줄을 가린 전체 출력. 꼴 찾기는 값의 범위를 알려 주지 않아 줄째 가린다.
// 개인 키와, 줄을 이어야 걸리는 꼴(낱말과 값이 다른 줄)은 어디까지가 값인지 몰라 전체를 가린다
// 대기열만 읽는 LAUNCH-RETRY 줄은 뺀다
function maskedOutput(result: RunResult): string {
  return maskText(
    [result.stdout.trim(), result.stderr.trim()]
      .filter(Boolean)
      .join("\n")
      .split("\n")
      .filter((line) => !line.startsWith(`${LAUNCH_RETRY} `))
      .join("\n"),
  )
}

function maskText(text: string): string {
  if (PRIVATE_KEY.some(({ pattern }) => pattern.test(text))) return SECRET_OUTPUT
  const masked = text
    .split("\n")
    .map((line) => (hasSecret(line) ? SECRET_LINE : line))
    .join("\n")
  return hasSecret(masked) ? SECRET_OUTPUT : masked
}

// 띄우기 실패 알림 본문. 거부 이유 줄이나 오류 줄을 맨 앞에, saved(전체 출력의 자리를 적은 줄)를 맨 끝에 둔다
export function failureText(result: RunResult, saved = ""): string {
  const output = maskedOutput(result)
  if (!output) return `종료 코드 ${result.code}`
  const end = saved ? `\n\n${saved}` : ""
  const max = FAILURE_TEXT_MAX - end.length
  const lines = output.split("\n")
  const refused = lines.filter((line) => REASON_LINE.test(line))
  // receipt 를 통째로 담은 오류 줄은 한도를 넘을 수 있다. 출력 끝의 NEXT 와 이어 띄우기 명령이 빠지지 않게 절반까지만 쓴다
  const reasons = refused.length
    ? refused.join("\n").slice(0, max)
    : lines
        .filter((line) => ERROR_LINE.test(line))
        .join("\n")
        .slice(0, max / 2)
  if (!reasons || reasons === output) return output.slice(-max) + end
  const room = max - reasons.length - 2
  return (room > 0 ? `${reasons}\n\n${output.slice(-room)}` : reasons) + end
}

// 실패한 실행의 전체 출력을 남기고 알림에 적을 줄을 낸다. 남기지 못해도 알림은 보낸다
function saveOutput(repo: string, id: string, result: RunResult): string {
  const output = maskedOutput(result)
  if (!output) return ""
  const file = stateFile(repo, "resume", `launch-fail-${id}`, "output.log")
  try {
    file.write((path) => {
      mkdirSync(dirname(path), { recursive: true })
      writeFileAtomic(path, `${output}\n`, { mode: 0o600 })
    })
    return `전체 출력: ${String(file)}`
  } catch (error) {
    return `전체 출력을 파일로 남기지 못했다: ${oneLine((error as Error).message)}`
  }
}

// 종료 코드를 사람이 읽는 말로 적는다. 128 보다 크면 셸 규칙(128 + 신호 번호)대로 신호 이름을 함께 적는다(lib/proc.ts 의 signalCode)
export function exitText(result: RunResult): string {
  if (result.timedOut) return `종료 코드 ${result.code}(시간 초과로 끝냄)`
  const signal = exitSignal(result.code)
  return signal ? `종료 코드 ${result.code}(신호 ${signal})` : `종료 코드 ${result.code}`
}

function exitSignal(code: number): string | null {
  if (code <= 128) return null
  return Object.entries(constants.signals).find(([, number]) => number === code - 128)?.[0] ?? null
}

// 판정 줄 없이 끝난 실행이 worker-start 를 부르기 직전에 남긴 워크트리. 표지가 없으면 null
export function startCallWorktree(result: RunResult): string | null {
  const prefix = `${START_CALL} `
  const line = result.stderr
    .split("\n")
    .filter((entry) => entry.startsWith(prefix))
    .at(-1)
  return line ? line.slice(prefix.length).trim() || null : null
}

type Rows = ReturnType<typeof workerRows>
type Json = Record<string, unknown>
const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null)

// 판정 줄 없이 끝났지만 worker-start 까지 간 실행의 결과를 worker 목록으로 정한다(머리 주석의 「판정 줄 없는 끝」)
async function probeStarted(repo: string, run: string, row: LaunchWait, result: RunResult, worktree: string, rows: Rows, failure: () => string): Promise<{ kind: string; text: string } | null> {
  const exit = exitText(result)
  // worker-start 가 실패를 답한 실행(START-FAIL)은 끊긴 것이 아니다. 거부 줄과 같이 dispatch 가 없으면 실패다
  const refused = `${result.stdout}\n${result.stderr}`.split("\n").some((line) => REASON_LINE.test(line) || line.startsWith("START-FAIL "))
  if (!rows.ok) {
    return refused
      ? null
      : {
          kind: "LAUNCH-WAIT-UNKNOWN",
          text: `실행이 판정 줄 없이 끝났다(${exit}). worker 목록을 읽지 못해(${rows.error}) ${worktree} 에 떴는지 모른다. worker 목록에서 시작 여부를 확인한다.\n\n${failure()}`,
        }
  }
  const found = workerFor(rows.rows, worktree)
  if (!found || !LIVE_DISPATCH.has(String(found.dispatchStatus)) || !text(found.dispatchId)) {
    return refused
      ? null
      : {
          kind: "LAUNCH-WAIT-UNKNOWN",
          text: `실행이 판정 줄 없이 끝났다(${exit}). ${worktree} 에 살아 있는 dispatch 가 아직 없다. 늦게 뜰 수 있으니 worker 목록에서 확인한 뒤 다시 띄운다.\n\n${failure()}`,
        }
  }
  const dispatch = text(found.dispatchId) as string
  const recorded = await recordFound(repo, run, row, found, worktree, result)
  return {
    kind: "LAUNCH-WAIT-STARTED",
    text:
      `LAUNCHED ${dispatch} ${text(found.agentTerminalHandle) ?? "-"} ${worktree}\n` +
      `${runSettings(repo, dispatch, result.stdout)}\n` +
      `실행은 판정 줄 없이 끝났지만(${exit}) 이 워크트리에 살아 있는 dispatch 가 있다. 다시 띄우지 않는다. ` +
      `${recorded}. 보드 항목 연결은 하지 않았으니 orch board list 로 확인한다`,
  }
}

// 알림에 넣는 실제 실행 설정. 실행이 낸 LAUNCH-EFFECTIVE 를 먼저 보고 빠진 값은 띄운 기록에서 채운다. 둘 다 없으면 모른다고 적는다
function runSettings(repo: string, dispatch: string, stdout: string): string {
  const prefix = "LAUNCH-EFFECTIVE "
  let effective: Json = {}
  let recorded: Json = {}
  try {
    const line = stdout.split("\n").find((entry) => entry.startsWith(prefix))
    const parsed: unknown = line ? JSON.parse(line.slice(prefix.length)) : null
    if (parsed && typeof parsed === "object") effective = parsed as Json
  } catch {
    // `LAUNCH-EFFECTIVE -` 는 값이 없다는 뜻이다
  }
  try {
    recorded = { ...readLaunch(repo, dispatch) }
  } catch {
    // 기록을 못 읽어도 알림은 보낸다
  }
  const values = (["agent", "model", "effort"] as const).map((name) => `${name}=${text(effective[name]) ?? text(recorded[name]) ?? "모름"}`)
  return `실제 실행: ${values.join(" ")}`
}

// 대기 항목 인자에 --no-pr 이 있는가. -- 뒤 전달 인자는 보지 않고, 고유 접두(lib/args.ts 가 받는 줄임)도 같은 옵션이다
export function noPrArg(args: string[]): boolean {
  const split = args.includes("--") ? args.indexOf("--") : args.length
  return args.slice(0, split).some((word) => word.length > "--no-".length && "--no-pr".startsWith(word))
}

// 대기 항목 인자에서 launch-worker 옵션 하나의 값. -- 뒤 전달 인자는 보지 않고, 줄임(shortest 까지)과 마지막 값 우선은 launch-worker 와 같다
function launchArg(args: string[], name: string, shortest: string): string | undefined {
  const split = args.includes("--") ? args.indexOf("--") : args.length
  const own = args.slice(0, split)
  const at = own.findLastIndex((word) => word.startsWith(shortest) && name.startsWith(word.split("=")[0]))
  if (at < 0) return undefined
  return (own[at].includes("=") ? own[at].slice(own[at].indexOf("=") + 1) : own[at + 1]) || undefined
}

// 대기 항목 인자의 --base 값. 띄운 기록과 같게 origin/ 을 뗀다
export function baseArg(args: string[]): string | undefined {
  return launchArg(args, "--base", "--b")?.replace(/^origin\//, "") || undefined
}

// 이 요청이 이어 쓴다고 가리킨 앞 기록. launch-worker 의 priorSelection 과 같이 --terminal(-- 뒤), --task 와 --retry-of, --continued-from 순이다.
// 같은 경로에 남은 다른 기록은 지운 워크트리의 것일 수 있어 보지 않는다. 다시 띄우기는 launch-worker 가 이미 Task 를 확인한 뒤 시작했다
function priorLaunch(repo: string, row: LaunchWait, worktree: string): Launch | null {
  if (row.command === "resume") return row.resumeDispatch ? readLaunch(repo, row.resumeDispatch) : null
  const passed = row.args.includes("--") ? row.args.slice(row.args.indexOf("--") + 1) : []
  const terminal = passed.includes("--terminal") ? passed[passed.indexOf("--terminal") + 1] : undefined
  const task = launchArg(row.args, "--task", "--t")
  const retryOf = launchArg(row.args, "--retry-of", "--ret")
  const continued = launchArg(row.args, "--continued-from", "--c")
  return (
    (terminal
      ? (latestTerminal(repo, terminal) ??
        launchesAt(repo, worktree)
          .filter((launch) => launch.terminal === terminal)
          .at(-1))
      : null) ??
    (task ? (retryOf ? launchForRetry(repo, retryOf, task, () => true) : lastLaunchOfTask(repo, task)) : null) ??
    (continued ? readLaunch(repo, continued) : null)
  )
}

// 띄운 기록에 적을 기준 브랜치. launch-worker 와 같은 순서다. --base 다음에 새 워크트리는 지시서의 pr_base, 이어 쓰는 워크트리는 앞 기록을 먼저 본다.
// 기본 브랜치를 적은 pr_base 는 적지 않은 것과 같다. 갈라진 커밋(base_commit)은 recordLaunch 가 이 값으로 구한다
function foundBase(repo: string, row: LaunchWait, worktree: string): string | undefined {
  const given = baseArg(row.args)
  if (given) return given
  const meta = specMeta(row.spec)
  const own = meta && prBaseOf(meta)
  const start = own && own !== (defaultBase(repo) ?? "main") ? own : undefined
  const prior = priorLaunch(repo, row, worktree)?.base
  const created = row.command === "launch" && !launchArg(row.args, "--worktree", "--wo") && !launchArg(row.args, "--task", "--t")
  return created ? start || prior : prior || start
}

function specText(spec: string | null): string {
  if (!spec) return ""
  try {
    return readFileSync(spec, "utf8")
  } catch {
    return ""
  }
}

// 찾은 dispatch 의 띄운 기록과 영구 이력을 따로 확인해 빠진 것만 남긴다. 기록에 실패해도 시작됨 알림은 보낸다.
// launch-worker 는 worker-start 가 실패를 돌려줘도 dispatch 가 있으면 띄운 기록만 쓰고 이력은 쓰지 않는다. 기록이 있다고 이력까지 건너뛰면
// 완료 감시가 띄운 시각을 몰라 머지된 PR 의 완료 보고를 DONE-SUSPECT 로 알렸다(2026-12-07 nhncloud-cli)
async function recordFound(repo: string, run: string, row: LaunchWait, found: Json, worktree: string, result: RunResult): Promise<string> {
  const dispatch = text(found.dispatchId) as string
  try {
    const recorded = readLaunch(repo, dispatch)
    const inHistory = launchHistory(repo).some((entry) => entry.dispatch === dispatch)
    if (recorded && inHistory) return "띄우기 기록은 이미 있다"
    const head = git(worktree, ["symbolic-ref", "--short", "HEAD"])
    const base = recorded ? undefined : foundBase(repo, row, worktree)
    const launch = recorded ?? {
      // 정상 띄우기와 같은 판정으로 PR 없는 작업을 남긴다. 빠지면 완료 감시가 그 완료 보고를 PR 작업으로 보고 되돌린다
      ...(launchSkipsPr(noPrArg(row.args), specText(row.spec)) ? { completion: "none" as const } : {}),
      opens_pr: newWorkOfSpec(specText(row.spec), noPrArg(row.args)) === "pr",
      ...(row.openPrAck === undefined ? {} : { open_pr_ack: row.openPrAck }),
      ...(base ? { base } : {}),
      dispatch,
      task: text(found.taskId),
      terminal: text(found.agentTerminalHandle),
      worktree,
      run: text(found.runId) ?? run,
      spec: row.spec,
      branch: head.code === 0 ? head.stdout.trim() || null : null,
    }
    const at = new Date().toISOString()
    let workId: string | undefined
    try {
      // Orca 는 일하는 worker 의 dispatch 를 dispatched 로 둘 수 있다. worker 상태는 worker-state.ts 와 같이 working 과 ready 를 돌고 있는 것으로 본다
      if (found.dispatchStatus === "running" || LIVE_WORKER.has(String(found.workerState)))
        workId = await recoverAssignment(repo, {
          spec: launch.spec ?? null,
          branch: launch.branch ?? null,
          worktree,
          task: launch.task ?? null,
          dispatch,
          at,
        })
    } catch (error) {
      process.stderr.write(`launch-queue: 최초 배정 복구 실패: ${oneLine(error)}\n`)
    }
    if (workId || !recorded) recordLaunch(repo, { ...launch, ...(workId ? { work_id: workId } : {}) })
    if (!inHistory)
      recordHistory(repo, {
        ...launch,
        ...(workId ? { work_id: workId } : {}),
        at,
        title: null,
        row: null,
        retry_of: null,
        interrupted: { code: result.code, signal: exitSignal(result.code), timed_out: result.timedOut },
      })
    return recorded ? "띄운 기록은 있어 빠진 영구 이력만 종료 코드와 함께 남겼다" : "띄우기 기록에 종료 코드와 함께 남겼다"
  } catch (e) {
    return `띄우기 기록을 남기지 못했다(${oneLine(e)})`
  }
}

const unknownOutcome = {
  kind: "LAUNCH-WAIT-UNKNOWN",
  text: "앞 실행의 결과를 받지 못했다. worker 목록에서 시작 여부를 확인한다.",
}

type ReplayAttempt = { pid?: number; claim?: LaunchWait; unsent?: boolean }

function replay(row: LaunchWait, run: string, from: string, skip: ReadonlySet<string>, ticket: Ticket | undefined, owns: (pid: number) => boolean, attempt: ReplayAttempt) {
  return runAsync(scriptCommand(workerScripts[row.command], row.args), {
    cwd: row.cwd,
    env: {
      [REPLAY_ID]: row.id,
      [CHANNEL]: ticket && JSON.stringify(ticket),
      [REPLAY_RUN]: run,
      [REPLAY_FROM]: from,
      [REPLAY_SKIP]: [...skip].join(","),
      ORCH_OUTPUT: "short",
    },
    spawned: (pid) => {
      attempt.pid = pid
    },
    ipc: ticket
      ? (child) => {
          let open = true
          listen(
            child,
            async (request) => {
              const valid = open && child.pid && owns(child.pid) && request.id === row.id && request.tick === ticket.tick && request.command.kind === (row.command === "resume" ? "terminal" : "worker")
              const answer = valid ? await sendUp({ ...request, ...ticket }) : "unsent"
              attempt.unsent = answer === "unsent"
              if (attempt.unsent) process.env.ORCH_START_HOLD = "1"
              return answer
            },
            () => {
              open = false
            },
          )
        }
      : undefined,
    timeoutMs: RETRY_TIMEOUT_MS,
    group: true,
  })
}

function runArgument(args: string[]): string | undefined {
  for (const [index, arg] of args.entries()) {
    if (arg === "--") break
    if (/^--run?$/.test(arg)) return args[index + 1]
    const assigned = /^--run?=(.+)$/.exec(arg)?.[1]
    if (assigned) return assigned
  }
}

function registeredBy(repo: string, row: LaunchWait): string | undefined {
  // 이미 저장된 대기 항목에는 run 칸이 없을 수 있다.
  return row.run || runArgument(row.args) || (row.resumeDispatch && readLaunch(repo, row.resumeDispatch)?.run) || undefined
}

// 예전 Run 인자는 제거하고 워커에게 넘기는 -- 뒤의 인자는 그대로 둔다
function transferRun(row: LaunchWait, run: string): void {
  const args: string[] = []
  for (let i = 0; i < row.args.length; i++) {
    const arg = row.args[i]
    if (arg === "--") {
      args.push(...row.args.slice(i))
      break
    }
    if (/^--run?$/.test(arg)) i++
    else if (!/^--run?=/.test(arg)) args.push(arg)
  }
  row.args = [`--run=${run}`, ...args]
  row.run = run
  row.notifiedAt = null
}

// 알림을 받을 Run. 기다리는 동안 다른 Run 이 메인을 넘겨받아 등록에서 빠졌으면 옛 Run 에는 읽을 코디네이터가 없어 지금 메인으로 보낸다.
// runs 는 이 루프에 등록된 Run 이다. 클라우드 작업 알림(cloud-notices.ts)도 이 함수를 쓴다. 띄우기의 명의(targetOf)는 바꾸지 않는다
export function noticeRun<P extends string | null>(run: string | null, runs: readonly { run: string | null }[], primary: P): string | P {
  return run !== null && runs.some((entry) => entry.run === run) ? run : primary
}

function manualCommand(row: LaunchWait, target: string): string {
  const run = runArgument(row.args) ? [] : ["--run", target]
  const command = ["orch", "worker", row.command, ...run, ...row.args].map(shQuote).join(" ")
  return `cd ${shQuote(row.cwd)} && ${command}`
}

export function coordinatorFor(run: string): string | undefined {
  const read = (from?: string) => runCoordinators(3_000, from)
  let coordinators = read()
  if (typeof coordinators === "string" && senderRejectedText(coordinators)) {
    const handle = replacementHandle(process.cwd())
    if (handle) coordinators = read(handle)
  }
  return typeof coordinators === "string" ? undefined : coordinators.get(run)
}

type Attempt = "started" | "failed" | "queued"

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// 30분 알림의 둘째 줄. 같은 저장소의 앞 요청이 먼저면 그것을, 아니면 마지막으로 뜨지 못한 이유를 적는다
function lastBlocker(repo: string, row: LaunchWait, now: number): string | undefined {
  if (row.lastTry?.cause !== "turn") return row.lastTry?.reason
  const ahead = earlierWaiter({ repo: turnRepo(repo, row, now), registeredAt: row.registeredAt }, now)
  return ahead ? describeWaiter(ahead) : undefined
}

function blocker(repo: string, row: LaunchWait, rows: LaunchWait[], now: number): string {
  if (row.held) return `막는 것: ${heldText(repo, row)}${row.prHold === undefined ? "" : `. 열린 PR 상한에도 걸려 있다: ${row.prHold}`}`
  if (row.prHold !== undefined) return `막는 것: ${row.prHold}. 열린 PR 이 줄면 등록한 순서로 띄운다`
  const cloud = row.cloudReturned ? `. 맥에서만 띄움: ${row.cloudReturned}` : row.cloudBlocked ? `. 클라우드에서도 시작하지 못함: ${row.cloudBlocked}` : ""
  if (row.cloudOnly) return `막는 것: 클라우드에서만 시작하는 작업이다. ${row.cloudBlocked ?? "상주 루프가 아직 클라우드에서 시작해 보지 않았다"}`
  if (row.cloudFirst) return "막는 것: 상주 루프가 아직 클라우드에서 시작해 보지 않았다"
  // 한도 거절은 lastTry 에도 같은 이유를 적는다. 이유가 다르면 그 뒤에 다른 일로 막힌 것이라 한도가 막는 것이 아니다
  const passed = limitWaiting(row) && row.lastTry !== undefined && row.lastTry.reason !== row.retry?.reason
  const waiting = row.retry && !passed ? `막는 것: ${retryText(row.retry)}${cloud}` : null
  if (waiting && retryWaiting(row, now)) return waiting
  const ahead = nextLaunchWait(rows, now)
  if (ahead && ahead.id !== row.id) {
    const reason = lastBlocker(repo, ahead, now)
    return `막는 것: 이 저장소에 먼저 등록한 요청 ${ahead.id}${reason ? `(마지막 이유: ${reason})` : ""}${cloud}`
  }
  // 다시 확인할 시각이 지났지만 아직 시도하지 않은 항목은 원래 초기화 시각을 보인다
  if (waiting && limitWaiting(row)) return waiting
  const reason = lastBlocker(repo, row, now)
  return (reason ? `막는 것: ${reason}` : row.lastTry ? "막는 것: 앞서 양보한 차례가 풀렸다. 다음 시도에서 자리를 다시 확인한다" : "막는 것: 루프가 아직 이 요청을 시도하지 않았다") + cloud
}

// 표시한 작업이 맥에서 시작했을 때 알림에 더하는 이유
function cloudReason(row: LaunchWait): string {
  const reason = row.cloudReturned ?? row.cloudBlocked
  return reason ? `\n클라우드에서 시작하지 못해 맥에서 띄웠다: ${reason}` : ""
}

export async function retryLaunchWaits(
  repo: string,
  run: string,
  deps: {
    replay?: typeof replay
    coordinator?: typeof coordinatorFor
    capacity?: typeof reserveWorker
    observe?: typeof observe
    notify?: typeof notifyRun
    now?: () => number
    sleep?: (ms: number) => Promise<void>
    workers?: (run: string) => Rows
    // false 면 클라우드 세션을 시작하지 않고 클라우드를 기다리던 항목을 맥으로 넘긴다. "leave" 면 다른 루프가 시작할 항목이라 그대로 둔다
    cloud?: CloudDeps | false | "leave"
    // 이 루프에 등록된 Run. 주지 않으면 알림을 요청한 Run 에 그대로 보낸다
    runs?: readonly { run: string | null }[]
    noticeOwner?: WaitLocation
    // 등록한 Run 의 루프가 대신 볼 때는 그 루프에 등록된 Run 의 항목만 재시도하고 알린다
    accepts?: (row: LaunchWait) => boolean
    // 담당 목록 밖에서 다른 루프도 맡지 않은 요청은 뒤 요청의 차례를 막지 않는다
    skip?: ReadonlySet<string>
    // 넘겨받을 항목은 재시도 잠금을 쥔 뒤 대기 목록에서 다시 확인한다
    transfer?: ReadonlyMap<string, string>
    unownedNotice?: ReadonlyMap<string, "origin" | "unassigned">
    origin?: WaitLocation
    // 이번 틱이 이미 읽은 열린 내 PR. 읽지 못했으면 null 이고, 주지 않으면 공유 목록의 캐시를 읽는다
    openPrs?: OpenPrs | null
    // 이번 틱의 조회. 다른 Run 이나 저장소를 정리하다 시간을 넘겼으면 끊긴 실행의 확인을 미룬다
    lookups?: LookupRound
  } = {},
): Promise<void> {
  try {
    await reconcileWaitingAssignments(repo, run, deps.workers ?? workerRows, deps.lookups)
  } catch (error) {
    log(`WORK-ASSIGNMENT-RECOVERY-FAIL ${oneLine(error)}`)
  }
  const clock = deps.now ?? Date.now
  const accepts = deps.accepts ?? (() => true)
  const skip = new Set(deps.skip)
  const unownedNotice = new Map(deps.unownedNotice)
  // 틱마다 등록부의 시각을 갱신해 이 루프가 살아 있음을 알린다. 비었으면 지운다
  let waits = refreshLaunchTurn(repo, clock())
  if (waits.length === 0 && !needsRecovery(repo)) return
  const lock = replayLock(repo)
  const held = acquireQueueLock(lock)
  if (!held) return
  const now = clock()
  const deadline = now + BATCH_MS
  const sleep = deps.sleep ?? pause
  const failures: string[] = []
  const notify = (kind: string, content: string, target = run): boolean => {
    try {
      const sent = (deps.notify ?? deliverNotice)(target, kind, content, null, { repo })
      if (sent.ok) return true
      failures.push(`${kind} ${sent.error}`)
    } catch (error) {
      failures.push(`${kind} ${oneLine(error)}`)
    }
    return false
  }
  const noticeTo = (row: LaunchWait): string => {
    const asked = registeredBy(repo, row) ?? run
    return deps.runs ? noticeRun(asked, deps.runs, run) : asked
  }
  const update = (id: string, edit: (row: LaunchWait) => void) =>
    editLaunchWaits(repo, (rows) => {
      const row = rows.find((entry) => entry.id === id)
      if (row) edit(row)
    })
  const tellUnowned = async (row: LaunchWait) => {
    const audience = unownedNotice.get(row.id)
    if (audience === undefined || row.unownedNotifiedRun === run || (audience === "unassigned" && row.unownedNotifiedRun !== undefined)) return
    const claimed = row.claimedAt !== undefined
    const result = row.outcome ?? (claimed && !launchClaimActive(row) ? unknownOutcome : undefined)
    if (!result && now - row.registeredAt < WAIT_NOTICE_MS) return
    const name = `${row.id} ${row.spec ?? row.command}`
    const reason = claimed
      ? "앞 실행이 이 요청을 잡고 시작 결과를 기다리고 있다. worker 목록에서 시작 여부를 확인한다."
      : `등록한 Run 을 확인하거나 넘겨받지 못했다. orch worker wait-list --repo ${shQuote(repo)} 로 대기 상태를 확인한다`
    const content = result ? `${name}\n${result.text}` : `worker 띄우기 대기 30분 ${name}\n${reason}`
    if (notify(result?.kind ?? "LAUNCH-WAIT-LONG", content)) await update(row.id, (entry) => void (entry.unownedNotifiedRun = run))
  }
  const sameClaim = (a: LaunchWait, b: LaunchWait) => a.claimedBy === b.claimedBy && a.claimedIdentity === b.claimedIdentity && a.claimedAt === b.claimedAt
  const sendOutcome = async (row: LaunchWait) => {
    if (!ownsQueueLock(lock, held)) return
    const outcome = row.outcome
    if (!outcome) return
    // 응답을 기다리는 동안 요청자가 빠지거나 주 Run이 바뀌어도 시작 명의는 그대로 둔다.
    let target = noticeTo(row)
    if (deps.noticeOwner) {
      const current = readRunEntries(deps.noticeOwner.repo, deps.noticeOwner.root ?? "")
      if (!current.ok || !current.entries.length) return
      target = noticeRun(registeredBy(repo, row) ?? run, current.entries, current.entries[0].run)
    }
    if (!notify(outcome.kind, `${row.id} ${row.spec ?? row.command}\n${outcome.text}`, target)) return
    await editLaunchWaits(repo, (rows) => {
      const at = rows.findIndex((entry) => entry.id === row.id)
      if (at >= 0 && ownsQueueLock(lock, held) && sameClaim(rows[at], row) && rows[at].outcome?.kind === outcome.kind && rows[at].outcome?.text === outcome.text) rows.splice(at, 1)
    })
  }
  const settle = async (row: LaunchWait, outcome: NonNullable<LaunchWait["outcome"]>) => {
    let saved = false
    await update(row.id, (entry) => {
      if (!ownsQueueLock(lock, held) || entry.outcome || !sameClaim(entry, row)) return
      entry.outcome = outcome
      saved = true
    })
    if (saved && ownsQueueLock(lock, held)) await sendOutcome({ ...row, outcome })
  }
  // 한 건의 실행 결과를 기록한다. queued 는 다시 대기로 끝남, failed 는 자리를 쓰지 않고 실패함이다
  const finish = async (row: LaunchWait, result: RunResult, target: string, from: string, attempt: ReplayAttempt): Promise<Attempt> => {
    if (result.code === 0 && result.stdout.split("\n").some((line) => line.startsWith(`LAUNCH-QUEUED ${row.id} `))) return "queued"
    const current = launchWaits(repo).find((entry) => entry.id === row.id)
    if (
      !current ||
      current.outcome ||
      !ownsQueueLock(lock, held) ||
      (attempt.pid && current.claimedBy !== undefined && current.claimedBy !== attempt.pid) ||
      (attempt.claim && !sameClaim(current, attempt.claim)) ||
      launchClaimActive(current)
    )
      return "started"
    row = current
    const markers = result.stderr.split("\n")
    if (attempt.unsent || (!attempt.pid && markers.includes(UNSENT))) {
      const hint = readRetry(result.stderr)
      await update(row.id, (entry) => {
        if (!ownsQueueLock(lock, held) || entry.outcome || !sameClaim(entry, row)) return
        delete entry.claimedAt
        delete entry.claimedBy
        delete entry.claimedIdentity
        if (hint?.args && hint.worktree) {
          entry.folderNew ??= newLocalLaunch(entry)
          entry.args = hint.args
          entry.worktree = hint.worktree
        }
      })
      process.env.ORCH_START_HOLD = "1"
      return "queued"
    }
    const failure = () => failureText(result, saveOutput(repo, row.id, result))
    if (result.stderr.split("\n").includes(START_FENCED)) {
      const retryHint = row.command === "resume" ? "출력의 NEXT 명령을 쓴다." : `남은 워크트리가 있으면 출력의 이어 띄우기 명령을 쓴다.\n${manualCommand(row, target)}`
      const rebind = [
        `Run ${target} 의 코디네이터 터미널로 띄우기가 거절됐다. 그 터미널에서 Run 을 다시 묶고 루프를 다시 띄운다.`,
        ...(from ? [`orca orchestration run-use --id ${shQuote(target)} --from ${shQuote(from)}`] : []),
        `orch loop start --repo ${shQuote(repo)} --run ${shQuote(target)}`,
        retryHint,
      ].join("\n")
      await settle(row, {
        kind: "LAUNCH-WAIT-READY",
        text: `${rebind}\n\n${failure()}`,
      })
      return "failed"
    }
    const verdict = result.stdout.split("\n").find((line) => /^(?:LAUNCHED|RESUMED|LAUNCH-WAITING-PERSON|STALLED-START) /.test(line))
    let outcome = verdict ? { kind: "LAUNCH-WAIT-STARTED", text: `${verdict}\n${runSettings(repo, verdict.split(" ")[1], result.stdout)}${cloudReason(current)}` } : null
    const worktree = verdict ? null : startCallWorktree(result)
    // 시작 호출까지 갔거나 시간 초과로 끊긴 실행은 떴을 수 있어 다시 시도하지 않는다
    const retry = verdict || worktree || result.timedOut || result.code >= 128 || markers.includes(UNCERTAIN) || current.cloudOnly ? null : readRetry(result.stderr)
    if (retry) {
      // 이유는 대기 기록과 알림에 남으므로 실패 출력처럼 비밀값을 가린다
      retry.reason = maskText(retry.reason)
      const at = clock()
      const wait = nextRetry(current.retry, retry, at)
      if (wait || current.held) {
        await update(row.id, (entry) => {
          if (!ownsQueueLock(lock, held) || entry.outcome || !sameClaim(entry, row)) return
          delete entry.claimedAt
          delete entry.claimedBy
          delete entry.claimedIdentity
          // 준비하는 사이 후속 지시가 갔는지 몰라 붙잡혔으면 다시 시도할 때를 잡지 않는다. 만든 워크트리는 확인한 뒤 띄울 명령에 쓴다
          if (wait && !entry.held) {
            entry.retry = wait
            entry.lastTry = { at, reason: retry.reason, cause: "other" }
          }
          if (retry.args && retry.worktree) {
            entry.folderNew ??= newLocalLaunch(entry)
            entry.args = retry.args
            entry.worktree = retry.worktree
          }
        })
        log(`LAUNCH-WAIT-RETRY ${row.id} ${wait ? oneLine(retryText(wait)) : "붙잡힌 항목이라 다시 시도하지 않는다"}`)
        return "failed"
      }
      outcome = { kind: "LAUNCH-WAIT-FAILED", text: `잠깐의 문제로 ${current.retry?.count ?? 0}번 다시 시도했지만 시작하지 못했다. 마지막 이유: ${retry.reason}\n\n${failure()}` }
    }
    const uncertain = markers.includes(UNCERTAIN) || result.timedOut || result.code >= 128
    const probed = worktree
      ? await probeStarted(repo, target, current, markers.includes(UNCERTAIN) ? { ...result, stderr: "", stdout: "" } : result, worktree, (deps.workers ?? workerRows)(target), failure)
      : null
    if (probed) {
      outcome = probed
      log(`${probed.kind} ${row.id} ${worktree} ${exitText(result)}`)
    } else if (!verdict && uncertain && current.claimedAt !== undefined) outcome = unknownOutcome
    await settle(row, outcome ?? { kind: "LAUNCH-WAIT-FAILED", text: failure() })
    return verdict || probed || current.claimedAt !== undefined ? "started" : "failed"
  }
  // 띄운 실행이 자리를 받을 때까지(선점하거나 끝날 때까지) 기다린다
  const launch = async (row: LaunchWait, target: string, from: string, running: Map<string, Promise<Attempt>>): Promise<Attempt> => {
    let done: Attempt | null = null
    const attempt: ReplayAttempt = {}
    const tick = process.env.ORCH_START_TICK
    const open = deps.openPrs ? { count: deps.openPrs.count, branches: [...deps.openPrs.branches] } : deps.openPrs
    const ticket = tick ? { tick, repo, root: launchWaitRoot(repo), open, id: row.id, cloudReturned: Boolean(row.cloudReturned), until: clock() + RETRY_TIMEOUT_MS } : undefined
    const owns = (child: number) => {
      const entry = launchWaits(repo).find((e) => e.id === row.id)
      if (!ownsQueueLock(lock, held) || entry?.claimedBy !== child || entry.outcome || !launchClaimActive(entry) || (attempt.claim && !sameClaim(entry, attempt.claim))) return false
      attempt.claim = entry
      return true
    }
    const task = (deps.replay ?? replay)(row, target, from, skip, ticket, owns, attempt)
      .then((result) => finish(row, result, target, from, attempt))
      .then((attempt) => {
        done = attempt
        return attempt
      })
    if (checkingSingle()) return task
    for (;;) {
      if (done !== null) return done
      const current = launchWaits(repo).find((entry) => entry.id === row.id)
      if (current?.claimedAt !== undefined) {
        running.set(row.id, task)
        return "started"
      }
      // 실제 타이머로 기다린다. 주입한 sleep 이 바로 끝나면 이 반복이 다른 작업을 굶긴다
      await Promise.race([task, pause(CLAIM_POLL_MS)])
    }
  }
  // 상한을 볼 값은 새 작업이 기다릴 때만, 한 틱에 한 번 읽는다
  let gate: Promise<OpenPrGate | null> | undefined
  const readGate = () => (gate ??= openPrGate(repo, deps.openPrs))
  const syncHold = async (keep?: ReadonlySet<string>) => {
    const needed = launchWaits(repo).some((row) => row.newWork !== undefined && !row.outcome)
    await syncOpenPrHold(repo, needed ? await readGate() : null, keep)
  }
  // 이번 틱에 정리가 끝났는지 이미 다시 본 항목
  const settled = new Set<string>()
  // 클라우드 시작이 끊겨 기록과 대기 항목이 함께 남은 작업. 다음 틱의 복구가 정하므로 이번 틱의 맥 재시도에서 뺀다
  let interrupted = new Set<string>()
  const targetOf = (row: LaunchWait): { target: string; from: string | undefined } => {
    const target = registeredBy(repo, row) ?? run
    return { target, from: deps.coordinator ? deps.coordinator(target) : deps.replay ? "" : coordinatorFor(target) }
  }
  // 클라우드에서만 시작하는데 지시서를 읽지 못하는 항목. 거절하지 않고 남기므로 사람이 알 길은 이 알림뿐이다
  const specLost = (row: LaunchWait) => Boolean(row.cloudOnly) && row.command === "launch" && !row.outcome && row.claimedAt === undefined && specMeta(row.spec) === null
  const tellLostSpecs = async () => {
    for (const row of launchWaits(repo)) {
      if (!accepts(row)) continue
      const lost = specLost(row)
      if (lost === Boolean(row.cloudSpecLost)) continue
      const text = `${row.id} ${row.spec}\n클라우드에서만 시작하는 작업의 지시서가 없거나 비었거나 형식이 틀리다. 띄우지도 넘기지도 않고 기다린다`
      if (lost && !notify("LAUNCH-WAIT-SPEC", text, noticeTo(row))) continue
      await update(row.id, (entry) => {
        if (lost) entry.cloudSpecLost = true
        else delete entry.cloudSpecLost
      })
    }
  }
  // 정리를 기다려 미룬 표시한 항목은 맥의 자리를 보기 전에 띄우기를 다시 거친다. 정리가 끝났으면 클라우드 표시를 얻고, 아니면 다시 미룬다
  // 맥 계정의 한도는 클라우드 시작을 막지 않으므로 그 한도를 기다리는 항목은 틱마다 다시 본다
  const settlePending = async () => {
    if (!cloudEnabled(repo)) return
    for (const row of launchWaits(repo).filter(
      (entry) =>
        accepts(entry) && entry.cloudPending && entry.prHold === undefined && !entry.held && !entry.outcome && entry.claimedAt === undefined && (limitWaiting(entry) || !retryWaiting(entry, clock())),
    )) {
      if (specLost(row)) {
        // 띄우기를 다시 부르면 지시서가 없다고 실패해 항목이 빠진다. 되살릴 때까지 남긴다
        const reason = onlyWait("지시서를 읽지 못했다")
        if (row.cloudBlocked !== reason) await update(row.id, (entry) => void (entry.cloudBlocked = reason))
        continue
      }
      const { target, from } = targetOf(row)
      if (from === undefined) {
        // 맥의 재시도도 보지 않는 항목이라 여기서 이유를 남긴다
        const reason = onlyWait(`루프가 Run ${target} 의 코디네이터 터미널을 확인하지 못했다`)
        if (row.cloudOnly && row.cloudBlocked !== reason) await update(row.id, (entry) => void (entry.cloudBlocked = reason))
        continue
      }
      if (singleStarted() || clock() >= deadline || process.env.ORCH_START_HOLD || !ownsQueueLock(lock, held)) return
      settled.add(row.id)
      const running = new Map<string, Promise<Attempt>>()
      await launch(row, target, from, running)
      await Promise.all(running.values())
    }
  }
  const retry = async () => {
    // 이번 틱에 띄워 결과를 기다리는 실행. 항목 id 로 찾는다
    const running = new Map<string, Promise<Attempt>>()
    const prHeld = new Set<string>()
    try {
      // 앞 건이 자리를 썼으면 다음 건 전에 증원 간격을 기다린다. 실패는 자리를 쓰지 않아 바로 다음 건을 본다
      let pace = false
      for (;;) {
        if (singleStarted() || process.env.ORCH_START_HOLD || !ownsQueueLock(lock, held)) return
        await syncHold(prHeld)
        if (!ownsQueueLock(lock, held)) return
        const rows = launchWaits(repo).filter((row) => !skip.has(row.id))
        // 앞 실행이 끊겨 선점만 남은 항목은 이미 worker 를 띄웠을 수 있다. 자동으로 같은 요청을 다시 실행하지 않는다
        const lost = rows.find((row) => !row.outcome && row.claimedAt !== undefined && !launchClaimActive(row))
        if (lost) {
          if (!accepts(lost)) return
          // 이번 틱에 띄운 실행이면 프로세스는 끝났어도 결과 처리가 남았을 수 있다. 그 결과를 기다린다
          const tracked = running.get(lost.id)
          if (tracked) {
            await tracked
            running.delete(lost.id)
          } else {
            await settle(lost, unknownOutcome)
          }
          continue
        }
        const moving = waitingForFolder(repo)
        const next = nextLaunchWait(
          rows.filter((row) => !folderBlocks(row, moving) && !interrupted.has(row.id)),
          clock(),
        )
        // 정리가 아직 끝나지 않은 항목은 같은 틱에 두 번 띄워 보지 않는다
        if (!next || !accepts(next) || (next.cloudPending && settled.has(next.id))) return
        if (clock() >= deadline) return
        if (pace) {
          await sleep(growIntervalSec() * 1000)
          pace = false
          continue
        }
        const observed = await (deps.observe ?? observe)()
        const blocked = launchBlock(observed)
        if (blocked) {
          // 시도하지 못했어도 이 저장소가 차례를 기다리고 있음을 등록부에 남긴다
          await update(next.id, (entry) => {
            entry.lastTry = { at: clock(), reason: blocked, cause: "closed" }
          })
          return
        }
        // 인계하려고 표시했거나 넘기는 중인 기능은 다시 띄우지 않는다. 결과를 한 번 알리고 대기 목록에서 뺀다
        const hold = handoffHold(repo, { item: next.item, worktree: next.worktree })
        if (hold) {
          await settle(next, { kind: "LAUNCH-WAIT-HANDOFF", text: `${hold.item} 은 인계 준비 중이라(${hold.handoff}) 다시 띄우지 않았다. 인계를 거둔 뒤 다시 띄운다` })
          continue
        }
        const { target, from } = targetOf(next)
        if (from === undefined) {
          const capacity = await (deps.capacity ?? reserveWorker)({
            probe: true,
            observe: async () => observed,
            reuseTerminal: next.reuseTerminal,
            replaceTerminal: next.replaceTerminal,
            takesOver: next.takesOver,
            turn: { repo: turnRepo(repo, next, clock()), registeredAt: next.registeredAt },
          })
          if ("reason" in capacity) {
            await update(next.id, (entry) => {
              entry.lastTry = { at: clock(), ...capacity }
            })
            return
          }
          await settle(next, {
            kind: "LAUNCH-WAIT-READY",
            text: `맥에 지금 띄울 자리가 있다. 루프가 Run ${target} 의 코디네이터 터미널을 확인하지 못했다. 그 Run 에서 직접 띄운다.\n${manualCommand(next, target)}`,
          })
          continue
        }
        if (singleStarted() || clock() >= deadline || process.env.ORCH_START_HOLD || !ownsQueueLock(lock, held)) return
        const attempt = await launch(next, target, from, running)
        if (singleStarted()) return
        if (attempt === "queued") {
          const current = launchWaits(repo).find((row) => row.id === next.id)
          if (current?.held) continue
          if (current?.prHold !== undefined) {
            prHeld.add(next.id)
            continue
          }
          const lastTry = current?.lastTry
          if (!lastTry || lastTry.retryAt === undefined || lastTry.retryAt >= deadline) return
          if (lastTry.busySince !== undefined && lastTry.retryAt >= lastTry.busySince + TURN_BUSY_MS) return
          await sleep(Math.max(0, lastTry.retryAt - clock()))
          continue
        }
        pace = attempt === "started"
      }
    } finally {
      await Promise.all(running.values())
    }
  }
  try {
    waits = launchWaits(repo)
    const transferable = new Set<string>()
    if (deps.transfer?.size && deps.origin) {
      const stillHere = launchLoopRuns(deps.origin.repo, deps.origin.root ?? "")
      const checked = new Map<string, boolean | null>()
      for (const [id, previous] of deps.transfer) {
        if (!checked.has(previous)) checked.set(previous, stillHere.includes(previous) || atDefaultRoot(() => otherLaunchLoop(repo, previous, true)))
        const available = checked.get(previous)
        if (available === false) transferable.add(previous)
        if (available === null) {
          skip.add(id)
          unownedNotice.set(id, "origin")
        }
      }
    }
    if (transferable.size > 0 || (deps.origin && waits.some((row) => accepts(row) && row.originRepo === undefined))) {
      await editLaunchWaits(repo, (rows) => {
        for (const row of rows) {
          const previous = deps.transfer?.get(row.id)
          if (previous && transferable.has(previous) && row.command === "launch" && (row.outcome || row.claimedAt === undefined) && registeredBy(repo, row) === previous) transferRun(row, run)
          if (deps.origin && accepts(row) && row.originRepo === undefined) {
            row.originRepo = deps.origin.repo
            if (deps.origin.root !== undefined) row.originRoot = deps.origin.root
          }
        }
      })
    }
    await recoverClouds(repo, now)
    const recoveryOnly = Boolean(process.env.ORCH_START_HOLD)
    if (!recoveryOnly) await syncCloudOnly(repo)
    await tellLostSpecs()
    if (!recoveryOnly) await syncHold()
    const rows = launchWaits(repo)
    const moving = waitingForFolder(repo)
    const turnRows = rows.filter((row) => !folderBlocks(row, moving) && !skip.has(row.id))
    const told = new Set(rows.filter((row) => row.outcome).map((row) => row.id))
    for (const row of rows) {
      if (!ownsQueueLock(lock, held)) return
      if (!accepts(row)) {
        await tellUnowned(row)
        continue
      }
      if (row.outcome) {
        await sendOutcome(row)
      } else if (recoveryOnly && row.claimedAt !== undefined && !launchClaimActive(row)) {
        await settle(row, unknownOutcome)
      } else if (
        !folderBlocks(row, moving) &&
        row.notifiedAt === null &&
        !row.cloudSpecLost &&
        row.claimedAt === undefined &&
        now - row.registeredAt >= WAIT_NOTICE_MS &&
        notify("LAUNCH-WAIT-LONG", `worker 띄우기 대기 30분 ${row.id} ${row.spec ?? row.command}\n${blocker(repo, row, turnRows, now)}`, noticeTo(row))
      ) {
        await update(row.id, (entry) => {
          entry.notifiedAt = now
        })
      }
    }
    if (!ownsQueueLock(lock, held)) return
    if (recoveryOnly) {
      if (failures.length) throw new Error(failures.join(" | "))
      return
    }
    if (deps.cloud === false) {
      await syncWorkPlaces(repo, log, { now: clock(), mark: false })
      await releaseCloudFirst(repo, "이 저장소에 자기 상주 루프가 없어 클라우드에서 시작하지 못한다. 이 저장소를 맡은 메인의 루프도 찾지 못했다")
    } else if (deps.cloud !== "leave") {
      try {
        await syncWorkPlaces(repo, log, { now: clock() })
        await settlePending()
        if (!singleStarted() && !process.env.ORCH_START_HOLD) await startCloudWaits(repo, held, { now: clock, log, gate: readGate, ...deps.cloud }, () => singleStarted() || clock() >= deadline)
      } catch (error) {
        if (error instanceof NotSent) {
          process.env.ORCH_START_HOLD = "1"
        } else {
          failures.push(oneLine(error))
          interrupted = new Set(unfinishedClouds(repo).map((row) => row.id))
        }
      }
    }
    // 클라우드 시작이 이번 틱에 결과를 붙인 항목. 알림을 보내지 못한 항목은 다음 틱에 다시 보낸다
    for (const row of launchWaits(repo)) if (accepts(row) && row.cloudOnly && row.outcome && !told.has(row.id)) await sendOutcome(row)
    if (!singleStarted() && !process.env.ORCH_START_HOLD) {
      await syncCloudOnly(repo)
      await retry()
    }
    if (failures.length) throw new Error(failures.join(" | "))
  } finally {
    releaseQueueLock(lock, held)
  }
}

// 다른 대기의 작업 폴더와 GitHub 저장소로 work 를 돌린다. 메인의 환경은 비웠다가 끝나면 되돌린다.
// home 은 그 사이에 메인 저장소의 값으로 할 일이다. 메인 루프가 읽는 묶음 알림을 적을 때 쓴다
const HOME_ENV = ["ORCH_DIR", "GH_REPO"] as const

export async function inCoveredRepo<T>(work: (home: <R>(action: () => R) => R) => Promise<T>, root?: string): Promise<T> {
  const own = HOME_ENV.map((name) => [name, process.env[name]] as const)
  const away = () => {
    delete process.env.GH_REPO
    if (root === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = root
  }
  const restore = () => {
    for (const [name, value] of own) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  away()
  try {
    return await work((action) => {
      restore()
      try {
        return action()
      } finally {
        away()
      }
    })
  } finally {
    restore()
  }
}

// 담당 저장소의 클라우드 일을 누가 하는지. inCoveredRepo 안에서 부른다. 맡은 쪽을 읽지 못했으면 이번 틱에는 다른 루프의 것으로 본다
//   own 자기 루프나 자기 메인, mine 이 루프, other 다른 메인의 루프, none 맡은 루프를 찾지 못했다
export function coveredBy(home: string, repo: string): "own" | "mine" | "other" | "none" {
  const keeper = cloudKeeper(repo)
  if (keeper.kind === "main") return keeper.repo === real(home) ? "mine" : "other"
  return keeper.kind === "unknown" ? "other" : keeper.kind
}

// 담당 저장소의 GitHub 를 그 호스트의 표시로 부른다. 연결 실패가 메인 저장소의 단계를 막지 않고, 메인 쪽 호스트의 실패가 다른 호스트의 담당 저장소를 막지 않는다
export async function withRepoGithub<T>(repo: string, action: () => Promise<T>): Promise<T> {
  const hosts = ghHostTicks()
  try {
    return await hosts.run(remoteHost(git(repo, ["remote", "get-url", "origin"]).stdout.trim()) ?? "github.com", action)
  } finally {
    hosts.close()
  }
}

// 알림의 첫 줄 끝에 담당 저장소의 이름을 적는다. 첫 낱말은 다음 할 일을 고르는 데 쓰여(lib/help/notices.ts) 앞에 붙이지 않는다
export const withRepoName = (text: string, repo: string): string => text.replace(/(?=\n|$)/, ` (저장소 ${repoName(repo)})`)

const cloudWait = (row: LaunchWait) => Boolean(row.cloud || row.cloudPending || row.cloudFirst || row.cloudOnly)

type WaitLocation = { repo: string; root?: string }

async function retryOtherLaunchWaits({ repo, root }: WaitLocation, run: string, ctx: StepContext, cloud: CloudDeps, lookups: LookupRound, covered: boolean, origin: WaitLocation): Promise<void> {
  // 기다리지 않는다. 담당 저장소 하나가 멈춰 있으면 루프 전체가 늦어진다. root 가 다른 저장소의 작업 폴더면 그 저장소를 본다
  const place = root === undefined ? repo : followsMove(root) ? dirname(root) : null
  const doubt = place === null ? null : folderDoubt(place)
  if (doubt !== null) throw new Error(`${repoName(repo)}: ${doubt}`)
  await inCoveredRepo(async (home) => {
    if (launchLoopRuns(repo).length > 0) return
    // 클라우드 표시한 항목이 없으면 맡은 메인을 찾느라 Orca 를 부르지 않는다. 그 뒤에 들어온 항목은 다음 틱이 본다.
    // 출근한 동안에는 표시가 없던 항목도 클라우드로 옮길 수 있어 함께 본다
    let waits: LaunchWait[]
    try {
      waits = launchWaits(repo)
    } catch (error) {
      if (covered) throw error
      log(`LAUNCH-WAIT-SKIP ${repoName(repo)}: ${oneLine(error)}`)
      return
    }
    const runs = new Set([run, ...ctx.runs.flatMap((entry) => entry.run ?? [])])
    const accepts = (row: LaunchWait) => runs.has(registeredBy(repo, row) ?? "")
    // 담당 목록에 없으면 등록한 Run 의 대기만 맡고, 담당 루프가 생기면 다음 틱부터 넘긴다
    if (!covered && (waits.length === 0 || (root === undefined && otherLaunchLoop(repo) === true))) return
    const otherRuns = new Map<string, boolean | null>()
    const skip = new Set<string>()
    const transfer = new Map<string, string>()
    const unownedNotice = new Map<string, "origin" | "unassigned">()
    if (!covered) {
      for (const row of waits) {
        if (accepts(row)) continue
        const owner = registeredBy(repo, row)
        const source = row.originRepo
        if (owner && source && visitOther(source, () => launchLoopRuns(source, row.originRoot ?? "").includes(owner))) continue
        if (owner && !otherRuns.has(owner))
          otherRuns.set(
            owner,
            atDefaultRoot(() => otherLaunchLoop(repo, owner, true)),
          )
        const other = owner ? otherRuns.get(owner) : null
        if (other === true) continue
        const sameOrigin = row.originRepo === origin.repo && row.originRoot === origin.root
        if (sameOrigin && owner && other === false && row.command === "launch" && (row.outcome || row.claimedAt === undefined)) {
          transfer.set(row.id, owner)
          continue
        }
        if (sameOrigin) unownedNotice.set(row.id, "origin")
        else if (!row.originRepo) {
          const from = mainCheckout(row.cwd)
          if (from === origin.repo) unownedNotice.set(row.id, "origin")
          else if (from === repo || !visitOther(from, () => launchLoopRuns(from, "").length > 0)) unownedNotice.set(row.id, "unassigned")
        }
        skip.add(row.id)
      }
      if (!waits.some(accepts) && transfer.size === 0 && unownedNotice.size === 0) return
    }
    const hasCloudWork = waits.some(cloudWait) || (workSplit() !== null && waits.some((row) => row.command === "launch" && !row.outcome))
    const by = covered && hasCloudWork ? coveredBy(ctx.repo, repo) : "other"
    const retry = () =>
      retryLaunchWaits(repo, run, {
        cloud: !covered || by === "none" ? false : by === "mine" ? cloud : "leave",
        ...(!covered ? { accepts, skip, transfer, unownedNotice, origin } : {}),
        runs: ctx.runs,
        noticeOwner: process.env.ORCH_START_TICK ? origin : undefined,
        lookups,
        notify: (target, kind, text, pr, options) => {
          const named = withRepoName(text, repo)
          // 원래 경로로 재시도하되, 묶음 알림은 메인 루프가 읽는 곳에 기록한다
          return DIGEST_KINDS.has(kind) ? home(() => deliverNotice(target, kind, named, pr, { ...options, repo: ctx.repo })) : deliverNotice(target, kind, named, pr, options)
        },
      })
    // 할 일이 없으면 원격 주소도 읽지 않는다
    if (launchWaits(repo).length > 0 || unfinishedClouds(repo).length > 0) await withRepoGithub(repo, retry)
    else await retry()
  }, root)
}

// cloud 는 테스트가 세션 시작을 바꿔 끼울 때만 준다
export async function checkLaunchQueue(ctx: StepContext, state: StepState, cloud: CloudDeps = {}): Promise<StepResult> {
  const open = state.prs.ok ? { count: state.prs.mine.length, branches: new Set(state.prs.mine.map((pr) => pr.branch)) } : null
  return checkWaits(ctx, open, cloud)
}

export async function checkWaits(ctx: StepContext, openPrs: OpenPrs | null, cloud: CloudDeps = {}): Promise<StepResult> {
  // 이 프로세스가 앞서 놓지 못한 재시도 잠금부터 놓는다. ORCH_DIR 이 옮기기 전 경로면 아래에서 오류로 끝나 놓을 기회가 없다.
  // 상주 루프는 틱마다 프로세스가 새로 떠서, 거기서 남은 잠금은 프로세스가 끝난 뒤 다음 틱이나 다른 루프가 회수한다
  for (const left of releaseLeftLocks()) log(`LAUNCH-WAIT-ERROR 재시도 잠금을 놓지 못했다: ${left}`)
  if (!ctx.primary) return {}
  if (process.env.ORCH_OWNER_NOTICE) reportHold(ctx.repo, process.env.ORCH_OWNER_NOTICE, [])
  let error: string | null = null
  const postponed: NonNullable<LookupRound["postponed"]> = []
  const lookups: LookupRound = { timedOut: false, postponed }
  const own = mainCheckout(ctx.repo)
  const homeRoot = launchWaitRoot(own)
  const covered = new Set(coveredRepos(ctx.repo))
  const queued = waitingRepositories().sort((a, b) => a.registeredAt - b.registeredAt || (a.repo < b.repo ? -1 : Number(a.repo > b.repo)))
  const locations = new Map<string, WaitLocation>()
  const add = ({ repo, root }: WaitLocation) => locations.set(JSON.stringify([repo, root]), { repo, root })
  for (const { repo, root } of queued) if (existsSync(repo) && (root === undefined || (isAbsolute(root) && existsSync(root)))) add({ repo, root })
  add({ repo: own, root: homeRoot })
  for (const repo of covered) add({ repo })
  for (const location of locations.values()) {
    if (singleStarted()) break
    const { repo, root } = location
    try {
      if (repo === own && root === homeRoot) {
        await retryLaunchWaits(repo, ctx.primary, { runs: ctx.runs, noticeOwner: process.env.ORCH_START_TICK ? location : undefined, openPrs, cloud, lookups })
        if (singleStarted()) break
        for (const { run } of ctx.runs) {
          if (run && run !== ctx.primary) await reconcileWaitingAssignments(repo, run, workerRows, lookups)
        }
      } else await retryOtherLaunchWaits(location, ctx.primary, ctx, cloud, lookups, root === undefined && covered.has(repo), { repo: own, root: homeRoot })
    } catch (e) {
      const message = oneLine(e)
      log(`LAUNCH-WAIT-ERROR ${message}`)
      error ??= message
    }
  }
  // 앞 틱에서 시간을 넘긴 확인은 모든 Run 과 저장소를 본 뒤에 한다
  await checkPostponed(postponed, lookups, async ({ repo, root, check }) => {
    try {
      await (repo === own && root === process.env.ORCH_DIR ? check() : inCoveredRepo(check, root))
    } catch (e) {
      log(`WORK-ASSIGNMENT-RECOVERY-FAIL ${oneLine(e)}`)
    }
  })
  return error !== null || typeof ctx.previous?.launchQueue === "string" ? { errors: { launchQueue: error } } : {}
}
