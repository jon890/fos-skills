// 보드 항목의 기능을 등록한 상대 맥으로 넘기고(송신), 받은편지함의 인계 요청과 회신을 처리한다(--sync).
// 설계: docs/features/orch/multi-mac/design.md 「인터페이스와 데이터」, 「실패와 일관성」. 사용법: `orch board handoff --help`.
// 기록과 메시지 꼴은 lib/distribution/handoff-records.ts, 맡음 판정은 lib/distribution/claims.ts 가 소유한다.
//
// 사용법:
//     board-handoff.ts <항목> --on <환경> --summary <글> [--repo DIR] [--board PATH]
//     board-handoff.ts <항목> (--on <환경> --prepare | --prepare --cancel) [--repo DIR] [--board PATH]
//     board-handoff.ts <항목> --return [--run <Run>] [--repo DIR] [--board PATH]
//     board-handoff.ts --pull <인계 번호> [--repo DIR] [--board PATH]
//     board-handoff.ts --sync [--relay-only] --run <Run> [--repo DIR] [--board PATH]
//
// 상대: 저장소 경계 설정(peer-boundary.json 의 peers)에 등록한 상대 가운데 --on 이 가리키는 하나다. --sync 는 등록한 상대 누구의 메시지든 처리한다.
// 송신: 항목에 이슈가 있고, 이 맥이 맡았고, 일하는 worker 가 없고, 브랜치의 워크트리가 깨끗하며 로컬 끝과 GitHub 브랜치 끝이 같을 때 보낸다.
//   인계 기록을 남기고 넘김 댓글을 단 뒤 보드 handoff 칸에 인계 번호를 적고 `orchestration send --on` 으로 요청을 보낸다.
//   같은 이슈로 끝나지 않은 인계가 있으면 그 번호와 본문으로 다시 보낸다(재시도). 자동 해제와 취소는 하지 않는다.
//   브랜치 없는 인계: 항목에 브랜치가 없거나, 그 브랜치가 GitHub 에도 로컬(브랜치, 워크트리)에도 없으면 브랜치 없이 보낸다. 받는 쪽이 만든다.
//     로컬에만 있고 push 하지 않은 브랜치는 지금처럼 거절한다.
//   넘김 장부: 기록을 남기면 머신 폴더의 넘김 장부(lib/distribution/handoff-ledger.ts)에 적는다. 사람이 직접 넘긴 인계도 인스턴스별 상한에 센다.
//   독립 검증: 넘길 브랜치(항목, worker 줄, 함께 보내는 지시서, 머지되지 않은 PR 줄)의 검증 기록을 메시지에 넣는다. 그 목록을 인계 기록에 먼저 저장하고 브랜치마다 잠금 안에서 읽는다.
//     PR 줄의 브랜치를 찾지 못하거나, 기록을 읽지 못하거나, 기록에 비공개 낱말이 있으면 보내지 않는다. 머지 큐가 적은 merge 사건만 있으면 넣지 않는다(메시지는 v1 그대로다).
//   제외한 PR: 항목에서 제외한 PR(`orch board ignore`)의 번호를 메시지 머리의 `ignored_prs` 칸에 쉼표로 이어 넣는다. 없으면 `-` 다. 옛 버전은 모르는 칸을 무시한다.
//     연결 기록(lib/board/board-follow-state.ts)을 읽지 못하면 인계 기록을 남기기 전에 거절한다.
// --prepare: 인계 준비 표시다. 인계 기록을 preparing 상태로 만들고 보드 handoff 칸에 번호를 적는다. 이슈 댓글과 메시지는 보내지 않는다.
//   상주 루프의 되돌리기와 다시 띄우기가 이 표시를 보고 멈춘다(lib/distribution/handoff-records.ts 의 activeHandoff). 표시를 단 뒤 worker 를 끝내고
//   같은 명령에 --summary 를 붙이면 그 기록의 번호로 송신을 이어 간다. --prepare --cancel 은 preparing 기록만 지운다.
// --pull: 맥이 원격 인스턴스에 넘긴 기능을 가져오라고 요청한다(docs/features/orch/instance-distribution/design.md 「가져오기」).
//   이 맥이 보낸 인계 기록이 있고, 넘김 장부의 그 줄이 끝나지 않았고, 상대가 환경으로 알아보는 상대일 때만 `[orch 가져오기]` 를 보낸다.
//   보낸 기록에 pullRequestedAt 을 적는다. 되돌아온 인계나 되돌림 실패를 받으면 pullSettledAt 을 적고, 그 전에는 상주 루프가 30분 뒤 한 번 다시 보내고 그 뒤 한 번 알린다.
// --return: 넘겨받은 기능을 넘긴 맥으로 되돌린다(design.md 「가져오기」). 받은 인계 기록과 그 기록의 가져오기 요청(pullRequestedAt)이 없으면 거절한다.
//   원격 인스턴스의 --sync 가 가져오기 요청을 받으면 잠금 밖에서 부른다(runRelayFollowups). 순서는 아래와 같고, 같은 명령을 다시 부르면 이어 간다.
//   1. 사람 없는 인스턴스(머신 설정 machine.unattended)인데 비공개 낱말 목록이 없으면 아무것도 하지 않고 원래 맥에 실패만 알린다.
//   2. 인계 준비 표시(preparing)를 남긴다. 멈춘 worker 를 상주 루프가 되살리지 않는다.
//   3. 그 항목의 일하는 worker 를 멈춘다(lib/worker/workers.ts stopWorker).
//   4. 브랜치 워크트리에 변경이 있으면 `wip: <항목> 원래 맥으로 되돌림` 커밋을 만든다. 커밋 메시지, 파일 이름, 더한 줄을 비공개 낱말 검사에 넣고
//      걸리면 커밋하지 않는다. 검사는 여기서 했고 진행 중 변경은 저장소 훅을 통과하지 못할 수 있어 `--no-verify` 로 커밋한다.
//   5. 브랜치를 push 하고 받은 인계 기록의 상대(원래 맥)로 송신한다. 요약은 `사용자 요청으로 맥으로 가져온다.` 다.
//      항목의 worker 줄에 대표 브랜치와 다른 브랜치가 있으면 그 브랜치도 4 처럼 커밋해 push 하고 요약 끝에 `함께 push 한 브랜치: ...` 를 붙인다.
//      요약에 다 들어가지 않으면 나머지는 `외 N개` 로 적는다. 이 명령의 출력(HANDOFF-PUSHED)에는 모두 적는다.
//      송신에 성공하면 받은 기록에 pullDoneAt 을 적는다.
//      push 하기 전에 origin 에 없는 커밋 전부(worker 가 이미 만든 커밋 포함)의 메시지, 파일 이름, 더한 줄을 비공개 낱말 검사에 넣는다. 처음 push 하는 브랜치는 이름도 넣는다.
//      이름이 걸리면 브랜치 이름과 보드의 브랜치 칸(대표가 아니면 그 worker 줄)을 함께 고치라고 이 맥의 출력에 안내한다.
//   2 보다 먼저 독립 검증 기록과 제외한 PR 을 보낼 수 있는지 본다. 연결 기록을 읽지 못한 실패도 이유 낱말은 verification 이다. 새 낱말은 옛 버전이 메시지째 버린다.
//   4, 5 의 커밋, 검사, push 가 실패하면 워크트리와 준비 표시를 그대로 두고 원래 맥에 `[orch 되돌림 실패]` 메시지로 실패 이유 낱말만 보낸다.
//   같은 이유는 한 번만 보낸다(받은 기록의 pullFailedReason). 커밋과 push 실패, 독립 검증 기록을 보내지 못한 실패(그 기록의 비공개 낱말 포함)는 다음 --sync 가 이어 가고, 진행 중 변경의 비공개 낱말과 목록 없음은 사람이 원격 세션에서 푼다.
//   맥이 가져오기를 다시 요청하면 앞 실패 이유를 지우고(lib/distribution/relay.ts 의 receivePull) 한 번 더 해 본다. 다시 실패하면 그 요청의 답으로 한 번 알린다.
// 상대 알아보기: 머신 정책의 저장소 규칙이 `match: "environment"` 인 상대는 보낸 쪽 터미널이 아니라 장치 이름(peers[].devices)으로 알아본다.
//   그 상대의 회신은 기록에 적힌 코디네이터 주소와 지금 주소가 달라도 받는다. 그 밖의 상대는 지금처럼 터미널 주소로 대조한다.
// 주소 변경: --sync 는 `[orch 주소 변경]` 메시지도 처리한다. 환경으로 알아보는 상대의 장치에서 왔으면 저장소 경계 설정의 그 상대 coordinator 와
//   끝나지 않은 인계 기록의 peer.coordinator 를 새 값으로 바꾼다. 머신 정책은 바꾸지 않는다. 보내는 쪽은 lib/distribution/address-notice.ts 다.
//   그 상대의 장치에서 온 인계 요청과 회신도 보낸 터미널이 설정의 주소와 다르면 같은 방법으로 바꾼다(걸린 기능 없이 다시 뜬 상대는 주소 변경을 보내지 않는다).
// --sync: 코디네이터 Run 의 받은편지함을 읽기만 한다(읽음 처리는 코디네이터의 일반 흐름). 인계 제목과 질문 전달 제목의 메시지만 본다.
//   질문 전달 제목(`[orch 질문]` `[orch 답]` `[orch 받음]` `[orch 질문 닫힘]` `[orch 가져오기]`)은 보낸 상대를 확인한 뒤 lib/distribution/relay.ts 의 handleRelayMessage 가 처리한다.
//   잠금을 푼 뒤 runRelayFollowups 가 맥의 답을 질문한 worker 에게 전하고, 받은 가져오기 요청의 되돌림을 한다.
//   --relay-only 는 질문 전달 제목만 보고 GitHub 에 닿는 일(인계 받기, 되돌림)은 하지 않는다. 상주 루프가 GitHub 에 닿지 않는 틱에 쓴다.
//   되돌아온 인계를 받은 맥은 그 기능의 질문 기록과 승인 카드를 닫는다.
//   보낸 쪽은 다른 맥 꼴(`<handle> on <장치 이름>`)이고 handle 이 등록한 상대 코디네이터여야 한다(lib/distribution/handoff-records.ts remoteSender).
//   요청: 저장소, 받는 맥, 보낸 코디네이터, 브랜치 끝을 확인하고 같은 이슈의 항목을 이어 쓰거나 새로 올린 뒤 맡음 댓글을 달고 회신한다.
//     요청에 독립 검증 기록이 있으면 항목을 올리기 전에 저장한다(lib/verification/store.ts). 저장하지 못하면 맡지 않고 다음 --sync 에서 다시 받는다.
//     브랜치 없는 인계(branch 와 commit 이 `-`)는 브랜치 확인을 건너뛰고 항목만 올린다.
//     맡은 뒤 이슈 기록(lib/board/issues.ts)에 그 이슈를 연결 상태로 적어, 항목이 끝날 때 이슈 추적의 닫기 규칙이 이슈를 닫게 한다.
//     이 맥이 넘겼던 이슈가 돌아오면 받은 기록에 returned 를 적고 넘김 장부의 그 줄을 끝낸다.
//     요청에 specs 칸이 있으면 지시서 본문을 <orch 루트>/specs/spec-handoff-<번호>.md 에 저장한다. 본문이 여럿이면 spec-handoff-<번호>-1.md 부터다.
//     저장할 때 프론트매터의 보드 항목은 받은 항목 id 로, 절대 경로나 홈 경로인 공통 지시서는 이 맥의 spec-common.md 로 바꾼다.
//     기능 스펙과 담당 경로가 이 저장소 안의 파일을 가리키면 저장소 상대 경로로 바꾼다.
//     board.pr_row 가 있으면 기준 브랜치(브랜치 없는 인계는 origin/main) 설계의 PR 나눔 표로 받은 항목의 PR 줄을 만든다.
//     표에 그 번호가 없으면 지시서에서 뺀다. 없는 번호를 두면 띄우기 검사가 받는 항목에 PR 줄이 없다고 거절한다.
//     메시지에 pr_rows 칸이 있으면 만든 줄에 그 PR 을 걸고, 머지된 줄은 머지로 적는다. 저장소 경로는 칸에 없다.
//     메시지에 ignored_prs 칸이 있으면 그 PR 들을 받은 항목에서도 제외한 것으로 적고 merged-pr 칸에서 뺀다. 적지 못하면 맡지 않고 다음 --sync 에서 다시 받는다.
//     되돌아온 인계면 이 맥이 보낼 때 함께 보낸 번호(보낸 기록의 ignoredSent) 가운데 칸에 없는 것의 제외를 푼다. 넘긴 뒤 이 맥에서 더 제외한 PR 은 둔다.
//     칸이 없거나 번호가 아닌 값이 섞였거나 보낸 기록에 ignoredSent 가 없으면 풀지 않는다.
//     적은 번호는 받은 기록의 ignoredAdopted 에 남긴다. 같은 인계가 다시 오면 거기 없는 번호만 더하고, 그 사이 사용자가 제외하거나 푼 것을 덮지 않는다.
//     표가 없고 지시서의 첫 단계가 technical-design 도 implementation 1 도 아니면, 받은 항목에 그 기능 단계 줄을 만든다.
//     브랜치가 달라 받기 전에 돌아가는 요청은 저장하지 않는다. 다음 --sync 가 다시 저장한다.
//     맡지 못하면 항목을 작업 대기로 두고 이유를 알린다. 같은 인계가 다시 오면 항목을 더하지 않고 기존 상태의 회신을 보낸다.
//   회신: 보낸 코디네이터가 지금 등록한 상대이고 수신 맥이 맡은 쪽으로 보이면 인계 번호가 그대로인 원본 항목만 내린다.
//   끝나지 않은 수신 기록(회신 전)은 메시지 없이도 이어 간다.
//
// 짧은 출력: HANDOFF-SENT <항목> <번호> <환경>, HANDOFF-PREPARED <항목> <번호> <환경>, HANDOFF-PREPARE-CANCELLED <항목> <번호>,
//   HANDOFF-RECEIVED <항목> <번호>, HANDOFF-DONE <항목> <번호> <설명>,
//   HANDOFF-WAIT <항목|번호> <이유>, HANDOFF-REFUSED <이유>, HANDOFF-SKIP <메시지 id> <이유>, 끝 줄 HANDOFF-SYNC <처리한 수>,
//   HANDOFF-STOPPED <항목> <워크트리>, HANDOFF-WIP <항목> <커밋>, HANDOFF-PUSHED <항목> <함께 push 한 브랜치>, HANDOFF-RETURN-FAILED <항목> <번호> <이유>(보낸 쪽과 받은 쪽 모두),
//   HANDOFF-ADDRESS <상대 id> <옛 주소> <새 주소>, HANDOFF-PR-ROWS <항목> <설계 표로 맞춘 줄 또는 지시서에서 뺀 이유>,
//   HANDOFF-VERIFICATION-WAIT <번호> <브랜치와 저장하지 못한 이유>,
//   HANDOFF-UNOWNED <번호> <넘긴 뒤 어느 맥도 자동으로 맡지 않는 열린 PR 과 다음 할 일>,
//   HANDOFF-STAGE <항목> <만든 기능 단계 줄 또는 만들지 못한 이유>, HANDOFF-PULL <항목> <번호> <환경>, HANDOFF-PULL-RECEIVED <항목> <번호>,
//   질문 전달의 RELAY-* 줄(lib/distribution/relay.ts 머리 주석).
// 종료 코드: 0 성공(--sync 는 기다리는 일이 있어도 0), 1 송신을 거절했거나 보내지 못했다, 2 사용법 오류

