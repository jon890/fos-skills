// cleanup 묶음의 도움말과 `다음:` 규칙.
import type { HelpDoc } from "./format.ts"
import type { NextRule } from "./next.ts"

const NOT_MAIN: [string, string] = ["--not-main", "이유. 메인이 아닌 Run 에서 우회해 바꾼다"]

// `orch cleanup --help` 의 동작 목록 뒤에 붙는 글. 정리하는 때와 스크립트가 못 하는 정리다
export const CLEANUP_GUIDE = `정리하는 때
  머지 큐와 상주 루프가 sweep 을 부른다. 끝난 것이 남았으면 묻지 않고 sweep --apply 나 handoff --apply 를 부른다(산출물은 휴지통으로 간다).
  PR 이 머지되거나 닫히기 전의 worker, 같은 워크트리의 후속 worker, 다른 세션이 띄운 것은 남긴다.
  git worktree remove 를 바로 쓰지 않는다. 거절되면 줄 끝의 \`다음:\` 을 따른다.
worker 터미널 닫기
  \`orca orchestration worker-release --dispatch <id>\`. retained 면 \`worker-show --dispatch <id> --full\` 의 retainedReason 을 본다. 사용자가 남긴 것은 닫지 않는다.
  identity_unproven 이면 내가 띄운 dispatch 의 agentTerminalHandle 이고, 화면에 작업이나 사용자의 흔적이 없고, 빈 셸만 돌 때만 \`orca terminal close --terminal <터미널>\`.
  worker_done 뒤에도 이어 쓸 worker 는 \`worker-keep-open --dispatch <id>\` 로 남긴다.
다른 저장소에 맡긴 PR
  주 checkout 에 .orch 가 있으면 \`orch queue merge --repo <저장소> <PR>\`. 이미 직접 머지했으면 \`orch queue finish --repo <저장소> <PR>\`. .orch 가 없어서 gh pr merge 로 머지했으면 MERGED 를 확인하고 바로 \`orch cleanup sweep --repo <저장소> --run <worker 를 띄운 Run> --kill-holders --apply\`.
  남은 것은 worker-release(ownershipState 가 owned 일 때만), cleanup worktree, \`git push origin --delete refs/heads/<브랜치>\` 차례로 지운다.
`

export const SWEEP: HelpDoc = {
  command: "orch cleanup sweep",
  purpose: "끝난 워크트리, 브랜치, 터미널, 지시서, from-workers, Docker, 개선 후보, 옛 파일을 정리한다. 기본 dry-run.",
  args: "[--apply] [--repo DIR]... [--run RUN] [--base BRANCH] [--specs-dir DIR] [--kill-holders] [--close-own-taken-over] [--remove-kept DIR]... [--remote-branches] [--orphans] [--agent-glob GLOB] [--trash DIR] [--wait SEC] [--poll-interval SEC] [--not-main 이유]",
  options: [
    ["--apply", "실제로 정리한다"],
    ["--repo", "주 checkout(기본 작업 폴더)"],
    ["--run", "worker 를 찾을 Run(기본 코디네이터 Run). 없으면 release 생략"],
    ["--base", "기준 브랜치(기본 origin/HEAD, main)"],
    ["--specs-dir", "지시서 폴더. 없으면 둔다"],
    ["--kill-holders", "남은 프로세스를 끈다"],
    ["--close-own-taken-over", "--run 필요. 넘겨받은 내 worker 터미널을 모두 닫는다. 먼저 확인받는다"],
    ["--remove-kept", "다시 안 띄울 끊긴 worker 의 워크트리"],
    ["--remote-branches", "끝난 PR 과 오래된 내 원격 브랜치를 정리한다"],
    ["--orphans", "주인 없는 것을 유예 뒤 지운다"],
    ["--agent-glob", "효과 없음. 옛 명령을 위해 받기만 한다"],
    ["--trash", "휴지통(기본 ~/.Trash/orch-cleanup-<날짜>)"],
    ["--wait", "프로세스가 빠지기를 기다리는 초(기본 5)"],
    ["--poll-interval", "확인 간격 초(기본 1)"],
    NOT_MAIN,
  ],
  exit: "0 돌았다(남긴 것이 있어도), 1 NOT-MAIN 거절, 2 사용법 오류나 조회 실패",
}

