# 진행 보드

work-board 형식의 `board.json` 으로 worker 와 PR 현황을 보여 주는 환경에서만 쓴다. 보드가 없으면 이 절차를 건너뛴다.
명령 사용법은 보드 명령마다 `--help` 가 낸다.
보드 파일의 기본 위치는 [work-board README](../../../extensions/work-board/README.md#보드에-항목-적기)에 있다. 다른 위치를 쓰려면 `orch config set finish.board <파일>` 로 정한다. 상대경로는 주 checkout 기준이다. `/board` 창이 다른 보드를 보면 `BOARD-OTHER`, `BOARD-MISS` 줄이 고칠 명령을 알린다.

**`board.json` 은 직접 고치지 않는다.** 상태와 단계는 `orch board set`, `orch board step`, `orch board add-step` 으로 고치고, `orch board show`, `orch board get`, `orch board list` 로 보고, `orch board del`, `orch board clear-done` 으로 지운다. 그 밖의 칸은 `board.ts set`, 번호 없는 줄의 완료는 `board.ts mark`, 번호 없는 줄의 글은 `board.ts detail-edit` 다. `board.ts` 는 `node "$PLUGIN_DIR/extensions/work-board/bin/board.ts"` 로 부르고 orch 설정을 읽지 않으므로 기본 위치가 아니면 `--file` 로 지정한다.

**worker 는 보드를 고치지 않는다.** 보드 명령은 스크립트와 코디네이터만 쓴다. worker 가 단계를 체크하면 PR 전인데 100% 로 보인다.

**하위 줄은 사용자 마일스톤 단계만 둔다.** 지시서 "할 일" 의 구현 세부는 올리지 않는다. 구현 세부는 머지와 배포로 끝낼 수 없어 진행률이 멈춘다.
**줄 규칙** 은 긴 줄과 확인 기록이 쌓이면 보드를 읽을 수 없어서 둔다. 규칙(80자 안, 상태와 확인 기록을 적지 않기, 기다림은 `[wait: 누구/무엇]`)은 보드 명령이 지킨다. `set --detail`, `--next` 는 검사하지 않으므로 규칙을 우회하는 데 쓰지 않는다. 규칙의 원본은 `extensions/work-board/hooks/line-rules.js` 다.

### 수정 요청 중 Draft 전환

열린 PR 에 새 수정 요청을 보낼 때는 `orch worker send --dispatch "$DISPATCH_ID" --no-reply --fix-pr "$PR" --body "$BODY"` 를 쓴다. 전송 전에 PR 을 Draft 로 바꾸고 요청을 기록한다. 같은 worker 의 새 커밋 `orch worker report --ready` 가 Draft 를 해제한다. 다른 worker 에게 넘기면 `--take-over` 를 준다.
자동 해제가 실패했거나 요청을 취소하면 코디네이터가 직접 Ready 로 바꾼다.

## 승인 대기

승인 대기는 보드 파일이 아니라 별도 승인 파일에 있다. `orch board approval add|list|check|cancel|decline-check` 만 읽고 쓴다(옵션은 각 `--help`). 출력은 `APPROVAL-ADD`, `APPROVAL-CANCEL`, `APPROVAL-OK`, `APPROVAL-REJECT` 줄이고 `decline-check` 는 JSON 한 줄이다. 같은 일에는 같은 id 를 쓰고, 신호를 받은 뒤 실행하기 직전에 `check` 한다.
종류별 필수 값, `post` 미리보기를 `content-preview` 로 만드는 규칙, 채팅 승인, 거절 처리의 절차는 [`replying.md` 「보드 승인」](replying.md#보드-승인)이 소유한다.
미리보기는 `$(orch paths previews)/<보드 항목 id>/` 에 둔다. 보존 기한 뒤 정리는 [작업 산출물의 자리와 지우는 때](overlay.md#작업-산출물의-자리와-지우는-때)를 따른다.

## 한 항목의 worker 들

리뷰, 검증 worker 는 대상 PR 의 항목에, 후속 worker 는 같은 업무 번호나 브랜치의 열린 항목에 줄로 붙는다. 리뷰, 검증 줄은 상태와 단계를 바꾸지 않는다.
별도 항목은 지시서 프론트매터에 `board: { new: true }`, 기존 항목은 `board.id`, 항목 없이 띄우면 `board.none` 에 이유를 적는다([붙일 보드 항목](spec-writing.md#붙일-보드-항목)). PR 전 검증 지시서는 `kind: verify` 와 `board.id` 를 쓴다.
루프가 남긴 끊김 줄은 다시 띄울 일이 없다고 확인한 뒤 `orch board worker-dismiss` 로 접는다.

## 상태와 단계 고치기

항목 상태는 decide, doing, wait, done 이다. 새 항목은 `set --title` 로 wait 에 만들고 `add-step` 뒤 doing 으로 바꾼다. 상태, 단계 번호, 표시, `--on`, `--reason` 의 규칙은 각 명령의 도움말과 거절 줄이 알린다.

`#번호` 를 단계 글에 적으면 그 PR 머지로 저절로 끝날 수 있다. 명령이 알려 주면 따른다. 머지 뒤에 할 일에는 `(앞 사건: #N merge)` 로 적는다.

## 기능 항목

루프를 쓰는 보드 항목은 worker 하나의 일이 아니라 기능 하나의 진행을 담는다(RULE-BOARD-FEATURE). 기능이 아닌 일은 지시서의 `보드 항목 id:` 로 만든 항목이고 마일스톤 규칙을 쓴다. `feature`, `feature-repo` 칸이 기능 폴더를 가리킨다(`orch board set <항목> --feature "<폴더>"`). 없는 경로는 `orch doctor` 가 `BOARD-FEATURE-MISSING` 으로 알린다.

worker 가 맡은 기능 단계는 `N. 기능 <단계>` 번호 줄이다. 머지되면 그 PR 이 맡은 줄만 끝내고 다음 단계가 있으면 `[ask] 기능 <다음 단계>` 줄을 더한다. 마지막 구현 PR 이 머지돼야 verify 줄이 생기고, 마지막 단계가 끝나면 항목이 닫힌다. PR 없는 단계는 담당 worker 의 성공 보고가 끝낸다. 설계 문서에 "PR 나눔" 표가 있으면 구현 이후는 [PR 줄](#pr-줄)이 맡는다.
`기능 <단계>` 뒤에 `: 설명` 이나 `(설명)` 만 붙일 수 있다. 다른 꼴의 줄은 단계로 읽지 않는다.

루프가 `BOARD-SYNC-SKIP <id> ...` 를 틱마다 되풀이하면 코디네이터가 그 항목의 줄을 고친다. 루프의 반영이 틀렸으면 `orch board undo <항목>` 으로 되돌린다.
다른 세션이나 사람이 머지한 기능 PR 은 루프가 `orch board follow` 로 붙인다. 못 붙이면 `BOARD-LINK-HOLD` 가 온다. 상관없는 PR 이면 `orch board ignore` 한다. 판정 규칙은 `scripts/board/board-follow.ts` 와 `scripts/core/feature-link.ts` 머리 주석이 소유한다.

### PR 줄

설계 문서에 "PR 나눔" 표가 있는 기능 항목은 구현 이후를 PR 줄로 보인다. 계약의 원본은 [PR 줄 스펙](../../../docs/features/board-feature-pr-rows/spec.md)과 [설계](../../../docs/features/board-feature-pr-rows/design.md)다.

- 줄은 설계 PR 머지 때 표에서 생긴다. 표가 없으면 `기능 implementation 1/1` 단계 줄이다. 진행 상태는 루프가 쓴다.
- 코디네이터는 진행 문구, 기다림, 잘못 붙은 PR 을 `orch board pr-row` 로만 고친다. PR 줄의 진행을 일반 단계 줄에 적지 않는다.
- worker 배정은 지시서의 `board.pr_row` 가 정한다. 없으면 브랜치 `-prN` 과 단계 글의 차수로 고르고, 못 고르면 `BOARD-PR-ROW-UNPICKED` 를 낸다.
- 차례가 된 줄은 `STEP-READY <항목> ask PR<번호> <이름>` 으로 한 번 알린다. worker 는 코디네이터가 띄운다.

### 이슈와 맡은 쪽

`issue` 칸에 GitHub 이슈가 있으면 창이 맡은 쪽(`claim` 칸)을 보이고, worker 띄우기는 이 인스턴스가 맡았을 때만 시작한다. `claim`, `handoff` 칸은 `orch board claim`, `handoff` 가 쓴다. 명령과 판정은 [인스턴스 분배의 맡음과 인계](instance-distribution.md#맡음과-인계)가 소유한다.

설정 `issues.enabled` 를 켜면 새 작업 항목에 이슈가 생긴다. 범위는 `issues.scope`(기본 `feature`, `all` 은 루프 없는 항목도)다. 지시서의 `이슈:` 줄과 `orch board issue <항목> --attach` 는 이미 있는 이슈를 붙인다. 업무 칸의 같은 저장소 이슈 연결은 `issues.link_from_task` 다. 항목이 모두 done 이 되면 루프가 댓글을 달고 닫는다. 본문의 비공개 낱말 검사에 걸리면 만들지 않는다(`ISSUE-LEAK`).

## 마일스톤 단계

단계 정의는 한 줄이 단계 하나다. 줄 앞 꼬리표가 그 단계를 끝낼 사건이고, 꼬리표 없는 줄은 코디네이터가 끝낸다.

| 꼬리표 | 끝내는 때 |
| --- | --- |
| `[pr]` | PR 이 열렸다 |
| `[merge]` | PR 이 머지됐다 |
| `[deploy]` | `finish.deploy_workflow` 가 머지 커밋을 성공으로 배포했다 |
| `[release]` | 저장소가 `orch board release` 를 불렀을 때 그 PR 이 릴리스에 들었다 |

단계는 지시서의 `## 보드 단계` 절(번호 줄만), `.orch/config.json` 의 `board.steps`, 기본값 `[merge] PR 머지` 순으로 처음 있는 것을 쓴다. 항목을 새로 만들거나 done 항목을 다시 열 때만 정한다. 배포와 릴리스 단계는 그 흐름이 있는 저장소가 `board.steps` 로 둔다.
done 으로 바꾸는 때는 `board.done_after`(`merge` 기본, `deploy`, `release`)가 정한다. 그 지점 뒤의 수동 단계나 열린 `[wait]` 가 있으면 done 으로 바꾸지 않는다.

### worker 보고로 단계 끝내기

`permissions` 에 `pr-create` 가 없는 PR 없는 일은 지시서 `## 할 일` 의 번호 줄이 단계다. 성공한 `worker_done` 의 `steps=2,3` 이 그 번호를 끝낸다. 사건 단계와 `[wait]` 는 보고로 끝내지 않는다. 번호 없는 보고는 그 worker 가 맡은 단계만 끝내고, 남은 단계가 있으면 항목은 doing 이다. 앞 PR 이 열린 항목에 후속 브랜치 worker 를 붙이면 `PR 머지 (<워크트리>)` 줄이 더해지고, 각 PR 의 머지가 자기 단계만 끝낸다(`core/milestones.ts` 머리 설명).

```json
{
  "board": {
    "steps": ["[pr] PR", "[merge] 머지", "[deploy] 검증 환경 배포", "[release] 운영 반영"],
    "done_after": "release"
  }
}
```

PR 머지 반영은 `board-sync.ts` 가 맡는다. 코디네이터는 결정과 수동 단계만 직접 쓴다. `orch board release` 는 릴리스 PR 을 머지한 뒤 오버레이 절차나 `after-deploy` 핸들러가 부른다.

## 직접 작성한 사건 단계

직접 항목을 쓸 때 자동으로 끝낼 단계에는 `--on "665 merge"` 로 줄 끝에 `(#665 merge)` 를 단다(사건은 `pr`, `merge`, `deploy`, `release`). 꼬리표가 하나라도 있는 항목은 꼬리표 줄만 스크립트가 끝내고 상태는 코디네이터가 바꾼다. 그런 항목은 PR 이 끝낼 줄마다 붙인다. `stages` 가 있는 마일스톤 항목에는 붙이지 않는다.

## 배포 뒤 확인

기능의 기본 완료 조건과 이 단계를 두는 경우는 [기능 검증과 완료](feature-loop.md#기능-검증과-완료)를 따른다.
배포 뒤 조회 한 번으로 닫히는 단계에는 코디네이터가 `orch board check` 로 확인 명령을 붙인다. worker 는 확인 방법을 보고에 적어 넘긴다. 실행은 `worker.readonly_tools` 의 도구와 gh 조회만 허용한다(원본은 `scripts/core/step-check.ts`). 실패하면 `STEP-CHECK-FAIL`, `STEP-CHECK-REFUSED` 가 온다. 배포 뒤 할 일의 미러 줄에 붙이면 통과할 때 그 할 일도 끝난다.

## 자동 진행 표시

꼬리표 없는 수동 단계 줄의 번호 뒤 맨 앞에 붙인다. 표시는 코디네이터가 붙이고 worker 는 남은 PR 목록을 `worker_done` 에 적어 넘긴다. 꼴의 원본은 `extensions/work-board/hooks/step-marks.js` 다. `[pr]` 같은 사건 단계와 `stages` 번호의 줄에는 붙이지 않는다.

| 표시 | 뜻 |
| --- | --- |
| `[auto]` | 미리 허락된 일이므로 코디네이터가 근거를 확인하고 묻지 않고 띄운다 |
| `[ask]` | 사용자가 정한다 |
| `[wait]`, `[wait: <조건>]` | 조건을 기다린다 |

`[auto]` 는 [기능 루프의 다음 단계 worker 규칙](feature-loop.md#전이)에 따라 이어 띄울 단계, 배포, 회차 뒤 정리와 다시 재기, 리뷰 지적 반영과 머지에 붙인다. 새 사용자 결정이나 지시서 허락 밖의 real 쓰기와 배포에는 `[ask]` 를 붙인다.
`[auto]` 줄에는 `(스펙: <경로>)`, `(계획: <경로>)`, `(앞 사건: #N merge)` 중 하나 이상의 근거를 적는다. 근거 안의 PR 번호는 그 줄을 끝내지 않는다. 줄 끝 `(#N merge)` 는 그 줄을 끝내므로 근거 대신 쓰지 않는다.

`[wait: YYYY-MM-DD HH:MM]`(머신 로컬 시각), `[wait: 사건 <이름>]`(설정 `board.wait_events` 의 명령), `[wait: PR #N 머지]` 는 저절로 끝난다. 그 밖의 조건은 사람이 끝낸다. 표시를 바꾸는 명령은 `orch board step <항목> <번호> auto|ask|wait|plain` 이고, 띄우는 절차는 [`replying.md` 「다음 단계 이어 가기」](replying.md#다음-단계-이어-가기)가 소유한다.

## 갱신 담당

루프와 스크립트가 맡는 것은 직접 하지 않는다.

| 누가 | 갱신하는 것 |
| --- | --- |
| 띄우기(`launch-worker.ts`) | 항목을 찾거나 만들어 doing 으로 두고 `stages` 를 정한다. 있는 항목의 제목과 단계는 바꾸지 않는다. `kind: pr` 지시서는 그 PR 의 기존 항목에 worker 줄 하나만 남긴다 |
| 루프(`orch-loop.ts`, `board-sync.ts`, `finish-pr.ts`) | PR 연결과 업무 번호, `[pr]`, `[merge]`, `[deploy]` 단계, 머지와 보고로 끝나는 단계, 끊긴 worker 줄, 사람 차례만 남은 항목의 doing/wait 전환, done |
| 저장소 절차 | `[release]` 단계(`orch board release`) |
| `orch followup done` | 배포 뒤 할 일의 확인 단계 |
| 코디네이터 | decide, wait 상태, 꼬리표 없는 수동 단계, `[auto]`, `[ask]`, `[wait]` 표시, 끊긴 worker 정리, PR 줄의 문구, 루프가 못 붙인 사건(`BOARD-LINK-HOLD`, `BOARD-UNMATCHED`, `BOARD-SYNC-SKIP`) |

판정의 원본은 `board-sync.ts` 와 `board.ts` 머리 주석이다. 자동 반영이 빠졌을 때만 사건 단계를 직접 고친다. 빠진 사건은 `orch board events` 로 본다(대화 압축 뒤의 [복원 목록](waiting.md#압축-뒤에-이어서-진행하기) 맨 앞에도 보인다).

**DECISION-PENDING 을 받으면 코디네이터는 [`user-report.md`](user-report.md) 의 "결정 질문" 대로 사용자에게 묻는다.** 이미 물어 답을 기다리는 결정은 다시 묻지 않는다.

업무 번호와 주소는 `orch board set <항목> --task-ref <번호>` / `--task <주소>` 로 넣는다. 번호만 넣으면 루프가 주소를 만든다. PR 이 이미 있거나 주소만 있는 항목은 번호를 자동으로 채우지 않는다.