import { readFileSync, writeFileSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { cloudRecords, editCloudRecords, ofFeature, surePr, unfinishedClouds } from "../lib/cloud/records.ts"
import { boardPath, writeBoard } from "../lib/board/board-file.ts"
import { boardHelp } from "../lib/help/board.ts"
import { prNumbers, readBoard, seedDefaultSteps } from "../lib/board/board.ts"
import { ignoredRecords, receiveIgnored } from "../lib/board/board-follow-state.ts"
import { clearUnmatched } from "../lib/board/board-unmatched.ts"
import type { BoardOp, Fields, RefusalKind } from "../../../../modules/work-board/ops.ts"
import {
  assignee,
  claimContext,
  claimIssue,
  claimText,
  ClaimError,
  formalClaims,
  handOverIssue,
  issueTitle,
  parseIssueUrl,
  readClaims,
  sameSide,
  selfMac,
  withClaimLock,
  type ClaimContext,
} from "../lib/distribution/claims.ts"
import { senderOf } from "../core/message-fields.ts"
import { featureStageOfLine, featureStageText, parseFeatureStages } from "../core/feature-stages.ts"
import { prRowsOf, rowsOfPr } from "../../../../modules/work-board/pr-rows.ts"
import { absorbedIds } from "../core/board-details.ts"
import { boardWorkerRows } from "../core/board-workers.ts"
import { hasVerification } from "../core/verification.ts"
import type { BranchRecord } from "../core/verification.ts"
import { locked } from "../lib/flock.ts"
import { github } from "../lib/github/port.ts"
import { launchBranch } from "../lib/spec/spec.ts"
import { branchOfPull, readVerification, receiveVerification, unlinkedBranches, withVerificationLock } from "../lib/verification/store.ts"
import { branchPulls } from "../lib/verification/pulls.ts"
import { dropLaunchWaitsOfItem, editLaunchWaits, keepOffCloud, launchWaits, type LaunchWait } from "../lib/launch/launch-queue.ts"
import { readLaunch } from "../lib/launch/launched.ts"
import { defaultBase, git, remoteBranch } from "../lib/git.ts"
import { baseRefspec, retryRefLock } from "../lib/pr/merge-readiness.ts"
import { endByHandoff, openRows, readLedger, recordSend } from "../lib/distribution/handoff-ledger.ts"
import { isRelaySubject, parseRelay, PULL_SUMMARY, type RelayMessage } from "../core/relay.ts"
import { closeRelaysOfHandoff, deliverAnswers, handleRelayMessage, markResend, pullHandoff } from "../lib/distribution/relay.ts"
import {
  activeHandoff,
  activeSend,
  ADDRESS_SUBJECT,
  finished,
  formatMessage,
  formatReturnFailed,
  lockFile,
  newHandoffId,
  parseAddress,
  parseMessage,
  parseReturnFailed,
  readRecord,
  readRecords,
  readNoticed,
  readSeen,
  reclaimVerification,
  recordedAtOf,
  remoteSender,
  removeRecord,
  RETURN_FAILED_SUBJECT,
  RETURN_REASONS,
  summaryProblem,
  writeNoticed,
  writeRecord,
  writeSeen,
  type AddressMessage,
  type Env,
  type HandoffMessage,
  type HandoffPrLink,
  type HandoffRecord,
  type Peer,
  type ReturnFailedMessage,
  type ReturnReason,
} from "../lib/distribution/handoff-records.ts"
import type { VerificationTarget } from "../lib/distribution/handoff.schema.ts"
import { adoptLinkedIssue, noteDeletingLocked, readIssues, repoKey } from "../lib/board/issues.ts"
import { issueKey } from "../core/issue-text.ts"
import { boardRepo, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { unattended } from "../lib/machine/machine-config.ts"
import { withRepoReads } from "../lib/machine/work-repo.ts"
import { environmentPeers, loadMachinePolicy, loadRepoConfig, repoConfigPath, repoIdentity, setRepoCoordinator } from "../lib/distribution/multi-mac-policy.ts"
import { orcaJson } from "../lib/orca.ts"
import { ensure } from "../lib/paths.ts"
import { designNewer, tableOfDocs } from "../lib/board/design-table.ts"
import { commonFile } from "../lib/spec/common-document.ts"
import { deleteSpecFrontmatter, readSpecFrontmatter, retargetReceivedSpec } from "../lib/spec/spec-frontmatter.ts"
import { diffFindings, findingsText, mask, matchedEntry, messageFindings, nameFindings, readListedWords, readPrivateWords, stagedDiff, stagedNames } from "../lib/private-words.ts"
import { stopWorker } from "../lib/worker/workers.ts"

const USAGE =
  "사용법: board-handoff.ts <항목> --on <환경> (--summary <글> | --prepare [--cancel]) | <항목> --return [--run <Run>] | --pull <인계 번호> | --sync [--relay-only] --run <Run>  [--repo DIR] [--board PATH]"

export class Refused extends Error {}

// 출력 줄을 받는 곳. 명령은 stdout 에 쓰고, 상주 루프(lib/distribution/distribute.ts)는 줄을 모아 알림으로 쓴다
let say = (line: string) => {
  process.stdout.write(line + "\n")
}

// peer 는 지금 다루는 상대다. 송신은 --on 으로 고르고, --sync 는 메시지를 보낸 상대나 기록의 상대로 바꿔 넣는다
// devices 는 환경과 장치로 알아보는 상대(머신 정책 `match: "environment"`)의 id 와 장치 이름이다. 여기 없는 상대는 터미널 주소로 대조한다
// 저장소 경계 설정과 이 맥의 문맥. 꼴은 lib/distribution/handoff-records.ts 가 소유한다(lib/distribution/relay.ts 도 쓴다)
export type { Env }

function registeredPeers(repo: string): Peer[] {
  const config = loadRepoConfig(repoConfigPath(repo))
  if (!config.ok) throw new Refused(`${config.error}. 상대 등록은 orch distribute --help 를 따른다`)
  return config.value.peers
}

// 등록한 상대와 이 맥의 id 를 읽는다. 설정이 없으면 Refused, 머신 정책에 self 가 없으면 ClaimError 다
export function handoffEnv(repo: string, board: string): Env {
  const peers = registeredPeers(repo)
  return { repo, board, peers, peer: peers[0], selfId: selfMac().id, devices: environmentPeers(loadMachinePolicy(), repoIdentity(repo)) }
}

// 받은 메시지의 보낸 쪽이 등록한 상대 가운데 누구인지. 환경으로 알아보는 상대는 장치 이름으로, 그 밖은 코디네이터 터미널로 찾는다
function peerOfSender(env: Env, sender: { terminal: string; device: string }): Peer | undefined {
  return env.peers.find((p) => (env.devices.has(p.id) ? env.devices.get(p.id)!.includes(sender.device) : p.coordinator === sender.terminal))
}

// 출력 줄을 모으며 fn 을 부른다. 상주 루프가 같은 프로세스에서 송신과 --sync 를 부를 때 쓴다
export function captured<T>(fn: () => T): { value: T; lines: string[] } {
  const lines: string[] = []
  const before = say
  say = (line) => {
    lines.push(line)
  }
  try {
    return { value: fn(), lines }
  } finally {
    say = before
  }
}

function peerOn(env: Env, on: string): Peer {
  const peer = env.peers.find((p) => p.environment === on || p.id === on)
  if (!peer) throw new Refused(`\`${on}\` 은 이 저장소에 등록한 상대(${env.peers.map((p) => p.environment).join(", ")})가 아니다`)
  return peer
}

function boardCall(env: Env, op: BoardOp): { ok: boolean; error: string; refusal?: RefusalKind } {
  const done = writeBoard(env.board, [op])
  return { ok: done.code === 0, error: (done.stderr || done.stdout).trim(), ...(done.result.ok ? {} : { refusal: done.result.refusal.kind }) }
}

function boardSet(env: Env, id: string, fields: Fields, extra: { status?: string; detail?: string[] } = {}): void {
  const done = boardCall(env, { kind: "set", id, fields, ...extra })
  if (!done.ok) throw new ClaimError(`보드를 고치지 못했다: ${done.error}`)
}

function findItem(env: Env, id: string): Record<string, unknown> | undefined {
  return readBoard(env.board).find((row) => row.id === id) as Record<string, unknown> | undefined
}

// ignored 는 인계 요청에만 준다
function sendMessage(env: Env, m: HandoffMessage, ignored?: readonly string[]): { ok: true } | { ok: false; error: string } {
  const text = formatMessage(m)
  return sendText(env, { ...text, body: ignored ? withIgnored(text.body, ignored) : text.body })
}

// 이 이슈로 그 상대와 주고받은 가장 최근 인계 기록
function latestRecord(env: Env, role: HandoffRecord["role"], issue: string): HandoffRecord | undefined {
  return readRecords(env.repo)
    .filter((r) => r.role === role && r.state !== "preparing" && r.peer.id === env.peer.id && issueKey(r.issue) === issueKey(issue))
    .sort((a, b) => recordedAtOf(b) - recordedAtOf(a))[0]
}

// 인계 요청에 함께 오는, 보낸 맥이 항목에서 제외한 PR 번호. whole 은 칸의 값을 모두 읽어 목록 전체로 믿을 수 있다는 뜻이다. 칸이 없는 옛 메시지는 false 다
type ReceivedHandoff = HandoffMessage & { ignored: { prs: string[]; whole: boolean } }

// 머리의 끝을 나누는 첫 `---` 줄 앞에 칸을 더한다. 제외한 PR 이 없어도 `-` 로 적어 칸을 모르는 옛 버전과 구분한다
function withIgnored(body: string, prs: readonly string[]): string {
  return body.replace("\n---\n", `\nignored_prs: ${prs.join(",") || "-"}\n---\n`)
}

// 번호가 아닌 값은 버리고 나머지를 받는다. 이 칸 때문에 인계를 버리지 않는다
function parseReceived(subject: string, body: string): ReceivedHandoff | null {
  const message = parseMessage(subject, body)
  const field = /^ignored_prs: (.*)$/m.exec(body.split("\n---\n")[0])?.[1].trim()
  const values = field === undefined || field === "-" ? [] : field.split(",").map((pr) => pr.trim())
  const prs = values.filter((pr) => /^[1-9]\d*$/.test(pr))
  return message && { ...message, ignored: { prs, whole: field !== undefined && prs.length === values.length } }
}

// 되돌리는 인계인데 받을 때 상대의 목록을 적지 않았으면(옛 버전으로 맡았다) 목록이 전부가 아니라는 뜻으로 `?` 를 붙인다. 상대는 번호가 아닌 값이 섞인 목록으로 제외를 풀지 않는다
function ignoredField(env: Env, record: HandoffRecord, prs: readonly string[]): string[] {
  const received = latestRecord(env, "receive", record.issue)
  return received && !received.ignoredAdopted ? [...prs, "?"] : [...prs]
}

// 항목에서 제외한 PR. 읽지 못한 채 보내면 받은 맥이 그 PR 을 다시 붙이므로 보내지 않는다
function ignoredToSend(env: Env, itemId: string): string[] {
  try {
    return ignoredRecords(env.repo, itemId)
  } catch (e) {
    throw new Refused(`연결 기록을 읽지 못해 ${itemId} 에서 제외한 PR 을 알 수 없다. 보내지 않는다: ${(e as Error).message}`)
  }
}

// 받은 항목에 제외한 PR 을 적는다. orch board ignore(board/board-edit.ts 의 ignoreLink)처럼 merged-pr 칸과 못 맞춘 머지 기록에서도 뺀다.
// 같은 인계가 다시 오면 아직 적지 않은 번호만 더한다. 이미 적은 번호는 그 사이 이 맥에서 풀었을 수 있다.
// 적지 못하면 던진다. 부르는 쪽은 맡기 전에 부르고, 적은 번호가 남지 않아 다음 --sync 가 다시 적는다. 연결 기록 잠금을 푼 뒤 보드를 쓴다
function adoptIgnored(env: Env, record: HandoffRecord, { prs, whole }: ReceivedHandoff["ignored"]): void {
  const before = record.ignoredAdopted
  const added = prs.filter((pr) => !before?.includes(pr))
  if (before && added.length === 0) return
  // 푸는 것은 맡기 전에 처음 적을 때 한 번뿐이다. 그 뒤의 제외는 이 맥의 사용자가 정한 것이다
  const first = before === undefined && record.state === "registered"
  const sent = first && whole && record.returned ? (latestRecord(env, "send", record.issue)?.ignoredSent ?? []) : []
  receiveIgnored(
    env.repo,
    record.item,
    added,
    sent.filter((pr) => !prs.includes(pr)),
  )
  if (added.length > 0) dropIgnoredMerges(env, record.item, added)
  record.ignoredAdopted = [...(before ?? []), ...added]
  writeRecord(env.repo, record)
}

function dropIgnoredMerges(env: Env, itemId: string, prs: readonly string[]): void {
  const done = writeBoard(env.board, (fresh) => {
    const merged = prNumbers(fresh.items.find((item) => item.id === itemId)?.["merged-pr"])
    const kept = [...merged].filter((pr) => !prs.includes(pr))
    return kept.length === merged.size ? [] : [{ kind: "set", id: itemId, fields: { "merged-pr": kept.join(", ") } }]
  })
  if (done.code !== 0) throw new ClaimError(`제외한 PR 을 merged-pr 칸에서 빼지 못했다: ${done.stderr.trim()}`)
  for (const pr of prs) clearUnmatched(env.repo, itemId, pr)
}

function sendText(env: Env, { subject, body }: { subject: string; body: string }): { ok: true } | { ok: false; error: string } {
  const done = orcaJson(["orchestration", "send", "--on", env.peer.environment, "--to", env.peer.coordinator, "--subject", subject, "--body", body])
  // 실패 글에는 보낸 명령 전체가 들어 있다. 본문을 빼고 한 줄로 줄인다
  return done.ok
    ? { ok: true }
    : {
        ok: false,
        error: done.error
          .split(body)
          .join("<본문>")
          .replace(/\s*\n\s*/g, " "),
      }
}

function remoteHead(repo: string, branch: string): string | null {
  const done = git(repo, ["ls-remote", "origin", `refs/heads/${branch}`])
  if (done.code !== 0) throw new ClaimError(`GitHub 브랜치를 읽지 못했다: ${done.stderr.trim()}`)
  return done.stdout.split(/\s/)[0] || null
}

// 인계할 브랜치와 커밋. 브랜치의 워크트리가 있으면 깨끗하고 로컬 끝이 GitHub 끝과 같아야 한다.
// 항목에 브랜치가 없거나 그 브랜치가 GitHub 에도 로컬에도 없으면 브랜치 없는 인계라 둘 다 빈 문자열이다
export function handoffCommit(repo: string, branch: string): { branch: string; commit: string } {
  if (!branch) return { branch: "", commit: "" }
  const remote = remoteHead(repo, branch)
  const listed = git(repo, ["worktree", "list", "--porcelain"])
  if (listed.code !== 0) throw new Refused(`워크트리 목록을 읽지 못해 보내지 않는다: ${listed.stderr.trim()}`)
  const block = listed.stdout.split("\n\n").find((b) => b.split("\n").includes(`branch refs/heads/${branch}`))
  const path = block ? /^worktree (.+)$/m.exec(block)?.[1] : null
  if (!remote) {
    const local = git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])
    if (path || local.code === 0) throw new Refused(`GitHub 에 ${branch} 브랜치가 없다. push 한 뒤 다시 보낸다`)
    return { branch: "", commit: "" }
  }
  if (path) {
    const status = git(path, ["status", "--porcelain"])
    if (status.code !== 0 || status.stdout.trim()) throw new Refused(`${branch} 의 워크트리에 커밋하지 않은 변경이 있거나 상태를 읽지 못했다. 커밋하고 push 한 뒤 다시 보낸다`)
  }
  // 워크트리가 없어도 로컬 브랜치가 남아 있으면 그 끝을 본다. push 하지 않은 커밋을 빼고 넘기지 않는다
  const local = git(path ?? repo, ["rev-parse", "--verify", "--quiet", path ? "HEAD" : `refs/heads/${branch}`])
  const head = local.code === 0 ? local.stdout.trim() : null
  if (head && head !== remote) throw new Refused(`${branch} 의 로컬 끝(${head.slice(0, 7)})이 GitHub 브랜치 끝(${remote.slice(0, 7)})과 다르다. push 하거나 원격 커밋을 받아 맞춘 뒤 다시 보낸다`)
  return { branch, commit: remote }
}