export const WORKTREE: HelpDoc = {
  command: "orch cleanup worktree",
  purpose:
    "끝난 워크트리 하나를 지운다. 커밋 안 된 변경, 원격에 없는 커밋, 진행 중인 rebase, git am, merge, cherry-pick, revert, bisect, git notes merge, 안쪽 워크트리나 저장소가 있으면 거부한다. 지우기 전에 원격을 받고, 못 받으면 거부한다. 원격 브랜치는 두고 간다. orca worktree rm 을 이미 썼으면 폴더가 사라진 뒤 git worktree prune 을 부른다. 지웠으면 끝에 after-cleanup 이벤트를 낸다.",
  args: "<워크트리> [--delete-branch] [--merged-head SHA] [--fetched REF]... [--skip-event] [--wait SEC] [--not-main 이유]",
  options: [
    ["--delete-branch", "열린 PR 이 없으면 로컬 브랜치도 지운다"],
    ["--merged-head", "머지된 PR 의 head SHA. 그 조상 커밋은 원격에 있는 것으로 본다. squash 머지라 거절되면 PR 이 MERGED 인 것을 확인하고 묻지 않고 준다"],
    ["--fetched", "방금 받은 원격 추적 ref. 다시 받지 않는다. sweep 이 넘긴다"],
    ["--skip-event", "after-cleanup 을 내지 않는다. 끝에 스스로 내는 sweep 이 넘긴다"],
    ["--wait", "그 경로를 쓰는 프로세스를 기다리는 초(기본 0). OMC session-end hook 은 ORCH_HOOK_WAIT(180)초까지. 원격을 확인하는 사이 시작한 프로세스는 기다리지 않고 거부한다"],
    NOT_MAIN,
  ],
  exit: "0 지웠다, 1 거부하거나 남겼다, 2 인자 오류",
}

export const KEEP: HelpDoc = {
  command: "orch cleanup keep",
  purpose:
    "정리에서 남길 워크트리나 닫힌 PR 의 원격 브랜치를 이유와 함께 표시한다. --until 이나 --forever 가 꼭 필요하다. 다시 부르면 이유와 조건을 바꾼다. 대상 없이 부르면 워크트리의 표시 목록을 낸다.",
  args: "[<워크트리> | --release 워크트리 | --pr 번호 | --release-pr 번호] [--reason 이유 (--until 조건 | --forever)] [--repo DIR] [--not-main 이유]",
  options: [
    ["--reason", "남기는 이유. 표시할 때 필요하다"],
    ["--until", "이 조건이 차면 상주 루프가 표시를 푼다. `PR #N 머지` 나 `YYYY-MM-DD HH:MM`(이 컴퓨터 시각). git 으로 풀고 다시 걸면 조건이 사라진다"],
    ["--forever", "직접 풀 때까지 남기고 알리지 않는다. 날마다 도는 확인 폴더처럼 끝이 없는 자리에만 쓴다"],
    ["--release", "그 워크트리의 표시를 푼다. --reason 과 조건을 함께 주면 푸는 대신 바꾼다. 조건 없는 옛 표시와 다른 도구의 lock 은 이렇게만 바꾼다"],
    ["--pr", "닫힌 PR 의 본문에 원격 브랜치를 남길 이유와 기간을 적는다. 여러 PR 의 머지를 기다리려면 --until `PR #12 머지, PR #34 머지` 처럼 쉼표로 잇는다"],
    ["--release-pr", "닫힌 PR 본문의 원격 브랜치 남김 표시를 푼다"],
    ["--repo", "주 checkout(기본 작업 폴더). 목록을 볼 때 쓴다"],
    NOT_MAIN,
  ],
  exit: "0 했다, 1 못 했거나 NOT-MAIN 거절, 2 사용법 오류",
}

export const DISCARD: HelpDoc = {
  command: "orch cleanup discard",
  purpose:
    "남은 작업이 있는 워크트리(브랜치 없는 임시 워크트리도)나 브랜치를 버린다. 사라질 것을 먼저 보이고 --confirm 을 줄 때만 지운다. stash 는 남긴다. 임시 워크트리는 만들 때 준 PR 이나 dispatch 가 끝나기 전에는 거부한다. --ended 의 `사용자에게 물을 것` 은 스스로 정하지 말고 사용자에게 물은 뒤 하나씩 버린다.",
  args: "<워크트리|브랜치> | --ended [--confirm 지문] [--repo DIR] [--base BR] [--not-main 이유]",
  options: [
    ["--ended", "PR 이 끝난 임시 워크트리를 네 묶음으로 보인다. --confirm 은 `함께 버릴 수 있음` 만 지운다"],
    ["--confirm", "미리 보기가 낸 지문. 그 뒤 바뀌었으면 거부한다"],
    ["--repo", "주 checkout(기본: 대상이나 작업 폴더)"],
    ["--base", "기준 브랜치(기본 origin/HEAD)"],
    NOT_MAIN,
  ],
  exit: "0 미리 보였거나 지웠다, 1 거부했거나 하나라도 못 지웠다, 2 사용법 오류",
}