function checkRepo(repo: string, issueUrl: string): void {
  const issue = parseIssueUrl(issueUrl)
  const here = repoIdentity(repo)
  if (!issue || !here || issue.repo.toLowerCase() !== here) throw new Refused(`이슈 저장소(${issue?.repo ?? issueUrl})가 이 저장소의 origin(${here ?? "읽지 못함"})과 다르다`)
}

// ---- 독립 검증 기록 ----

// 검증 기록을 함께 넘길 브랜치. 인계 메시지의 브랜치는 하나뿐이고 push 하지 않은 브랜치는 비어 있어, 항목에서 아는 브랜치를 모두 모은다
function verificationTargets(env: Env, item: Record<string, unknown>, specs: readonly string[]): VerificationTarget[] {
  const found = new Map<string, Set<number>>()
  const add = (branch: unknown, pr?: number) => {
    if (typeof branch !== "string" || !branch) return
    const prs = found.get(branch) ?? new Set<number>()
    if (pr !== undefined) prs.add(pr)
    found.set(branch, prs)
  }
  add(item.branch)
  const here = repoKey(env.repo)
  const pulls = prRowsOf(item).flatMap((row) => row.prs)
  const isHere = (pr: { repo: string }) => !pr.repo || repoKey(pr.repo) === here
  // 다른 저장소의 PR 을 맡은 worker 는 뺀다. 같은 이름의 브랜치가 이 저장소에 있으면 그 PR 까지 상대의 것으로 본다
  const elsewhere = new Set(pulls.filter((pr) => !isHere(pr)).map((pr) => pr.number))
  for (const pr of pulls) if (isHere(pr)) elsewhere.delete(pr.number)
  for (const row of boardWorkerRows(item)) if (row.pr === null || !elsewhere.has(row.pr)) add(row.branch)
  for (const branch of waitingBranches(env, item)) add(branch)
  // 클라우드 세션이 연 PR 은 보드에 없을 수 있다
  const feature = featureOf(item)
  for (const row of cloudRecords(env.repo)) if (surePr(row) && ofFeature(row, feature)) add(row.branch, row.pr!)
  for (const text of specs) {
    const read = launchBranch(text)
    if ("branch" in read) add(read.branch)
  }
  for (const pr of pulls) {
    if (pr.merged || !Number.isInteger(pr.number) || pr.number < 1) continue
    if (!isHere(pr)) {
      const branch = branchOfPull(pr.repo, pr.number)
      const read = branch === null ? null : readVerification(pr.repo, branch)
      if (read && (!read.ok || hasVerification(read.events ?? []))) throw new Refused(`다른 저장소의 PR ${pr.number} 에 독립 검증 기록이 있다. 그 기록은 함께 넘어가지 않아 보내지 않는다`)
      continue
    }
    add(branchOfPull(env.repo, pr.number) ?? pullBranch(env.repo, pr.number), pr.number)
  }
  return [...found].map(([branch, prs]) => ({ branch, prs: [...prs] }))
}

// 띄우기를 기다리는 지시서의 브랜치. 아직 보드에 없다. 지시서나 그 브랜치 줄을 읽지 못하면, PR 이 열리기 전에 맡긴 검증이 이 저장소에 하나라도 있을 때 보내지 않는다
function waitingBranches(env: Env, item: Record<string, unknown>): string[] {
  const files = launchWaits(env.repo).flatMap((wait) => (wait.item === item.id && wait.spec ? [wait.spec] : []))
  return files.flatMap((file) => {
    try {
      const read = launchBranch(readFileSync(file, "utf8"))
      if ("branch" in read) return [read.branch]
    } catch {
      /* 아래에서 읽지 못한 것으로 다룬다 */
    }
    const [branch] = unlinkedBranches(env.repo)
    if (branch) throw new Refused(`띄우기를 기다리는 지시서(${file})의 브랜치를 읽지 못했다. ${branch} 의 독립 검증이 이 기능의 것인지 알 수 없어 보내지 않는다`)
    return []
  })
}

function pullBranch(repo: string, pr: number): string {
  const got = github().pulls.viewJson(pr, "headRefName", { cwd: repo })
  const branch = got.ok ? got.value.headRefName : null
  if (typeof branch !== "string" || !branch) throw new Refused(`PR ${pr} 의 브랜치를 읽지 못했다. 독립 검증 기록이 빠질 수 있어 보내지 않는다`)
  return branch
}

// 넘긴 브랜치 가운데 받은 맥의 자동 머지가 자기 것으로 알 수 없는 열린 PR 을 알린다. 이 맥도 더는 머지하지 않아, 알리지 않으면 아무도 맡지 않은 채 남는다
function sayUnowned(env: Env, record: HandoffRecord): void {
  const known = new Set([record.branch, ...(record.verifiedBranches ?? [])])
  const open: string[] = []
  for (const { branch } of record.verificationTargets ?? []) {
    if (known.has(branch)) continue
    const got = branchPulls(env.repo, branch)
    if (got.ok) open.push(...got.pulls.filter((pull) => pull.open && !pull.fork).map((pull) => `PR ${pull.number}`))
    else open.push(`${mask(branch, readPrivateWords())} 의 PR(조회 실패)`)
  }
  if (open.length === 0) return
  // 되돌려 보낸 기능이면 상대가 띄운 worker 의 PR 은 상대가 다시 맡는다. 어느 PR 인지는 이 맥이 알 수 없다
  const returning = readRecords(env.repo).some((r) => r.role === "receive" && r.peer.id === env.peer.id && issueKey(r.issue) === issueKey(record.issue))
  const state = returning ? "가 띄운 worker 의 PR 이 아니면 자동으로 맡지 않는다" : "도 자동으로 맡지 않는다"
  const check = returning ? "직접 띄운 worker 의 PR 인지 확인하고, 아니면 " : ""
  say(
    `HANDOFF-UNOWNED ${record.id} ${open.join(", ")} 은 이 맥이 더 머지하지 않고 ${env.peer.environment} ${state}. 다음: ${env.peer.environment} 에서 ${check}그 브랜치의 worker 를 띄우거나 \`orch queue merge <PR>\` 로 직접 건다`,
  )
}

// 넘길 검증 기록. 잠금 안에서 읽어 쓰는 중인 사건을 놓치지 않는다. 사건의 이유와 근거는 사람이 쓴 글이고 메시지에서는 인코딩돼 경계 검사가 보지 못하므로 여기서 비공개 낱말을 본다
function verificationsOf(repo: string, targets: readonly VerificationTarget[]): BranchRecord[] {
  const records: BranchRecord[] = []
  for (const { branch } of targets) {
    let events: BranchRecord["events"]
    try {
      events = withVerificationLock(repo, branch, (record) => record.events ?? [])
    } catch (e) {
      throw new Refused(`${branch} 의 독립 검증 기록을 읽지 못해 보내지 않는다: ${(e as Error).message}`)
    }
    if (!hasVerification(events)) continue
    const words = readPrivateWords()
    if (matchedEntry(branch, words) !== null) throw new Refused(`함께 넘길 브랜치 이름(${mask(branch, words)})에 비공개 낱말이 있어 보내지 않는다`)
    if (matchedEntry(JSON.stringify(events), words) !== null) throw new Refused(`${branch} 의 독립 검증 기록에 비공개 낱말이 있어 보내지 않는다`)
    records.push({ branch, events })
  }
  return records
}

// 받은 검증 기록을 저장한다. 하나라도 저장하지 못하면 false 다. 앞에서 저장한 브랜치는 다시 받아도 바뀌지 않는다
function saveVerifications(env: Env, m: HandoffMessage, messageId: string): boolean {
  for (const { branch, events } of m.verifications ?? []) {
    try {
      receiveVerification(env.repo, branch, events)
    } catch (e) {
      // 틱마다 다시 실패할 수 있어 첫 실패만 알림 줄로 낸다
      const key = `${messageId}:verification`
      say(`${noticed.has(key) ? "HANDOFF-WAIT" : "HANDOFF-VERIFICATION-WAIT"} ${m.id} ${branch} 의 독립 검증 기록을 저장하지 못해 맡지 않았다: ${(e as Error).message}. 다음 --sync 에서 다시 받는다`)
      noticed.add(key)
      return false
    }
  }
  return true
}

// ---- 송신 ----

export type SendResult = { code: 0 | 1; id: string | null }

// 넘기거나 준비하는 일을 부르고, 그 기능의 대기 항목을 클라우드에서 시작하지 않게 한다. 인계 잠금 안에서 부르며, 인계를 보내는 자리는 모두 이것을 거친다.
// 항목은 먼저 읽는다. 보내다 실패해도 기록이 남았으면 다시 보내므로 넘긴 것으로 본다.
// sent 가 참인 결과면 그 기능의 대기 항목을 지운다. 남기면 자리가 났을 때 보낸 맥에서도 시작한다.
// 준비만 했거나 보내지 못했으면 취소할 수 있어 남긴다. 자동 분배는 다시 보내기까지 스스로 하므로 sent 를 주지 않고 따로 지운다
// captured 와 같고, 잠금을 기다리는 일이 든 함수를 받는다. 끝날 때까지 say 를 바꿔 두므로 저장소의 인계 잠금 안에서 하나씩만 부른다
export async function capturedAsync<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = []
  const before = say
  say = (line) => {
    lines.push(line)
  }
  try {
    return { value: await fn(), lines }
  } finally {
    say = before
  }
}

export async function handingOver<T>(env: Env, itemId: string, act: () => T | Promise<T>, sent: (value: T) => boolean = () => false): Promise<T> {
  const given = findItem(env, itemId)
  let handed = false
  try {
    const value = await act()
    handed = sent(value)
    return value
  } finally {
    if (given && activeHandoff(env.repo, itemId, given.issue)) await keepOffCloud(env.repo, { ids: [itemId, ...absorbedIds(given)], issue: given.issue, branch: given.branch })
    // 클라우드에서만 시작하는 항목은 위에서 결과가 붙어 남고, 루프가 한 번 알린 뒤 뺀다
    if (handed) for (const id of [itemId, ...(given ? absorbedIds(given) : [])]) await dropLaunchWaitsOfItem(env.repo, id)
  }
}

// 인계 번호마다 원본 항목이 흡수한 항목의 id. finishSend 가 원본을 내리기 전에 적고, 같은 --sync 의 dropHandedWaits 가 읽는다
const absorbedOf = new Map<string, string[]>()