export const HANDOFF: HelpDoc = {
  command: "orch cleanup handoff",
  purpose: "orch 작업 폴더의 끝난 산출물을 휴지통 폴더로 옮긴다. 기본은 후보만 보인다.",
  args: "[--apply] [--repo DIR] [--run RUN] [--config FILE] [--orch-dir DIR] [--previews DIR] [--board FILE] [--trash DIR] [--queue-days N] [--folder-days N] [--data-days N] [--data-ext LIST] [--gh-host HOST] [--not-main 이유]",
  options: [
    ["--apply", "실제로 옮긴다"],
    ["--repo", "대상 저장소(기본: 작업 폴더)"],
    ["--run", "그 Run 의 지시서, PR 본문, 미리보기만 옮긴다(코디네이터 터미널에서는 자동). 없으면 from-workers, 큐 로그, 폴더도 본다. from-workers 는 cleanup sweep 도 옮긴다"],
    ["--config", "옵션 값 JSON(기본 <orch>/config.json 의 cleanup 절)"],
    ["--orch-dir", "orch 작업 폴더(기본 .orch)"],
    ["--previews", "미리보기 폴더(기본 <orch>/previews)"],
    ["--board", "보드 파일"],
    ["--trash", "휴지통(기본 ~/.Trash/orch-cleanup-<날짜>)"],
    ["--queue-days", "큐 로그 보존 일수(1)"],
    ["--folder-days", "폴더 보존 일수(3)"],
    ["--data-days", "데이터 파일 보존 일수(1)"],
    ["--data-ext", "데이터 확장자(csv,tsv)"],
    ["--gh-host", "gh 에 줄 GH_HOST"],
    NOT_MAIN,
  ],
  exit: "0 돌았다, 1 옛 형식 보드나 NOT-MAIN, 2 사용법 오류",
}

// 남기거나 실패한 줄의 할 일. 줄에 이미 할 일이 있는 것(다시 띄우기, 다음 실행)은 맞지 않게 둔다
export const CLEANUP_NEXT: NextRule[] = [
  [/끊긴 worker|끊김인지|다시 띄우|다음 실행/, ""],
  [/세션의 기준 폴더/, "작업 폴더를 주 checkout 으로 옮긴다. 기준 폴더는 세션을 압축하거나 재개할 때 바뀌니 그 뒤에 다시 실행한다"],
  [/원격을 받지 못했다: /, "`git fetch <원격>` 이 되는지 확인하고 다시 실행한다. PR 이 MERGED 면 --merged-head <PR head SHA> 를 준다"],
  [/모든 브랜치를 받지 않는다\)/, "커밋이 든 원격 브랜치를 `git config --get-all remote.<원격>.fetch` 의 항목에 넣고 다시 실행한다. PR 이 MERGED 면 --merged-head <PR head SHA> 를 준다"],
  [/커밋 안 된 변경/, "`git -C <워크트리> status` 로 보고 커밋해 push 하거나 버린 뒤 다시 실행한다"],
  [/머지된 커밋 \S+ 와 같지도/, "그 PR 의 head SHA(headRefOid) 를 --merged-head 에 주거나 남은 커밋을 push 한다"],
  [/원격에 없는 커밋 \d+/, "남길 커밋은 push 한다. squash 머지된 PR 이면 --merged-head <PR head SHA> 를 준다"],
  [
    /사용자 보유 터미널/,
    "사용자에게 그 터미널을 다 썼는지 묻는다. 안 쓰는 것이 확인된 때만 닫고 다시 실행한다. 내 worker 것은 `orch cleanup sweep --run <Run> --close-own-taken-over` 가 조건에 맞는 터미널을 모두 닫으므로, --apply 없이 대상을 보고 전부 확인받은 뒤 붙인다",
  ],
  [/(?:^|\s)(?:FAILED terminal:|.*닫기 실패)/, "`orca terminal close --terminal <터미널>` 로 닫는다"],
  [/FAILED dispatch:|release 실패/, "`orca orchestration worker-release --dispatch <id>` 를 부른다"],
  [/원격 브랜치 삭제 실패|FAILED remote:/, "`git push origin --delete refs/heads/<브랜치>` 로 지운다"],
  [/브랜치가 없다\(detached\)|임시 워크트리/, "쓰지 않으면 `orch cleanup discard <경로>` 로 사라질 것을 보고 버린다. 그대로 두면 상주 루프가 하루 뒤부터 알린다"],
  [/워크트리 자리에 남은 폴더다/, "내용을 확인하고 필요 없으면 직접 지운다"],
  // lib/cleanup/docker.ts 가 내는 문구만 맞춘다. 짧은 출력에서는 `KEPT docker <이유>`, `KEPT docker:<대상> <이유>` 다.
  // worker 목록이나 설정 파일을 읽지 못해 Docker 정리를 건너뛴 줄은 Docker 가 까닭이 아니라 맞지 않게 둔다
  [
    /(?:Docker |^KEPT docker )(?:(?:컨테이너|이미지|볼륨) (?:목록을|정보를) 읽지|\S+ 를 실행하지) 못|^KEPT docker:\S+ 목록을 읽지 못|Docker 데몬의 ID 를 읽지 못/,
    "Docker 가 켜져 있는지 확인하고 다시 실행한다",
  ],
  [/읽지 못한 기록이 있다: /, "적힌 파일의 내용을 되살리거나, 그 worker 가 끝났으면 파일을 치운다"],
  [/조회 실패|읽지 못/, "Orca 와 GitHub 조회가 되는지 확인하고 다시 실행한다"],
  [/(?:^|\s)(?:없음:|ABSENT |git worktree 가 아니다|NOT-WORKTREE )/, "`git worktree list` 로 경로를 확인한다"],
]