// 보낸 것이 확인된 인계보다 먼저 등록한 대기 항목을 지운다. 상대에게 닿고도 전송이 실패로 끝났거나 보낸 직후 끊기면 handingOver 가 지우지 못한다.
// 인계 뒤에 등록한 항목은 되돌아온 기능의 새 요청일 수 있어 둔다
async function dropHandedWaits(repo: string): Promise<void> {
  const sends = readRecords(repo).filter((r) => r.role === "send" && (r.state === "sent" || r.state === "done"))
  const handed = (row: LaunchWait) =>
    !row.outcome && row.claimedAt === undefined && row.item !== undefined && sends.some((r) => [r.item, ...(absorbedOf.get(r.id) ?? [])].includes(row.item!) && row.registeredAt < recordedAtOf(r))
  if (!launchWaits(repo).some(handed)) return
  await editLaunchWaits(repo, (rows) => {
    for (let at = rows.length - 1; at >= 0; at--) if (handed(rows[at])) rows.splice(at, 1)
  })
}

const featureOf = (item: Record<string, unknown>) => ({ ids: [item.id, ...absorbedIds(item)], issue: item.issue, branch: item.branch })

// 클라우드에서 도는 작업은 worker 줄이 없다. 넘기면 받은 맥이 같은 일을 다시 시작한다
function refuseCloud(repo: string, item: Record<string, unknown>): void {
  const feature = featureOf(item)
  const row = unfinishedClouds(repo).find((entry) => ofFeature(entry, feature))
  if (row) throw new Refused(`${item.id} 에 클라우드에서 끝나지 않은 작업(${row.id}, ${row.state})이 있다. PR 이 끝나거나 \`orch worker cloud-done --id ${row.id}\` 로 끝낸 뒤 넘긴다`)
}

// 흡수한 옛 id 는 회신 뒤 항목과 함께 지워진다. 옛 id 에 딸린 클라우드 기록을 지금 항목으로 고쳐, 되돌아온 기능을 다시 넘겨도 담당 판정(loop/pr-ownership.ts)이 알아보게 한다
function adoptAbsorbedClouds(repo: string, item: Record<string, unknown>): void {
  const old = absorbedIds(item)
  const absorbed = (row: { item: string | null }) => row.item !== null && old.includes(row.item)
  if (cloudRecords(repo).some(absorbed)) editCloudRecords(repo, (rows) => rows.filter(absorbed).forEach((row) => void (row.item = String(item.id))))
}

// 인계를 보낸다. 기록을 남기기 전의 거절은 Refused 로 던지고, 기록을 남긴 뒤의 실패는 HANDOFF-REFUSED 줄과 code 1, 인계 번호로 돌려준다.
// 부르는 쪽은 저장소 인계 잠금(lockFile) 안에서 부른다. auto 는 상주 루프가 넘긴 인계라는 표시다(새 기록에만 적는다)
export function sendHandoff(env: Env, itemId: string, on: string, summary: string | undefined, opts: { auto?: boolean; specs?: string[] } = {}): SendResult {
  const peer = peerOn(env, on)
  env = { ...env, peer }
  const item = findItem(env, itemId)
  if (!item) throw new Refused(`보드에 항목이 없다: ${itemId}`)
  if (typeof item.issue !== "string" || !item.issue) throw new Refused(`${itemId} 에 이슈 링크가 없다. 이슈를 연결한 항목만 맥 사이로 넘긴다`)
  checkRepo(env.repo, item.issue)
  const ctx = claimContext(env.repo, item.issue)
  let record = activeSend(env.repo, item.issue, itemId)
  if (record && record.peer.id !== peer.id) throw new Refused(`같은 이슈의 인계 ${record.id} 가 다른 상대(${record.peer.environment})로 진행 중이다`)
  // 이어 보내면 그 항목이 아니라 앞 인계의 본문이 가고, 회신도 앞 항목을 내린다
  if (record && record.state !== "preparing" && record.item !== itemId && findItem(env, record.item)) throw new Refused(`같은 이슈의 인계 ${record.id} 가 다른 항목(${record.item})으로 진행 중이다`)
  // 사람이 단 준비 표시는 사람이 보낸다. 루프의 자격 판단과 송신 사이에 생긴 표시를 루프가 가져가지 않는다
  if (opts.auto && record?.state === "preparing") throw new Refused(`${itemId} 에 사람이 단 인계 준비 표시 ${record.id} 가 있어 루프가 넘기지 않는다`)
  if (record && record.state !== "preparing") {
    if (summary !== undefined && summary.trim() !== record.summary) say(`HANDOFF-WAIT ${record.id} 앞 인계의 본문으로 다시 보낸다`)
  } else {
    if (summary === undefined) throw new Refused("--summary 로 지금까지 한 일과 다음 일을 한 문단으로 적는다")
    const problem = summaryProblem(summary)
    if (problem) throw new Refused(problem)
    refuseCloud(env.repo, item)
    // 사람 없는 인스턴스는 걸린 글을 사람이 잡아 줄 수 없다. 낱말 목록이 없으면 요약을 검사한 것으로 보지 않는다
    if (unattended() && readListedWords().length === 0) throw new Refused("사람 없는 인스턴스인데 비공개 낱말 목록이 없어 인계 요약을 보내지 않는다")
    const rows = Array.isArray(item.workers) ? (item.workers as Array<Record<string, unknown>>) : []
    const working = rows.filter((row) => row.status === "working").map((row) => row.worktree)
    if (working.length > 0) throw new Refused(`${itemId} 에 일하는 worker(${working.join(", ")})가 있다. 작업을 정리한 뒤 넘긴다`)
    const target = handoffCommit(env.repo, typeof item.branch === "string" ? item.branch : "")
    const state = formalClaims(readClaims(ctx).state, { login: ctx.login, mac: ctx.self.id })
    if (state.pending || !sameSide(state.holder, { login: ctx.login, mac: ctx.self.id })) throw new Refused(`이 맥이 맡은 이슈가 아니다(${claimText(state)})`)
    // 준비 표시(preparing)가 있으면 그 번호를 이어 쓴다. 다시 보내기의 30분은 송신을 시작한 지금부터 센다
    const link = readIssues(env.repo).items[itemId]
    const fromTask = link?.source === "task" && issueKey(link.issue) === issueKey(item.issue)
    const specs = opts.specs?.filter((text) => text !== "")
    const targets = verificationTargets(env, item, specs ?? [])
    // 보낼 수 없는 기록이면 인계 기록을 남기기 전에 멈춘다. 기록이 남으면 이 맥에서 그 검증을 더 적지 못한다
    verificationsOf(env.repo, targets)
    const ignored = ignoredToSend(env, itemId)
    record = {
      version: 1,
      id: record?.id ?? newHandoffId(),
      role: "send",
      state: "recorded",
      issue: item.issue,
      item: itemId,
      peer,
      branch: target.branch,
      commit: target.commit,
      summary: summary.trim(),
      messages: [],
      recordedAt: new Date().toISOString(),
      ...(opts.auto ? { auto: true } : {}),
      updatedAt: "",
      ...(fromTask ? { issueSource: "task" } : {}),
      ...(specs && specs.length > 0 ? { specs } : {}),
      ...(targets.length > 0 ? { verificationTargets: targets } : {}),
      ignoredSent: ignored,
    }
    writeRecord(env.repo, record)
  }
  adoptAbsorbedClouds(env.repo, item)
  // 사람이 다시 보냈으면 이번에도 회신이 없을 때 다시 알린다
  if (!opts.auto && record.messageVersion === 2) delete record.noticedAt
  try {
    // 장부에 적지 못하면 상한을 세지 못한다. 넘김 댓글과 전송 전에 멈춘다
    recordSend({ instance: peer.id, repo: repoKey(env.repo), item: itemId, issue: record.issue, handoff: record.id })
    return { code: deliver(env, record, itemId, ctx), id: record.id }
  } catch (e) {
    if (!(e instanceof Refused) && !(e instanceof ClaimError)) throw e
    say(`HANDOFF-REFUSED ${e.message}`)
    return { code: 1, id: record.id }
  }
}

// 기록이 남은 인계의 넘김 댓글, 보드 표시, 전송. 다시 보내기도 같은 길이다
function deliver(env: Env, record: HandoffRecord, itemId: string, ctx: ClaimContext): 0 | 1 {
  // 옛 버전이 만든 기록에는 목록이 없다
  if (!record.verificationTargets) {
    const targets = verificationTargets(env, findItem(env, itemId) ?? {}, record.specs ?? [])
    if (targets.length > 0) {
      record.verificationTargets = targets
      writeRecord(env.repo, record)
    }
  }
  const verifications = verificationsOf(env.repo, record.verificationTargets ?? [])
  if (verifications.length > 0) {
    record.messageVersion = 2
    record.verifiedBranches = verifications.map((v) => v.branch)
  }
  const ignored = ignoredToSend(env, itemId)
  // 재시도에서 받는 맥이 이미 맡았으면 넘김 댓글 없이 요청만 다시 보낸다
  const now = readClaims(ctx).state
  const taken = !now.pending && !now.short && now.holder?.mac === env.peer.id
  const over = taken ? { ok: true as const, state: now } : handOverIssue(ctx, { id: env.peer.id, name: env.peer.environment }, record.id)
  if (!over.ok) throw new Refused(`넘김 댓글을 달지 못했다: ${over.reason}. 인계 기록 ${record.id} 는 남았다`)
  boardSet(env, itemId, { handoff: record.id, claim: claimText(over.state) })
  // 재전송도 지금 보드의 PR 줄을 읽는다. 기록에 남기지 않아 앞 전송 뒤의 머지가 다음 메시지에 들어간다
  const rows = handoffPrLinks(findItem(env, itemId))
  const request: HandoffMessage = {
    kind: "request",
    id: record.id,
    issue: record.issue,
    issueSource: record.issueSource,
    branch: record.branch,
    commit: record.commit,
    from: env.selfId,
    to: env.peer.id,
    summary: record.summary,
    ...(record.specs && record.specs.length > 0 ? { specs: record.specs } : {}),
    ...(rows.length > 0 ? { rows } : {}),
    ...(verifications.length > 0 ? { verifications } : {}),
  }
  // 다시 보낸 메시지를 상대가 보기 전에 되돌릴 수 있어, 매번 들어 있던 번호만 남긴다. 전송은 실패로 끝나도 닿았을 수 있어 보내기 전에 적는다. 옛 버전이 만든 기록은 앞에 무엇을 보냈는지 몰라 적지 않는다
  if (record.ignoredSent) {
    record.ignoredSent = record.ignoredSent.filter((pr) => ignored.includes(pr))
    writeRecord(env.repo, record)
  }
  const sent = sendMessage(env, request, ignoredField(env, record, ignored))
  if (!sent.ok) {
    if (record.messageVersion === 2) writeRecord(env.repo, record)
    say(`HANDOFF-REFUSED 인계 ${record.id} 를 보내지 못했다: ${sent.error}. 원본과 기록은 남았다. 같은 명령으로 다시 보낸다`)
    return 1
  }
  record.state = "sent"
  if (record.messageVersion === 2) record.sentAt = new Date().toISOString()
  writeRecord(env.repo, record)
  say(`HANDOFF-SENT ${itemId} ${record.id} ${env.peer.environment}`)
  sayUnowned(env, record)
  return 0
}

// ---- 인계 준비 표시 ----

function prepareHandoff(env: Env, itemId: string, on: string | undefined, cancel: boolean): number {
  // 표시를 지울 때는 상대를 적지 않아도 된다
  const peer = on === undefined ? env.peer : peerOn(env, on)
  const item = findItem(env, itemId)
  if (!item) throw new Refused(`보드에 항목이 없다: ${itemId}`)
  const issue = typeof item.issue === "string" ? item.issue : ""
  const active = readRecords(env.repo).filter((r) => !finished(r) && (r.item === itemId || (issue !== "" && r.issue === issue)))
  const preparing = active.find((r) => r.role === "send" && r.state === "preparing")
  if (cancel) {
    if (!preparing) throw new Refused(`${itemId} 에 지울 인계 준비 표시가 없다${active.length > 0 ? `. 진행 중인 인계 ${active[0].id} 는 전송한 뒤라 자동으로 풀지 않는다` : ""}`)
    removeRecord(env.repo, preparing.id)
    if (item.handoff === preparing.id) boardSet({ ...env, peer }, itemId, { handoff: "" })
    say(`HANDOFF-PREPARE-CANCELLED ${itemId} ${preparing.id}`)
    return 0
  }
  if (preparing) {
    if (preparing.peer.id !== peer.id) throw new Refused(`${itemId} 의 인계 준비 표시 ${preparing.id} 가 다른 상대(${preparing.peer.environment})로 있다. --prepare --cancel 로 지운 뒤 다시 단다`)
    if (item.handoff !== preparing.id) boardSet({ ...env, peer }, itemId, { handoff: preparing.id })
    say(`HANDOFF-PREPARED ${itemId} ${preparing.id} ${peer.environment}`)
    return 0
  }
  refuseCloud(env.repo, item)
  if (active.length > 0) throw new Refused(`${itemId} 에 끝나지 않은 인계 ${active[0].id} 가 있다`)
  const record: HandoffRecord = {
    version: 1,
    id: newHandoffId(),
    role: "send",
    state: "preparing",
    issue,
    item: itemId,
    peer,
    branch: typeof item.branch === "string" ? item.branch : "",
    commit: "",
    summary: "",
    messages: [],
    updatedAt: "",
  }
  writeRecord(env.repo, record)
  boardSet({ ...env, peer }, itemId, { handoff: record.id })
  say(`HANDOFF-PREPARED ${itemId} ${record.id} ${peer.environment}`)
  return 0
}

// ---- 되돌림 ----

function worktreeOf(repo: string, branch: string): string | null {
  const listed = git(repo, ["worktree", "list", "--porcelain"])
  if (listed.code !== 0) throw new Refused(`워크트리 목록을 읽지 못했다: ${listed.stderr.trim()}`)
  const block = listed.stdout.split("\n\n").find((b) => b.split("\n").includes(`branch refs/heads/${branch}`))
  return (block && /^worktree (.+)$/m.exec(block)?.[1]) || null
}

// local 에는 있고 origin 에는 없는 커밋의 메시지, 파일 이름, 더한 줄을 비공개 낱말 검사에 넣는다. 읽지 못하면 null 이다.
// origin 에 없는 커밋은 GitHub 브랜치의 끝(remote. 로컬에 그 커밋이 있을 때)과 origin 의 원격 추적 브랜치에서 닿지 않는 커밋이다.
// 머지 커밋은 첫 부모와의 차이를 본다. 기준 브랜치를 머지했으면 그 내용도 검사에 들어가지만 이미 공개된 글이라 걸리지 않는다
function unpushedFindings(cwd: string, local: string, remote: string | null): Array<{ where: string; entry: number }> | null {
  const known = remote && git(cwd, ["cat-file", "-e", `${remote}^{commit}`]).code === 0 ? [remote] : []
  const range = [local, "--not", ...known, "--remotes=origin"]
  const read = (args: string[]) => git(cwd, ["-c", "core.quotePath=false", "log", ...args, ...range], { maxBuffer: 256 * 1024 * 1024 })
  const messages = read(["--format=%B"])
  const names = read(["--format=", "--name-only", "-z", "--no-renames", "--diff-filter=ACMT", "--diff-merges=first-parent"])
  const diff = read(["--format=", "-p", "-U0", "--text", "--no-textconv", "--no-color", "--no-ext-diff", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "--diff-merges=first-parent"])
  if (messages.code !== 0 || names.code !== 0 || diff.code !== 0) return null
  const words = readPrivateWords()
  return [...messageFindings(messages.stdout, words), ...nameFindings([...new Set(names.stdout.split(/[\0\n]/).filter(Boolean))], words), ...diffFindings(diff.stdout, words)]
}

// 브랜치 이름이 걸렸을 때의 안내. 로컬 이름만 고치면 보드의 옛 이름은 로컬에 없는 브랜치라 push 없이 넘어가므로 보드도 함께 고치게 한다.
// worker 줄의 브랜치를 고치는 명령은 worker-add 뿐이고, 그 명령은 줄을 작업 중으로, 그 브랜치를 대표로 바꾼다. 그래서 뒤의 두 명령으로 되돌린다.
// 대표 브랜치는 worker 를 멈추거나 worker-add 를 부르면 바뀌므로 멈추기 전의 이름(main)을 적는다. 비공개 낱말이 든 값은 채울 자리로 적는다
function renameGuide(env: Env, itemId: string, branch: string, main: string): string {
  const words = readPrivateWords()
  const shown = (value: string, blank: string): string => (mask(value, words) === value ? value : blank)
  const file = `--file "${shown(env.board, "<이 저장소의 보드 파일>")}"`
  const row = "--worktree <그 줄의 워크트리>"
  const back = main ? [`set ${itemId} --branch ${shown(main, "<원래 대표 브랜치>")}`] : []
  const steps = branch === main ? [`set ${itemId} --branch <새 이름>`] : [`worker-add ${itemId} <역할> ${row} --branch <새 이름>`, `worker-end ${itemId} done ${row}`, ...back]
  const where = branch === main ? "보드의 브랜치 칸" : "보드에서 그 브랜치를 쓴 worker 줄"
  return `. 브랜치 이름을 바꾸고 ${where}도 새 이름으로 고친 뒤 다시 부른다: ${steps.map((step) => `\`node <플러그인 폴더>/extensions/work-board/bin/board.ts ${step} ${file}\``).join(", ")}`
}

// 진행 중인 변경을 커밋하고 브랜치를 push 한다. 실패하면 원래 맥에 보낼 이유 낱말과 이 맥에 보일 글을 돌려준다. main 은 항목의 대표 브랜치다
function pushWork(env: Env, itemId: string, branch: string, main: string): { reason: ReturnReason; detail: string } | null {
  if (!branch) return null
  const path = worktreeOf(env.repo, branch)
  if (path) {
    const status = git(path, ["status", "--porcelain"])
    if (status.code !== 0) return { reason: "commit", detail: status.stderr.trim() }
    if (status.stdout.trim()) {
      const message = `wip: ${itemId} 원래 맥으로 되돌림`
      const added = git(path, ["add", "-A"])
      if (added.code !== 0) return { reason: "commit", detail: added.stderr.trim() }
      const words = readPrivateWords()
      const names = stagedNames(path)
      const diff = stagedDiff(path)
      const found = names === null || diff === null ? null : [...messageFindings(message, words), ...nameFindings(names, words), ...diffFindings(diff, words)]
      if (found === null || found.length > 0) {
        // 걸린 변경은 스테이징만 풀고 워크트리에 그대로 둔다. 걸린 자리는 이 맥의 출력에만 적는다
        git(path, ["reset", "-q"])
        return found === null ? { reason: "commit", detail: "스테이징한 변경을 읽지 못했다" } : { reason: "private-words", detail: findingsText(found) }
      }
      const committed = git(path, ["commit", "-q", "--no-verify", "-m", message])
      if (committed.code !== 0) return { reason: "commit", detail: (committed.stderr || committed.stdout).trim() }
      say(`HANDOFF-WIP ${itemId} ${git(path, ["rev-parse", "--short", "HEAD"]).stdout.trim()}`)
    }
  }
  const local = git(path ?? env.repo, ["rev-parse", "--verify", "--quiet", path ? "HEAD" : `refs/heads/${branch}`])
  if (local.code !== 0) return null
  const remote = remoteHead(env.repo, branch)
  if (remote === local.stdout.trim()) return null
  // 이번 push 로 공개될 커밋(worker 가 이미 만든 커밋 포함)을 모두 검사한다. 커밋 훅이 없었거나 그 뒤 목록이 바뀌었을 수 있다
  const found = unpushedFindings(path ?? env.repo, local.stdout.trim(), remote)
  if (found === null) return { reason: "commit", detail: "push 할 커밋을 읽지 못했다" }
  // 처음 push 하는 브랜치는 이름도 이번에 공개된다
  const words = readPrivateWords()
  const named = remote === null ? nameFindings([branch], words).map((one) => ({ ...one, where: `브랜치 이름 ${mask(branch, words)}` })) : []
  if (named.length + found.length > 0) return { reason: "private-words", detail: `${findingsText([...named, ...found])}${named.length > 0 ? renameGuide(env, itemId, branch, main) : ""}` }
  const pushed = git(path ?? env.repo, ["push", "-q", "origin", `${path ? "HEAD" : `refs/heads/${branch}`}:refs/heads/${branch}`])
  return pushed.code === 0 ? null : { reason: "push", detail: pushed.stderr.trim().replace(/\s*\n\s*/g, " ") }
}

// 넘겨받은 기능을 넘긴 맥으로 되돌린다. 머리 주석의 「--return」 순서다. 부르는 쪽은 저장소 인계 잠금 안에서 부른다
export function returnHandoff(env: Env, itemId: string, runId: string | undefined): number {
  const item = findItem(env, itemId)
  if (!item) throw new Refused(`보드에 항목이 없다: ${itemId}`)
  const issue = typeof item.issue === "string" ? item.issue : ""
  const received = readRecords(env.repo)
    .filter((r) => r.role === "receive" && (r.item === itemId || (issue !== "" && r.issue === issue)))
    .sort((a, b) => recordedAtOf(b) - recordedAtOf(a))[0]
  if (!received) throw new Refused(`${itemId} 는 넘겨받은 기능이 아니다(받은 인계 기록이 없다). 다른 인스턴스로 넘기려면 --on 으로 보낸다`)
  if (!finished(received)) throw new Refused(`받은 인계 ${received.id} 의 회신이 아직 끝나지 않았다. --sync 로 받기를 마친 뒤 되돌린다`)
  if (!received.pullRequestedAt) throw new Refused(`받은 인계 ${received.id} 에 맥의 가져오기 요청이 없다. 되돌림은 맥에서 \`orch board handoff --pull ${received.id}\` 로 요청한다`)
  const peer = env.peers.find((p) => p.id === received.peer.id)
  if (!peer) throw new Refused(`받은 인계 ${received.id} 의 상대(${received.peer.id})가 이 저장소에 등록한 상대가 아니다`)
  env = { ...env, peer }
  // 같은 이유는 원래 맥에 한 번만 알린다. 커밋과 push 실패는 다음 --sync 가 이어 가며 같은 이유로 다시 실패할 수 있다
  const fail = (reason: ReturnReason, detail: string): number => {
    const again = received.pullFailedReason === reason
    const sent = again ? { ok: true as const } : sendText(env, formatReturnFailed({ id: received.id, from: env.selfId, to: peer.id, reason }))
    if (sent.ok && !again) {
      received.pullFailedReason = reason
      writeRecord(env.repo, received)
    }
    // 같은 이유로 다시 실패했으면 알림 줄(HANDOFF-RETURN-FAILED) 대신 기록 줄로 낸다. 상주 루프가 틱마다 같은 실패로 코디네이터를 깨우지 않게 한다
    if (again) say(`HANDOFF-WAIT ${itemId} 되돌림을 다시 해 봤지만 같은 이유로 실패했다: ${RETURN_REASONS[reason]}${detail ? `: ${detail}` : ""}`)
    else say(`HANDOFF-RETURN-FAILED ${itemId} ${received.id} ${RETURN_REASONS[reason]}${detail ? `: ${detail}` : ""}${sent.ok ? "" : `. 원래 맥에 알리지도 못했다: ${sent.error}`}`)
    return 1
  }
  const done = (code: number): number => {
    if (code === 0) {
      received.pullDoneAt = new Date().toISOString()
      writeRecord(env.repo, received)
    }
    return code
  }
  // 제외한 PR 을 읽지 못하면 다시 보내기도 거절된다. worker 를 멈추기 전에 보고 원래 맥에 알린다
  try {
    ignoredToSend(env, itemId)
  } catch (e) {
    if (!(e instanceof Refused)) throw e
    return fail("verification", e.message)
  }
  // 앞 호출이 송신까지 갔으면 같은 인계를 다시 보낸다
  const sending = activeSend(env.repo, issue, itemId)
  if (sending && sending.state !== "preparing") return done(sendHandoff(env, itemId, peer.id, undefined).code)
  if (unattended() && readListedWords().length === 0) return fail("no-word-list", "")
  // worker 를 멈추기 전에 검증 기록을 보낼 수 있는지 본다
  try {
    verificationsOf(env.repo, verificationTargets(env, item, []))
  } catch (e) {
    if (!(e instanceof Refused)) throw e
    return fail("verification", e.message)
  }
  if (!sending) prepareHandoff(env, itemId, peer.id, false)
  for (const row of (Array.isArray(item.workers) ? (item.workers as Array<Record<string, unknown>>) : []).filter((r) => r.status === "working")) {
    const dispatch = typeof row.dispatch === "string" ? row.dispatch : null
    // worker-list 는 Run 하나만 낸다. 코디네이터가 다시 떠 Run 이 바뀌었을 수 있어 그 worker 를 띄운 Run 으로 찾는다
    const stopped = stopWorker({ board: env.board, item: itemId, row: { dispatch, worktree: String(row.worktree) }, run: (dispatch ? readLaunch(env.repo, dispatch)?.run : null) ?? runId })
    if (!stopped.ok) throw new Refused(`${itemId} 의 worker(${String(row.worktree)})를 멈추지 못했다: ${stopped.error}. 준비 표시는 남겼다. 같은 명령으로 다시 한다`)
    say(`HANDOFF-STOPPED ${itemId} ${String(row.worktree)}`)
  }
  // 한 항목에 브랜치가 다른 worker(구현과 후속)가 함께 있을 수 있다. 인계 메시지는 대표 브랜치 하나만 전하므로 나머지도 push 하고 요약에 이름을 적는다.
  // 다시 부를 때는 worker 줄이 이미 끝난 상태라 일하는 줄만이 아니라 모든 줄의 브랜치를 본다
  const main = typeof item.branch === "string" ? item.branch : ""
  const others = [...new Set((Array.isArray(item.workers) ? (item.workers as Array<Record<string, unknown>>) : []).map((r) => (typeof r.branch === "string" ? r.branch : "")))].filter(
    (b) => b && b !== main,
  )
  for (const branch of [main, ...others]) {
    const failed = pushWork(env, itemId, branch, main)
    if (failed) return fail(failed.reason, failed.detail)
  }
  if (others.length === 0) return done(sendHandoff(env, itemId, peer.id, PULL_SUMMARY).code)
  say(`HANDOFF-PUSHED ${itemId} ${others.join(", ")}`)
  // 요약에 넣을 수 없는 이름(길이 한도를 넘거나 비공개 낱말이 든 것)은 수만 적는다
  const summaryOf = (names: string[]): string => {
    const rest = others.length - names.length
    return `${PULL_SUMMARY} 함께 push 한 브랜치: ${names.join(", ")}${rest > 0 ? `${names.length > 0 ? " 외 " : ""}${rest}개` : ""}.`
  }
  const fits = (names: string[]): boolean => summaryProblem(summaryOf(names)) === null
  const told = fits(others) ? others : others.reduce<string[]>((kept, name) => (fits([...kept, name]) ? [...kept, name] : kept), [])
  return done(sendHandoff(env, itemId, peer.id, summaryOf(told)).code)
}

// ---- 수신 ----

// done 은 읽은 것으로 적는다. retry 는 다음 --sync 에서 다시 본다. held 는 거절했지만 상대 등록이나 머신 정책을 고치면 결과가 바뀌어 다시 본다(알림은 한 번만)
type Outcome = "done" | "retry" | "held"
// --sync 가 이미 알린 held 메시지. syncHandoffs 가 읽고 쓴다
let noticed = new Set<string>()

function freeItemId(env: Env, base: string): string {
  const ids = new Set(readBoard(env.board).map((row) => String(row.id)))
  if (!ids.has(base)) return base
  let n = 2
  while (ids.has(`${base}-${n}`)) n++
  return `${base}-${n}`
}

// 받은 지시서 본문을 띄울 수 있게 저장한다. 하나면 spec-handoff-<번호>.md, 여럿이면 1부터 번호를 붙인다.
// 이름이 spec- 로 시작해야 상주 루프와 정리가 읽는다. handoff- 만 쓰면 마지막 PR 자동 머지에서 빠진다.
// 보드 항목과 절대 경로 공통 지시서는 이 맥에 맞추고, 같은 내용이면 덮어쓴다.
function saveHandoffSpecs(repo: string, id: string, specs: string[] | undefined, itemId: string): string[] {
  if (!specs || specs.length === 0) return []
  const dir = ensure("specs", repo)
  const common = commonFile(repo)
  return specs.map((text, index) => {
    const file = join(dir, specs.length === 1 ? `spec-handoff-${id}.md` : `spec-handoff-${id}-${index + 1}.md`)
    writeFileSync(file, retargetReceivedSpec(text, itemId, common, repo))
    return file
  })
}

// 저장소 안 상대 경로만 기능 폴더로 쓴다. 절대 경로와 홈 경로는 이 맥의 다른 파일일 수 있다
function featureFolder(spec: string | undefined): { folder: string; spec: string } | null {
  if (!spec || spec.startsWith("~") || isAbsolute(spec)) return null
  const rel = spec.replace(/^\.\//, "").replaceAll("\\", "/")
  if (!rel || rel.split("/").some((part) => part === "" || part === "..")) return null
  const folder = rel.split("/").slice(0, -1).join("/")
  return folder ? { folder, spec: rel } : null
}

function showFile(repo: string, commit: string, file: string): string | null {
  const shown = git(repo, ["show", `${commit}:${file}`])
  return shown.code === 0 ? shown.stdout : null
}

// 설계를 읽을 커밋. 브랜치 없는 인계는 저장소의 기본 브랜치다. 기본 브랜치는 origin/HEAD 로 알고, 알 수 없거나 원격에서 지워졌으면 main 으로 본다. 이 맥에 없으면 받아 온다.
// 이름만 적으면 git 이 이름이 같은 태그를 먼저 받으므로 브랜치는 전체 이름으로 받는다. 브랜치를 모르면 커밋 id 로 받는다
function designCommit(repo: string, branch: string, commit: string): string | null {
  if (commit) {
    if (git(repo, ["cat-file", "-e", `${commit}^{commit}`]).code !== 0) git(repo, ["fetch", "--quiet", "origin", branch ? `refs/heads/${branch}` : commit])
    const sha = git(repo, ["rev-parse", "--verify", "-q", `${commit}^{commit}`])
    return sha.code === 0 ? sha.stdout.trim() : null
  }
  const fetched = (name: string) => retryRefLock(() => git(repo, ["fetch", "--quiet", "origin", baseRefspec(name)])).code === 0
  const base = defaultBase(repo) ?? "main"
  // origin/HEAD 는 원격에서 지워진 옛 기본 브랜치를 가리킬 수 있다. 원격에 없다고 확인된 때만 main 을 받아 먼저 읽는다.
  // 연결 오류나 잠금으로 받지 못한 것이면 전에 받아 둔 기본 브랜치를 읽는다
  const gone = !fetched(base) && base !== "main" && remoteBranch(repo, base) === false
  if (gone) fetched("main")
  for (const name of gone ? ["main", base] : [base, "main"]) {
    const sha = git(repo, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${name}^{commit}`])
    if (sha.code === 0) return sha.stdout.trim()
  }
  return null
}

// 보내는 쪽 PR 줄에서 번호와 PR 번호와 머지 여부만 고른다. 경로와 표에서 빠진 줄은 보내지 않는다
function handoffPrLinks(item: Record<string, unknown> | undefined): HandoffPrLink[] {
  const links: HandoffPrLink[] = []
  for (const row of prRowsOf(item)) {
    if (typeof row.number !== "number" || !Number.isInteger(row.number) || row.number < 1) continue
    for (const pr of row.prs) {
      if (!Number.isInteger(pr.number) || pr.number < 1) continue
      links.push({ number: row.number, pr: pr.number, merged: pr.merged === true })
    }
  }
  return links
}

// 항목의 단계 줄에 기능 단계가 이미 있는가
function itemHasFeatureStage(item: Record<string, unknown> | undefined): boolean {
  if (!item) return false
  for (const key of ["details", "next"]) {
    const value = item[key]
    const lines = Array.isArray(value) ? value : String(value ?? "").split("\n")
    for (const line of lines) {
      const text = String(typeof line === "string" ? line : ((line as { text?: unknown })?.text ?? ""))
      if (featureStageOfLine(text)) return true
    }
  }
  return false
}

// 첫 단계가 설계나 구현 1이 아니면 새 항목은 그 단계 줄이 있어야 시작한다. PR 줄이 있는 지시서는 줄을 유지할 때만 건너뛴다
function receivedStageLabel(text: string): string | null {
  const read = readSpecFrontmatter(text)
  if (read.format !== "frontmatter" || !read.meta.loop.stages) return null
  const first = parseFeatureStages(read.meta.loop.stages)?.[0]
  if (!first || first.name === "technical-design" || (first.name === "implementation" && first.part === 1)) return null
  return featureStageText(first)
}

function addReceivedStage(env: Env, itemId: string, label: string): void {
  if (itemHasFeatureStage(findItem(env, itemId))) return
  const added = boardCall(env, { kind: "step-add", id: itemId, text: `기능 ${label}` })
  say(added.ok ? `HANDOFF-STAGE ${itemId} 기능 단계 ${label} 줄을 만들었다` : `HANDOFF-STAGE ${itemId} 기능 단계 ${label} 줄을 만들지 못했다: ${added.error}`)
}

function restoreReceivedStage(env: Env, itemId: string, files: string[]): void {
  if (itemHasFeatureStage(findItem(env, itemId))) return
  for (const file of files) {
    const text = readFileSync(file, "utf8")
    const read = readSpecFrontmatter(text)
    if (read.format !== "frontmatter" || read.meta.board.pr_row !== undefined) continue
    const label = receivedStageLabel(text)
    if (!label) continue
    addReceivedStage(env, itemId, label)
    return
  }
}

// 보낸 쪽 PR 줄 번호는 받은 항목에 없다. 기준 브랜치 설계 표로 줄을 만들고, 표에 없는 번호는 지시서에서 뺀다.
// links 가 있으면 만든 줄에 그 PR 을 걸고 머지된 줄은 머지로 적는다
function restoreReceivedPrRows(env: Env, record: HandoffRecord, files: string[], links: HandoffPrLink[] | undefined, again: boolean): void {
  const targets = files.flatMap((file) => {
    const read = readSpecFrontmatter(readFileSync(file, "utf8"))
    if (read.format !== "frontmatter" || read.meta.board.pr_row === undefined) return []
    return [{ file, row: read.meta.board.pr_row, spec: read.meta.loop.spec }]
  })
  if (targets.length === 0) return
  const sha = designCommit(env.repo, record.branch, record.commit)
  const plans = targets.map((target) => {
    const located = featureFolder(target.spec)
    const docs = sha && located ? { design: showFile(env.repo, sha, `${located.folder}/design.md`), spec: showFile(env.repo, sha, located.spec) } : null
    const table = docs && (docs.design !== null || docs.spec !== null) ? tableOfDocs(docs.design, docs.spec) : null
    const kept = Boolean(sha && table?.kind === "valid" && table.rows.some((row) => row.number === target.row))
    return { target, located, docs, table, kept }
  })
  // 표를 적용하면 줄이 모두 머지된 항목은 done 이 되고 step-add 가 거절된다. 뺄 줄의 단계 줄은 적용보다 먼저 만든다
  for (const plan of plans) {
    if (plan.kept) continue
    const label = receivedStageLabel(readFileSync(plan.target.file, "utf8"))
    if (label) addReceivedStage(env, record.item, label)
  }
  // 적을 줄을 정하지 못한 PR 이다. 지시서가 여럿이어도 한 번만 알린다
  const unplaced = new Set<number>()
  for (const plan of plans) {
    const { target, located, docs, table } = plan
    if (sha && table?.kind === "valid") {
      // 맡은 뒤 재설계로 표가 바뀌었을 수 있다. 다시 온 인계의 옛 표로 덮으면 새로 생긴 줄이 사라진다.
      // 이미 적용한 표를 두고 함께 온 PR 만 적는다. 메시지에는 번호만 있어 어느 표의 번호인지 모르므로, 두 표에서 번호와 이름이 같은 줄에만 적는다
      const before = findItem(env, record.item)
      const applied = before?.["pr-rows-design"]
      const keep = again && typeof applied === "string" && applied !== "" && !designNewer(env.repo, applied, sha)
      const now = keep && Array.isArray(before?.["pr-rows"]) ? (before["pr-rows"] as Array<{ number?: unknown; name?: unknown }>) : []
      const placed = !keep
        ? links
        : links?.flatMap((link) => {
            // 이미 걸린 PR 은 번호를 볼 필요 없이 그 줄에 적는다
            const held = rowsOfPr(before!, "", link.pr).flatMap((row) => row.number ?? [])
            if (held.length > 0) return held.map((number) => ({ ...link, number }))
            if (table.rows.some((old) => old.number === link.number && now.some((row) => row.number === old.number && String(row.name).trim() === old.name.trim()))) return [link]
            unplaced.add(link.pr)
            return []
          })
      const wrote = boardCall(env, {
        kind: "pr-rows-apply",
        id: record.item,
        prRows: JSON.stringify(table.rows),
        design: keep ? applied : sha,
        ...(placed && placed.length > 0 ? { links: JSON.stringify(placed) } : {}),
      })
      if (!wrote.ok) say(`HANDOFF-PR-ROWS ${record.item} PR 줄을 만들지 못했다: ${wrote.error}`)
    }
    const item = findItem(env, record.item)
    const rows = Array.isArray(item?.["pr-rows"]) ? (item["pr-rows"] as Array<{ number?: unknown }>) : []
    if (rows.some((row) => row.number === target.row)) {
      say(`HANDOFF-PR-ROWS ${record.item} 설계의 PR 나눔 표로 PR 줄 ${target.row} 을 맞췄다`)
      continue
    }
    const label = receivedStageLabel(readFileSync(target.file, "utf8"))
    if (label) addReceivedStage(env, record.item, label)
    try {
      writeFileSync(target.file, deleteSpecFrontmatter(readFileSync(target.file, "utf8"), ["board", "pr_row"]))
    } catch (e) {
      say(`HANDOFF-PR-ROWS ${record.item} 지시서의 PR 줄 ${target.row} 을 빼지 못했다: ${(e as Error).message}`)
      continue
    }
    const why = !sha
      ? "기준 브랜치를 읽지 못했다"
      : !located
        ? "기능 스펙 경로가 이 저장소 안이 아니다"
        : !docs || (docs.design === null && docs.spec === null)
          ? "설계 문서를 읽지 못했다"
          : !table || table.kind === "absent"
            ? "설계에 PR 나눔 표가 없다"
            : table.kind === "invalid"
              ? `설계의 PR 나눔 표를 읽지 못했다. ${table.problems[0] ?? ""}`.trim()
              : `표에 PR 줄 ${target.row} 이 없다`
    say(`HANDOFF-PR-ROWS ${record.item} ${why}. 지시서에서 PR 줄 ${target.row} 을 뺐다`)
  }
  if (unplaced.size > 0) say(`HANDOFF-PR-ROWS ${record.item} 재설계로 줄이 바뀌어 PR ${[...unplaced].map((pr) => `#${pr}`).join(", ")} 을 적지 않았다. 맞는 줄에 직접 적는다`)
}

async function receiveRequest(env: Env, m: ReceivedHandoff, messageId: string): Promise<Outcome> {
  let record = readRecord(env.repo, m.id)
  if (record && record.role !== "receive") return skip(messageId, `인계 ${m.id} 는 이 맥이 보낸 인계다`, "done")
  if (m.to !== env.selfId) return skip(messageId, `받는 맥(${m.to})이 이 맥(${env.selfId})이 아니다`, "held")
  // 장치나 터미널로 확인한 상대와 본문이 적은 보낸 맥이 다르면 어느 쪽이 맞는지 알 수 없다
  if (m.from !== env.peer.id) return skip(messageId, `본문의 보낸 맥(${m.from})이 등록한 상대(${env.peer.id})가 아니다`, "held")
  const issue = parseIssueUrl(m.issue)
  if (!issue) return skip(messageId, `이슈 주소가 틀렸다: ${m.issue}`, "done")
  const here = repoIdentity(env.repo)
  if (!here) {
    say(`HANDOFF-WAIT ${m.id} 이 저장소의 origin 을 읽지 못했다. 다음 --sync 에서 다시 본다`)
    return "retry"
  }
  if (issue.repo.toLowerCase() !== here) return skip(messageId, `이슈 저장소(${issue.repo})가 이 저장소의 origin(${here})과 다르다`, "done")
  if (record) {
    if (!saveVerifications(env, m, messageId)) return "retry"
    if (m.verifications) record.verifiedBranches = m.verifications.map((v) => v.branch)
    if (!record.messages.includes(messageId)) record.messages.push(messageId)
    writeRecord(env.repo, record)
    adoptIgnored(env, record, m.ignored)
    adoptReceivedSpecs(env, record, m, record.state !== "registered")
    // 같은 인계가 다시 왔다. 회신까지 끝났으면 회신만 다시 보낸다
    if (finished(record)) return reply(env, record)
    return continueReceive(env, record)
  }
  const remote = m.branch ? remoteHead(env.repo, m.branch) : null
  if (m.branch && remote !== m.commit) {
    say(`HANDOFF-WAIT ${m.id} GitHub ${m.branch} 의 끝(${remote?.slice(0, 7) ?? "없음"})이 인계한 커밋(${m.commit.slice(0, 7)})과 다르다. 보낸 맥에 확인한다`)
    return "retry"
  }
  // 이 맥이 넘겼던 이슈가 돌아왔다. 받은 기록에 적고 넘김 장부의 그 줄을 끝낸다(되돌아온 기능은 상한에서 뺀다)
  const sentBefore = readRecords(env.repo).filter((r) => r.role === "send" && r.state !== "preparing" && issueKey(r.issue) === issueKey(m.issue))
  const items = readBoard(env.board) as Array<Record<string, unknown>>
  // 같은 이슈의 끝난 항목에 붙이면 받은 일이 끝난 것으로 보여 사라진다
  const existing = items.find((row) => row.issue === m.issue && row.status !== "done")
  if (existing) {
    // 원본 항목에 남은 표시가 이 맥이 보낸 인계면 되돌림이다. 회신을 처리하기 전에 되돌아와도 받는다.
    // 이슈에 이 요청 번호로 이 맥에 넘기는 댓글이 있을 때만이다. 확인되지 않은 요청이 원본 항목의 표시를 덮어쓰지 않게 한다
    const ownSend = sentBefore.some((r) => r.id === existing.handoff) && returnVerified(env, m)
    if (existing.handoff && existing.handoff !== m.id && !ownSend) {
      say(`HANDOFF-WAIT ${existing.id} 같은 이슈의 다른 인계(${existing.handoff})가 진행 중이라 받지 않았다. 코디네이터가 확인한다`)
      return "retry"
    }
    const rows = Array.isArray(existing.workers) ? (existing.workers as Array<Record<string, unknown>>) : []
    if (rows.some((row) => row.status === "working")) {
      say(`HANDOFF-WAIT ${existing.id} 같은 이슈를 이 맥에서 이미 작업 중이라 받지 않았다. 코디네이터가 확인한다`)
      return "retry"
    }
  }
  // 항목을 올리고 맡기 전에 저장한다. 기록 없이 맡으면 검증이 끝나지 않은 PR 을 이 맥이 머지한다
  if (!saveVerifications(env, m, messageId)) return "retry"
  const itemId = existing ? String(existing.id) : freeItemId(env, `issue-${issue.number}`)
  record = {
    version: 1,
    id: m.id,
    role: "receive",
    state: "registered",
    issue: m.issue,
    issueSource: m.issueSource,
    item: itemId,
    peer: env.peer,
    branch: m.branch,
    commit: m.commit,
    summary: m.summary,
    messages: [messageId],
    ...(m.verifications ? { verifiedBranches: m.verifications.map((v) => v.branch) } : {}),
    ...(sentBefore.length > 0 ? { returned: true } : {}),
    updatedAt: "",
  }
  // 보드 항목을 먼저 올린 뒤 기록을 남긴다. 항목 없이 기록만 남아 맡음까지 가는 일을 막는다
  ensureItem(env, record)
  writeRecord(env.repo, record)
  // 적지 못하면 던져 맡지 않는다. 다음 --sync 가 남긴 기록으로 이어 다시 적는다
  adoptIgnored(env, record, m.ignored)
  adoptReceivedSpecs(env, record, m)
  return continueReceive(env, record)
}

// 되돌아온 인계를 이 맥이 맡은 뒤 보낸 인계를 닫는다. 넘김 장부의 줄을 끝내고, 끝나지 않은 보낸 기록은 끝난 것으로 적는다.
// 늦게 온 회신은 끝난 기록이라 원본 항목을 내리지 않는다. 맡음 확인 전에 닫으면 위조한 요청 하나로 정상 송신이 끝난다
function closeReturnedSends(env: Env, record: HandoffRecord): void {
  if (!record.returned) return
  for (const sent of readRecords(env.repo)) {
    if (sent.role !== "send" || sent.state === "preparing" || issueKey(sent.issue) !== issueKey(record.issue)) continue
    endByHandoff(sent.id, "returned")
    for (const line of closeRelaysOfHandoff(env, sent.id)) say(line)
    const reclaimed = reclaimVerification(sent)
    if (sent.state === "done" && (!sent.pullRequestedAt || sent.pullSettledAt) && !reclaimed) continue
    sent.state = "done"
    sent.note ??= `인계 ${record.id} 로 되돌아왔다`
    if (sent.pullRequestedAt && !sent.pullSettledAt) sent.pullSettledAt = new Date().toISOString()
    writeRecord(env.repo, sent)
  }
}

// 되돌림 요청을 이슈 댓글로 확인한다. 읽기만 하고, 읽지 못하면 확인되지 않은 것으로 본다
function returnVerified(env: Env, m: HandoffMessage): boolean {
  try {
    const { pending } = readClaims(claimContext(env.repo, m.issue)).state
    return pending?.to === env.selfId && pending.handoff === m.id
  } catch {
    return false
  }
}

// 받은 지시서를 저장한 뒤 기능 단계 줄과 PR 줄을 받는 항목에 맞춘다. 어느 쪽이 실패해도 수신은 이어 간다.
// again 은 이미 맡은 인계가 다시 온 것이다
function adoptReceivedSpecs(env: Env, record: HandoffRecord, m: HandoffMessage, again = false): void {
  const files = saveHandoffSpecs(env.repo, m.id, m.specs, record.item)
  restoreReceivedStage(env, record.item, files)
  restoreReceivedPrRows(env, record, files, m.rows, again)
  // 기능 단계 줄과 PR 줄을 맞춘 뒤에도 단계가 없으면 기본 단계를 넣는다
  seedDefaultSteps(env.repo, env.board, record.item)
}

// 수신 항목을 올리거나 이어 쓴다. 이슈 제목을 읽지 못하면 이슈 번호로 제목을 대신한다
function ensureItem(env: Env, record: HandoffRecord): void {
  const existing = findItem(env, record.item)
  const branchFields: Fields = record.branch ? { branch: record.branch } : {}
  if (existing) {
    boardSet(env, record.item, { issue: record.issue, ...branchFields, handoff: record.id })
    return
  }
  const issue = parseIssueUrl(record.issue)!
  let title = `이슈 #${issue.number}`
  try {
    title = issueTitle(env.repo, issue) || title
  } catch {
    // 제목은 나중에 고칠 수 있다. 인계를 멈추지 않는다
  }
  boardSet(env, record.item, { title, issue: record.issue, ...branchFields, handoff: record.id }, { status: "wait", detail: [`인계 받음(${record.peer.environment}): ${record.summary}`] })
}

async function continueReceive(env: Env, record: HandoffRecord): Promise<Outcome> {
  if (!findItem(env, record.item)) {
    ensureItem(env, record)
    seedDefaultSteps(env.repo, env.board, record.item)
  }
  if (record.state === "registered") {
    let claimed: Awaited<ReturnType<typeof claimIssue>>
    try {
      claimed = await claimIssue(claimContext(env.repo, record.issue), record.id)
    } catch (e) {
      say(`HANDOFF-WAIT ${record.item} 맡음을 확인하지 못해 작업 대기로 둔다: ${(e as Error).message}`)
      return "retry"
    }
    boardSet(env, record.item, { claim: claimText(claimed.state) })
    if (!claimed.ok) {
      say(`HANDOFF-WAIT ${record.item} 맡음 댓글을 달지 못해 작업 대기로 둔다: ${claimed.reason}`)
      return "retry"
    }
    record.state = "claimed"
    writeRecord(env.repo, record)
  }
  closeReturnedSends(env, record)
  // 받은 이슈를 이슈 기록에 연결 상태로 적는다. 이 맥의 항목이 끝날 때 이슈 추적의 닫기 규칙이 닫는다. 실패는 다음 루프 틱의 이슈 동기화가 다시 한다
  try {
    const item = findItem(env, record.item)
    // 받는 도중에 이슈 칸이 바뀌었어도 받은 이슈로 적는다. 다음 틱이 바뀐 것을 알아본다
    if (item) for (const line of adoptLinkedIssue(env.repo, { ...item, issue: record.issue }, record.issueSource)) say(line)
  } catch (e) {
    say(`HANDOFF-WAIT ${record.item} 이슈 기록에 연결하지 못했다: ${(e as Error).message}. 다음 이슈 동기화가 다시 한다`)
  }
  return reply(env, record)
}

function reply(env: Env, record: HandoffRecord): Outcome {
  const sent = sendMessage(env, { kind: "reply", id: record.id, issue: record.issue, branch: record.branch, commit: record.commit, from: env.selfId, to: record.peer.id, summary: "" })
  if (!sent.ok) {
    say(`HANDOFF-WAIT ${record.item} 회신을 보내지 못했다: ${sent.error}. --sync 로 다시 보낸다`)
    return "retry"
  }
  if (record.state !== "replied") {
    record.state = "replied"
    writeRecord(env.repo, record)
    boardSet(env, record.item, { handoff: "" })
  }
  say(`HANDOFF-RECEIVED ${record.item} ${record.id}`)
  return "done"
}

// ---- 회신 받기(송신 정리) ----

function finishSend(env: Env, m: HandoffMessage, messageId: string): Outcome {
  const record = readRecord(env.repo, m.id)
  if (!record || record.role !== "send") return skip(messageId, `이 맥이 보낸 인계 ${m.id} 의 기록이 없다`, "done")
  if (record.state === "done") return "done"
  // 환경으로 알아보는 상대는 세션이 다시 떠 주소가 바뀔 수 있다. 기록의 주소가 아니라 상대 id 로 대조한다(보낸 장치는 --sync 가 이미 확인했다)
  if (record.peer.id !== env.peer.id || (!env.devices.has(env.peer.id) && record.peer.coordinator !== env.peer.coordinator)) return skip(messageId, "회신한 쪽이 지금 등록한 상대가 아니다", "held")
  if (m.to !== env.selfId) return skip(messageId, `회신의 받는 맥(${m.to})이 이 맥(${env.selfId})이 아니다`, "held")
  if (m.issue !== record.issue || m.from !== record.peer.id) return skip(messageId, "회신의 이슈나 보낸 맥이 인계 기록과 다르다", "done")
  const ctx: ClaimContext = claimContext(env.repo, record.issue)
  const { state } = readClaims(ctx)
  if (state.pending || state.short || state.holder?.mac !== record.peer.id) {
    say(`HANDOFF-WAIT ${record.item} 회신은 왔지만 이슈의 맡은 쪽이 아직 받는 맥이 아니다(${claimText(state)})`)
    return "retry"
  }
  // 두 맥이 다른 계정이면 넘긴 쪽 계정을 담당자에서 뺀다(담당자는 맡은 사람이다)
  if (state.holder.login.toLowerCase() !== ctx.login.toLowerCase()) assignee(ctx, false)
  const item = findItem(env, record.item)
  if (item?.handoff === record.id) {
    absorbedOf.set(record.id, absorbedIds(item))
    // 틱 사이에 이슈를 바꾼 항목이면 옛 이슈를 떼어 낸 것으로 남긴다. 남기지 않으면 항목이 사라진 뒤 옛 이슈가 닫힌다
    try {
      for (const line of noteDeletingLocked(env.repo, record.item, item)) say(line)
    } catch (e) {
      say(`HANDOFF-WAIT ${record.item} 이슈 기록에 내리는 항목의 상태를 남기지 못했다: ${(e as Error).message}`)
      return "retry"
    }
  }
  const deleted = boardCall(env, { kind: "del", id: record.item, ifHandoff: record.id })
  let note: string
  if (deleted.ok) note = "원본 항목을 내렸다"
  else if (deleted.refusal === "no-item") note = "원본 항목이 이미 없다"
  else if (deleted.refusal === "condition") note = "원본 항목이 바뀌어 남겼다"
  else {
    say(`HANDOFF-WAIT ${record.item} 원본 항목을 내리지 못했다: ${deleted.error}`)
    return "retry"
  }
  record.state = "done"
  record.note = note
  record.messages.push(messageId)
  writeRecord(env.repo, record)
  say(`HANDOFF-DONE ${record.item} ${record.id} ${note}`)
  return "done"
}

// then 은 거절마다 고른다. done 은 다시 보지 않고, held 는 다음 --sync 에서 다시 본다. 기본값을 두면 빠뜨린 거절이 조용히 끝난다
function skip(messageId: string, why: string, then: "done" | "held"): Outcome {
  // 보류했던 메시지가 끝 거절로 바뀌면 그 이유는 다시 알린다
  if (then === "done" || !noticed.has(messageId)) say(`HANDOFF-SKIP ${messageId} ${why}`)
  if (then === "held") noticed.add(messageId)
  return then
}

type InboxMessage = { id: string; subject?: string; body?: string; from_handle?: string; sequence?: number; [key: string]: unknown }

// 받은 메시지의 종류마다 다른 읽는 법과 거절 문구
type InboundKind<M> = {
  parse: (subject: string, body: string) => M | null
  malformed: string
  // 환경으로 알아보는 상대의 메시지만 받는가
  byDevice: boolean
  stranger: (from: string) => string
}
// 꼴, 보낸 쪽, 등록한 상대의 확인을 마친 메시지. 종류별 처리는 이것만 받는다
type Inbound<M> = { messageId: string; sequence: number; message: M; peer: Peer; terminal: string }

const unregistered = (from: string) => `보낸 쪽(${from})이 이 저장소에 등록한 상대 코디네이터가 아니다`
const HANDOFF: InboundKind<ReceivedHandoff> = { parse: parseReceived, malformed: "인계 메시지의 꼴이 틀렸다", byDevice: false, stranger: unregistered }
const ADDRESS: InboundKind<AddressMessage> = {
  parse: parseAddress,
  malformed: "주소 변경 메시지의 꼴이 틀렸다",
  byDevice: true,
  stranger: (from) => `보낸 쪽(${from})이 환경으로 알아보는 상대(머신 정책 match: "environment")가 아니라 주소를 바꾸지 않는다`,
}
const RETURN_FAILED: InboundKind<ReturnFailedMessage> = { parse: parseReturnFailed, malformed: "되돌림 실패 메시지의 꼴이 틀렸다", byDevice: false, stranger: unregistered }
const RELAY: InboundKind<RelayMessage> = { parse: parseRelay, malformed: "질문 전달 메시지의 꼴이 틀렸다", byDevice: false, stranger: unregistered }

// 받은 메시지를 확인하고, 통과한 것만 handle 에 넘긴다. 꼴과 로컬 메시지는 다시 봐도 같아 끝내고, 모르는 상대는 등록을 고치면 받을 수 있어 보류한다
function receive<M>(env: Env, row: InboxMessage, kind: InboundKind<M>, handle: (got: Inbound<M>) => Outcome | Promise<Outcome>): Outcome | Promise<Outcome> {
  const message = kind.parse(row.subject ?? "", row.body ?? "")
  if (!message) return skip(row.id, kind.malformed, "done")
  const from = senderOf(row)
  const sender = remoteSender(from)
  if (!sender) return skip(row.id, `보낸 쪽(${from || "없음"})이 다른 맥에서 온 메시지가 아니다`, "done")
  const peer = peerOfSender(env, sender)
  if (!peer || (kind.byDevice && !env.devices.has(peer.id))) return skip(row.id, kind.stranger(from), "held")
  return handle({ messageId: row.id, sequence: row.sequence ?? 0, message, peer, terminal: sender.terminal })
}

// 처리하다 난 오류는 알리고 다음 --sync 에서 다시 본다
async function waitOnError(label: string, run: () => Outcome | Promise<Outcome>): Promise<Outcome> {
  try {
    return await run()
  } catch (e) {
    say(`HANDOFF-WAIT ${label} ${(e as Error).message}`)
    return "retry"
  }
}

type Latest = Map<string, { sequence: number; terminal: string }>

// 주소 변경. 환경으로 알아보는 상대의 장치에서 온 것만 받아 저장소 경계 설정과 끝나지 않은 기록의 주소를 바꾼다
function applyAddress(env: Env, { message: m, peer, messageId, sequence }: Inbound<AddressMessage>, newest: Latest): Outcome {
  if (m.from !== peer.id || m.to !== env.selfId) return skip(messageId, "주소 변경의 보낸 맥이나 받는 맥이 등록한 값과 다르다", "held")
  // 보류했다가 다시 보는 옛 주소 변경은, 그 뒤에 온 그 상대의 메시지가 다른 터미널이면 새 주소를 되돌리지 않는다
  const latest = newest.get(peer.id)
  if (noticed.has(messageId) && latest && latest.sequence > sequence && latest.terminal !== m.coordinator) return "done"
  if (!adoptAddress(env, peer, m.coordinator)) {
    say(`HANDOFF-WAIT ${messageId} 저장소 경계 설정의 ${peer.id} 주소를 바꾸지 못했다. 다음 --sync 에서 다시 본다`)
    return "retry"
  }
  return "done"
}

// 환경으로 알아보는 상대의 코디네이터 주소를 새 값으로 바꾼다. 저장소 경계 설정과 그 상대의 끝나지 않은 인계 기록을 함께 바꾼다.
// 같은 값이면 아무것도 하지 않는다. 설정을 쓰지 못하면 false 다
function adoptAddress(env: Env, peer: Peer, coordinator: string): boolean {
  const before = peer.coordinator
  if (before === coordinator) return true
  if (!setRepoCoordinator(env.repo, peer.id, coordinator)) return false
  peer.coordinator = coordinator
  for (const record of readRecords(env.repo)) {
    if (finished(record) || record.peer.id !== peer.id || record.peer.coordinator === coordinator) continue
    record.peer = { ...record.peer, coordinator }
    writeRecord(env.repo, record)
  }
  // 그 상대에게 보내고 받음을 받지 못한 질문, 답, 닫힘 알림을 다음 relayTick 이 새 주소로 바로 다시 보낸다
  markResend(env, peer.id)
  say(`HANDOFF-ADDRESS ${peer.id} ${before} ${coordinator}`)
  return true
}

// 되돌림 실패 알림. 이 맥이 넘긴 인계의 상대가 보낸 것만 알린다
function returnFailed(env: Env, { message: m, peer, messageId }: Inbound<ReturnFailedMessage>): Outcome {
  const record = readRecord(env.repo, m.id)
  const missing = `이 맥이 그 상대로 보낸 인계 ${m.id} 의 기록이 없다`
  if (!record || record.role !== "send") return skip(messageId, missing, "done")
  if (record.peer.id !== peer.id || m.from !== peer.id || m.to !== env.selfId) return skip(messageId, missing, "held")
  if (record.pullRequestedAt && !record.pullSettledAt) {
    // 가져오기 요청에 대한 답이다. 커밋과 push 실패는 원격 인스턴스가 다음 --sync 에서 이어 가므로 요청을 다시 보내지 않는다
    record.pullSettledAt = new Date().toISOString()
    writeRecord(env.repo, record)
  }
  say(`HANDOFF-RETURN-FAILED ${record.item} ${m.id} ${peer.environment} 가 되돌리지 못했다: ${RETURN_REASONS[m.reason]}. 그 인스턴스의 코디네이터 세션에서 확인한다`)
  return "done"
}

// 인계 요청과 회신
function receiveHandoff(env: Env, { message: m, peer, messageId, sequence, terminal }: Inbound<ReceivedHandoff>, newest: Latest): Outcome | Promise<Outcome> {
  // 환경으로 알아보는 상대가 새 터미널에서 보냈으면 그 주소로 맞춘다. 걸린 기능 없이 다시 뜬 상대는 주소 변경을 보내지 않으므로 여기서 따라간다. 그 상대가 보낸 가장 나중 메시지일 때만 맞춘다
  if (env.devices.has(peer.id) && sequence >= (newest.get(peer.id)?.sequence ?? 0) && /^term_[\w-]+$/.test(terminal) && m.from === peer.id && m.to === env.selfId && !adoptAddress(env, peer, terminal))
    throw new Error(`저장소 경계 설정의 ${peer.id} 주소를 바꾸지 못했다. 다음 --sync 에서 다시 본다`)
  return m.kind === "request" ? receiveRequest({ ...env, peer }, m, messageId) : finishSend({ ...env, peer }, m, messageId)
}

// 받은편지함의 인계 요청과 회신을 처리한다. 부르는 쪽은 저장소 인계 잠금(lockFile) 안에서 부른다
export async function syncHandoffs(env: Env, runId: string, opts: { relayOnly?: boolean } = {}): Promise<number> {
  const inbox = orcaJson<{ messages?: InboxMessage[] }>(["orchestration", "inbox", "--terminal", `run:${runId}`, "--limit", "500"])
  if (!inbox.ok) throw new ClaimError(`받은편지함을 읽지 못했다: ${inbox.error}`)
  const listed = inbox.data?.messages
  if (!Array.isArray(listed)) throw new ClaimError("받은편지함을 읽지 못했다: 응답에 메시지 목록이 없다")
  const seen = readSeen(env.repo)
  noticed = readNoticed(env.repo)
  const messages = [...listed].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
  let handled = 0
  const touched = new Set<string>()
  // 상대마다 받은편지함에서 가장 나중에 온 orch 메시지의 순서. 다음 --sync 로 미룬 옛 요청이 그 뒤에 받은 새 주소를 옛 터미널로 되돌리지 않게 한다
  const newest: Latest = new Map()
  for (const row of messages) {
    const sender = (row.subject ?? "").startsWith("[orch ") ? remoteSender(senderOf(row)) : null
    const peer = sender ? peerOfSender(env, sender) : undefined
    if (peer && (row.sequence ?? 0) >= (newest.get(peer.id)?.sequence ?? 0)) newest.set(peer.id, { sequence: row.sequence ?? 0, terminal: sender!.terminal })
  }
  for (const row of messages) {
    const subject = row.subject ?? ""
    if (seen.has(row.id)) continue
    let outcome: Outcome
    if (isRelaySubject(subject)) outcome = await receive(env, row, RELAY, (got) => relayMessage(env, got, runId, Boolean(opts.relayOnly)))
    else if (opts.relayOnly) continue
    else if (subject.startsWith(ADDRESS_SUBJECT)) outcome = await waitOnError(row.id, () => receive(env, row, ADDRESS, (got) => applyAddress(env, got, newest)))
    else if (subject.startsWith(RETURN_FAILED_SUBJECT)) outcome = await waitOnError(row.id, () => receive(env, row, RETURN_FAILED, (got) => returnFailed(env, got)))
    else if (subject.startsWith("[orch 인계"))
      outcome = await receive(env, row, HANDOFF, (got) => {
        touched.add(got.message.id)
        return waitOnError(got.message.id, () => receiveHandoff(env, got, newest))
      })
    else continue
    if (outcome === "done") {
      seen.add(row.id)
      handled++
    }
  }
  writeSeen(env.repo, seen)
  writeNoticed(env.repo, noticed)
  if (opts.relayOnly) {
    say(`HANDOFF-SYNC ${handled}`)
    return 0
  }
  // 메시지 없이도 회신 전의 수신 기록은 이어 간다
  for (const record of readRecords(env.repo)) {
    if (record.role !== "receive" || finished(record) || touched.has(record.id)) continue
    try {
      // 회신은 지금 등록한 그 상대의 주소로 보낸다. 등록에서 빠진 상대면 기록의 주소를 쓴다
      await continueReceive({ ...env, peer: env.peers.find((p) => p.id === record.peer.id) ?? record.peer }, record)
    } catch (e) {
      say(`HANDOFF-WAIT ${record.item} ${(e as Error).message}`)
    }
  }
  say(`HANDOFF-SYNC ${handled}`)
  return 0
}

// 질문 전달 메시지 하나
function relayMessage(env: Env, { message: m, peer, messageId }: Inbound<RelayMessage>, runId: string, offline: boolean): Outcome {
  try {
    const done = handleRelayMessage(env, { messageId, message: m, peer, runId, offline })
    if (done.outcome !== "held" || !noticed.has(messageId)) for (const line of done.lines) say(line)
    if (done.outcome === "held") noticed.add(messageId)
    return done.outcome
  } catch (e) {
    say(`RELAY-WAIT ${m.id} ${(e as Error).message}`)
    return "retry"
  }
}

// --sync 가 잠금을 푼 뒤 할 일. 기록에 남은 전하지 않은 답을 질문한 worker 에게 전하고, GitHub 에 닿는 틱이면 넘긴 기능에 남은 대기 항목을 지우고 받은 가져오기 요청의 되돌림을 한다.
// 되돌림은 받은 기록의 pullRequestedAt 이 있고 pullDoneAt 이 없을 때다. 알린 실패 이유가 비공개 낱말이나 목록 없음이면 사람이 풀거나 맥이 다시 요청할 때까지 다시 하지 않는다
export async function runRelayFollowups(env: Env, runId: string, opts: { relayOnly?: boolean; out?: (line: string) => void } = {}): Promise<void> {
  const out = opts.out ?? say
  for (const line of await deliverAnswers(env, runId)) out(line)
  if (opts.relayOnly) return
  try {
    await dropHandedWaits(env.repo)
  } catch (e) {
    // 대기 목록이 깨져도 위에서 받은 알림과 아래 되돌림을 잃지 않게 이어 간다. 다음 --sync 가 다시 본다
    out(`HANDOFF-WAIT ${(e as Error).message}`)
  }
  for (const record of readRecords(env.repo)) {
    if (record.role !== "receive" || !record.pullRequestedAt || record.pullDoneAt) continue
    if (record.pullFailedReason === "private-words" || record.pullFailedReason === "no-word-list") continue
    const back = () =>
      captured(() => {
        // 잠금 밖에서 읽은 목록이라, 겹친 다른 --sync 가 이미 마쳤는지 잠금 안에서 다시 본다
        const fresh = readRecord(env.repo, record.id)
        if (!fresh?.pullRequestedAt || fresh.pullDoneAt) return false
        try {
          return returnHandoff(env, record.item, runId) === 0
        } catch (e) {
          if (!(e instanceof Refused) && !(e instanceof ClaimError)) throw e
          say(`HANDOFF-WAIT ${record.item} 가져오기 요청의 되돌림을 하지 못했다: ${e.message}`)
          return false
        }
      })
    const done = await locked(lockFile(env.repo), () => withClaimLock(record.issue, () => handingOver(env, record.item, back, (done) => done.value)))
    for (const line of done.lines) out(line)
  }
}

export async function main(argv: string[]): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        ...MAIN_GUARD_OPTIONS,
        on: { type: "string" },
        summary: { type: "string" },
        return: { type: "boolean" },
        pull: { type: "string" },
        "relay-only": { type: "boolean" },
        prepare: { type: "boolean" },
        cancel: { type: "boolean" },
        sync: { type: "boolean" },
        run: { type: "string" },
        repo: { type: "string" },
        board: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    })
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n${USAGE}\n`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    say(boardHelp("handoff", []))
    return 0
  }
  const returning =
    positionals.length === 1 &&
    Boolean(values.return) &&
    !values.sync &&
    !values.on &&
    values.summary === undefined &&
    !values.prepare &&
    !values.cancel &&
    values.pull === undefined &&
    !values["relay-only"]
  const pulling =
    positionals.length === 0 && values.pull !== undefined && !values.return && !values.sync && !values.on && values.summary === undefined && !values.prepare && !values.cancel && !values["relay-only"]
  const plain = !values.return && values.pull === undefined && (!values["relay-only"] || Boolean(values.sync))
  const preparing = plain && positionals.length === 1 && !values.sync && Boolean(values.prepare) && values.summary === undefined && (Boolean(values.on) || Boolean(values.cancel))
  const sending = plain && positionals.length === 1 && !values.sync && Boolean(values.on) && !values.prepare && !values.cancel
  const syncing = plain && positionals.length === 0 && Boolean(values.sync) && !values.on && values.summary === undefined && !values.prepare && !values.cancel
  if (!sending && !syncing && !preparing && !returning && !pulling) {
    process.stderr.write(`${USAGE}\n`)
    return 2
  }
  if (syncing && !values.run) {
    say("HANDOFF-REFUSED --sync 는 코디네이터 Run 의 받은편지함을 읽는다. --run 을 주거나 Run 에 묶인 코디네이터 셸에서 부른다")
    return 1
  }
  const repo = resolve(values.repo ?? ".")
  const board = values.board ? resolve(values.board) : boardPath(repo)
  const guard = guardWrite(boardRepo(repo, board), "board handoff", values["not-main"])
  if (guard.code !== 0) return guard.code
  try {
    const env = handoffEnv(repo, board)
    const relayOnly = Boolean(values["relay-only"])
    const act = () => {
      if (returning) return returnHandoff(env, positionals[0], values.run)
      if (preparing) return prepareHandoff(env, positionals[0], values.on, Boolean(values.cancel))
      if (pulling) {
        const open = new Set(
          openRows(readLedger())
            .map((row) => row.handoff)
            .filter((id): id is string => typeof id === "string"),
        )
        const done = pullHandoff(env, values.pull!, open)
        for (const line of done.lines) say(line)
        return done.code
      }
      return sending ? sendHandoff(env, positionals[0], values.on!, values.summary).code : syncHandoffs(env, values.run!, { relayOnly })
    }
    const code = await locked(lockFile(repo), () =>
      positionals.length === 1 ? withClaimLock(findItem(env, positionals[0])?.issue, () => handingOver(env, positionals[0], act, (code) => (sending || returning) && code === 0)) : act(),
    )
    if (syncing) await runRelayFollowups(env, values.run!, { relayOnly })
    return code
  } catch (e) {
    if (e instanceof Refused || e instanceof ClaimError) {
      say(`HANDOFF-REFUSED ${e.message}`)
      return 1
    }
    throw e
  }
}

if (import.meta.main) process.exitCode = await withRepoReads(() => main(process.argv.slice(2)))
