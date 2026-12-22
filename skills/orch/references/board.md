# 진행 보드

work-board 형식의 `board.json` 으로 worker 와 PR 현황을 보여 주는 환경에서만 쓴다. 보드가 없으면 이 절차를 건너뛴다.
보드 파일의 기본 위치는 [work-board README](../../../extensions/work-board/README.md#보드에-항목-적기)에 있다. 공유 보드처럼 다른 위치를 쓰려면 코디네이터가 `orch config set finish.board ../shared/.orch/board.json`처럼 경로를 지정한다.

orch 는 명령줄의 보드 파일, `finish.board`, 기본 위치 순서로 고른다. 설정의 상대경로는 주 checkout 기준이고, `finish.board` 가 빈 문자열이면 기본 위치를 쓴다. 설정이 깨졌거나 보드 값이 문자열이 아니면 한 줄 설명과 종료 코드 2 를 내고 기본 보드로 바꾸지 않는다. 루프에서는 `WATCH-ERROR` 로 알리고 뒤 단계와 다음 틱을 계속 실행한다.
`/board` 창은 Claude 를 띄운 폴더의 보드를 보고, 명령은 부른 폴더나 `--repo` 의 보드에 쓴다. 둘이 다르면 `orch board set` 같은 쓰기와 worker 띄우기가 `BOARD-OTHER <쓴 파일>` 로 창이 보는 파일을 알린다. `--board` 로 파일을 직접 고른 쓰기와, 띄운 폴더를 모르는 셸에서는 알리지 않는다.
지시서의 항목 id 를 붙일 보드 파일이 대상 저장소에 없으면 띄우기가 `BOARD-MISS <항목> <없는 파일>` 로 알린다. 항목 id 가 없어도 창이 보는 다른 보드가 있으면 `BOARD-MISS -` 로 알린다. worker 는 떠 있으므로 다시 띄우지 않는다.
두 줄 모두 코디네이터가 안내된 `orch config set finish.board <파일> --repo <저장소>` 로 같은 보드를 쓰게 하면 사라진다. 이미 적은 항목은 옮겨지지 않는다.
기존 `orch board sync`, `release` 의 `--board` 상대경로는 명령을 부른 폴더 기준이다. 정리 명령은 `cleanup.board` 를 먼저 쓴다.
보기와 지우기는 `orch board list`, `orch board del` 을 쓴다. 보드 창은 orch 와 같은 순서로 보드를 고른다. `board.ts` 는 `node "$PLUGIN_DIR/extensions/work-board/bin/board.ts"` 로 실행한다. `PLUGIN_DIR` 은 플러그인 폴더다. `board.ts set`, `board.ts mark` 는 orch 설정을 읽지 않으므로 보드가 기본 위치에 없으면 `--file` 로 지정한다.

orch 는 보드를 보드 저장소(`modules/work-board/store.ts`)로 읽고 쓴다. 한 항목의 변경은 한 잠금 안에서 함께 저장되거나 함께 저장되지 않는다.
동기화는 잠금 안에서 읽은 보드로 그 항목을 다시 판정해 저장한다. 그래서 읽은 뒤 바뀐 글이나 완료 값을 덮어쓰지 않는다.
릴리스 반영, worker 등록, 마무리는 처음 읽은 줄과 잠금 안의 줄이 다르면 저장하지 않는다. 릴리스 반영은 다른 항목을 처리한 뒤 종료 코드 1 을 내므로 다시 실행하고, worker 등록과 마무리는 다시 읽어 한 번 재시도한다.
`BOARD <id> stale` 은 읽은 뒤 줄이 바뀌어 그 항목의 저장을 건너뛰었다는 뜻이다. `sync` 는 다음 틱을 기다리고, `release` 는 종료 코드 1 을 확인한 뒤 다시 부른다.

**하위 줄은 사용자 마일스톤 단계만 둔다.** 지시서 「할 일」 의 구현 세부는 보드에 올리지 않는다. 구현 세부는 머지와 배포로 끝낼 수 없어 진행률이 멈춘다.
단계 줄은 `1. PR`, `2. 머지` 처럼 번호로 시작하고, 저장할 때는 줄마다 `{"text": "1. PR", "done": false}` 객체를 쓴다.
번호 없는 하위 줄의 글은 work-board 의 `board.ts detail-edit <항목> <줄 순번> "<글>"` 로 고친다. 줄 순번은 `board.ts list` 의 mark 번호이며 단계 번호와 다르다.
`남은 일:` 줄과 `중간 과정:` 줄은 예외로, 번호 없이 스크립트가 쓰고 바꾼다(아래 「갱신 담당」).
진행률은 단계 줄에서 센다. `--progress 끝낸단계수/전체단계수` 는 단계로 나타낼 수 없을 때만 쓴다.

**줄 규칙 세 가지는 보드 명령이 지킨다.** `step-add`, `step-edit`, `detail-add`, `detail-edit` 와 `step … wait "<조건>"` 이 어기면 종료 코드 1 과 고칠 꼴을 stderr 로 내고 저장하지 않는다. 긴 줄과 확인 기록이 쌓이면 보드를 읽을 수 없다(ai-analysis 보드 실측: 열린 줄 52개, 평균 128자, 최대 330자, 150자 넘음 19줄).

1. **본문은 80자 안이다.** 번호, 자동 진행 표시(`[auto]` 등), 줄 끝의 참조(사건 꼬리표 `(#12 merge)`, 근거 `(계획: …)`, 공백 없는 `(<워크트리>)`)는 세지 않고 그 밖의 괄호 글은 센다. 괄호로 길이를 피하지 못하게 하려는 것이다. 근거, 결과, 수치는 업무 댓글이나 PR 에 두고 줄에는 번호나 링크만 쓴다.
2. **한 일을 적는 줄은 쓰지 않는다.** 명령은 「확인(…)」, 「지금(…)」, 「끝난 것:」 과 줄 안의 `✓` 를 거절한다. PR 상태, CI, 커밋, worker 화면 같은 상태 줄도 생략한다. 끝난 단계는 줄 맨 앞의 완료 표시만 쓴다.
3. **기다림은 `[wait: 누구/무엇]` 꼴만 쓴다.** 조건에는 기다리는 사람이나 사건만 쓴다(40자 안, 쉼표·마침표·화살표 없이). 이유와 뒤 계획은 다음 단계 줄로 쓴다. 줄 글에 「기다리는 중」 같은 말을 쓰는 것도 거절한다.

스크립트가 쓰는 `남은 일:`, `중간 과정:` 줄과 자동 생성 줄은 검사하지 않는다. `set --detail`, `--next` 는 스크립트가 줄 전체를 다시 저장하는 길이라 검사하지 않으며, 이 길로 규칙을 우회하지 않는다. 남은 단계 개수에는 상한이 없다. 규칙의 원본은 `extensions/work-board/hooks/line-rules.js` 다.

**worker 는 보드를 고치지 않는다.** `orch board set`, `step`, `add-step`, `del` 과 `board.ts mark` 는 스크립트와 코디네이터만 쓴다. worker 가 단계를 체크하면 PR 전인데 100% 로 보인다.

### 수정 요청 중 Draft 전환

코디네이터가 열린 PR 에 새 수정 요청을 보낼 때는 `orch worker send --dispatch "$DISPATCH_ID" --no-reply --fix-pr "$PR" --body "$BODY"` 를 쓴다. 전송 전에 PR 을 Draft 로 바꾸고 요청을 기록한다. 전환이나 기록에 실패하면 전송을 멈춘다. 다른 이유로 이미 Draft 인 PR 은 상태를 유지하고 새 기록을 만들지 않는다.

같은 worker 가 새 원격 커밋으로 `orch worker report --ready "$PR"` 를 보내고 메일 전송이 확인되면 그 요청의 Draft 를 해제한다. 준비 보고와 새 요청이 겹치면 새 요청을 유지한다. 기존 커밋으로 보고하면 Draft 로 남았다고 알린다. 다른 worker 에게 기존 요청을 넘기려면 새 dispatch 와 함께 `--take-over` 를 준다.

자동 해제가 실패하면 준비 보고를 다시 하거나 코디네이터가 직접 Ready 로 바꾼다. 요청을 취소할 때도 코디네이터가 Ready 로 바꾼다. 진행 중인 옛 수정 요청 보류 줄은 같은 worker 의 새 커밋 준비 보고에서 끝낸다.

## 승인 대기

승인 대기는 보드 파일에 쓰지 않는다. `orch board approval list` 등 승인 명령이 별도 승인 파일을 읽고 쓴다. 코디네이터는 같은 일에 같은 id 를 쓰며, 신호를 받은 뒤 실행하기 직전에 확인한다. 종류별 필수 값, `post` 미리보기를 `content-preview` 로 만드는 규칙, 채팅 승인 처리는 [`replying.md` 「보드 승인」](replying.md#보드-승인)이 소유한다.

`$APPROVAL_ID` 는 같은 일을 가리키는 id, `$TITLE` 과 `$PREVIEW` 는 제목과 미리보기 경로, `$VERSION` 은 받은 신호의 버전이다.
미리보기는 `$(orch paths previews)/<보드 항목 id>/` 폴더에 둔다. 정기 정리는 보드 항목이 끝나고 카드도 닫힌 뒤 보존 기한을 확인해 폴더를 옮긴다([작업 산출물의 자리와 지우는 때](overlay.md#작업-산출물의-자리와-지우는-때)).

```bash
orch board approval add "$APPROVAL_ID" --title "$TITLE" --kind post --preview "$PREVIEW"
orch board approval list
orch board approval check "$APPROVAL_ID" --version "$VERSION"
orch board approval cancel "$APPROVAL_ID" --reason chat
```

끝난 기록도 보려면 `list --full` 을 쓴다.

외부 게시를 거절하면 전체 이력에 `declined v<버전>`이 나온다. 같은 카드의 `check`는 `APPROVAL-REJECT <id> 보내지 않음`과 종료 코드 1을 돌려준다.

`$MESSAGE_ID`는 받은 거절 메시지 봉투의 ID다. 확인 결과에서 보드 값을 읽어 `$STEP_TEXT`와 `$ITEM_FINGERPRINT`를 채운다.

```bash
orch board approval decline-check "$APPROVAL_ID" --version "$VERSION" --message-id "$MESSAGE_ID"
orch board approval decline-check "$APPROVAL_ID" --version "$VERSION" --message-id "$MESSAGE_ID" --finish
orch board approval decline-check "$APPROVAL_ID" --version "$VERSION" --message-id "$MESSAGE_ID" --finish --step-text="$STEP_TEXT" --item-fingerprint "$ITEM_FINGERPRINT"
```

`--finish`만 주면 게시 대기를 마무리한다. 확인한 단계는 `--step-text`로 끝낸다. 해당 게시만 남은 요청은 `--close-item`을 함께 준다. 단계 연결이 없는 카드는 `--step-text`를 빼고 `--close-item`과 `--item-fingerprint`를 준다.

성공은 종료 코드 0과 JSON 한 줄이다. `id`, `version`, `item`, `step`, `title`, `then`, `links`, `handled`, `connection`을 돌려준다. 보드에서 항목을 찾으면 `connection`에 `itemFingerprint`, `itemDone`, `stepText`, `stepDone`이 있다. 찾지 못하면 `connection`은 `null`이고, 단계가 하나로 특정되지 않으면 두 단계 값이 `null`이다. 거절이나 조회 및 저장 실패는 종료 코드 1과 stderr에 이유를 돌려주고, 필수 인자가 빠지거나 옵션 조합이 틀리면 종료 코드 2다.

## 한 항목의 worker 들

worker 를 띄울 때 리뷰·검증은 대상 PR 의 항목(done 포함)에, 후속은 같은 업무 번호나 브랜치의 열린 항목에 worker 줄로 붙는다. 붙이면 `BOARD-ATTACH <항목> <역할>` 줄이 나온다. 역할은 `follow`, `review`, `verify`다. 같은 워크트리 재시도는 줄을 바꾸고 이 출력은 내지 않는다.

리뷰·검증 줄은 상태·단계·대표 칸을 바꾸지 않고, 항목 닫기와 자동 진행을 붙잡지 않는다. 작업 중 줄이 살아 있으면 역할과 상관없이 멈춘 단계 알림을 내지 않는다. 줄은 worker_done, 끝난 dispatch, 사라진 워크트리로 끝난다. 구현 이력·줄·PR 이 있는 항목은 리뷰 완료로 닫지 않는다. 첫 띄우기 이력으로 리뷰·검증 전용임을 확인한 항목만 마지막 줄이 끝날 때 닫는다. 다시 연 항목은 지난 완료 보고로 닫지 않는다.

별도 항목은 지시서 프론트매터에 `board: { new: true }` 로 요청한다. 기존 항목에 붙이려면 `board.id` 를 적는다. PR 전 검증 지시서는 `kind: verify` 와 `board.id` 를 쓴다.
붙일 항목을 찾지 못하면 띄우기 전에 막는다. 항목 없이 띄울 일은 `board.none` 에 이유를 적는다([붙일 보드 항목](spec-writing.md#붙일-보드-항목)).

창은 항목 아래에 작업 중 worker 를 역할·워크트리·PR·CI·상태로 한 줄씩 그리고, 끝난 worker 는 「✓ 끝난 worker N」 한 줄로 묶는다. 끊긴 worker 는 빨간 줄로 보이고, 펼친 보기(d)는 모든 줄을 그린다. 완료 항목은 작업 중 줄만 그리고, 작업 중 줄이 있으면 「worker 없음」 을 그리지 않는다. 줄이 없는 옛 항목은 worktree 칸의 worker 하나를 붙인다. 그리는 규칙은 [창 동작](../../../extensions/work-board/references/behavior.md)이 소유하고, worker 줄 필드는 [데이터 스키마](../../../docs/data-schema.md#보드-항목의-worker-줄)가 소유한다.

끊긴 줄은 루프가 틱마다 다시 보고 다시 띄울 일이 없으면 끝남으로 고친다(아래 "갱신 담당" 절의 틱마다 끊김 행).
루프가 남긴 끊긴 줄을 확인해 다시 띄울 일이 없으면 `orch board worker-dismiss <항목> <워크트리 또는 dispatch>` 로 끝남 묶음에 접는다.
성공하면 `BOARD-DISMISS <항목> <워크트리> <dispatch>` 다.
없는 항목이나 줄, 끊김이 아닌 줄, dispatch 가 없는 줄, 접으면 보고로 세어지는 줄(보고 받기 단계, 기능 단계 보고, 리뷰와 검증 줄)은 `BOARD-DISMISS-REFUSED <항목>: <이유>` 와 종료 코드 1 이다.

## 상태와 단계 고치기

**`board.json` 은 직접 고치지 않는다.** 상태와 단계는 아래 명령으로 고친다. 새 항목을 만들거나 제목·PR·담당 워크트리 같은 칸을 고칠 때는 `board.ts set`, 번호 없는 줄을 끝낼 때는 `board.ts mark`, 항목을 지울 때는 아래 `orch board del` 을 쓴다.

```text
orch board set <항목> <decide|doing|wait|done> [--title "<제목>"] [--reason "<이유>"]
orch board set <항목> --priority <양의 정수|none>
orch board set <항목> --feature "<폴더>"
orch board set <항목> --feature ''
orch board step <항목> <번호> done|undo
orch board step <항목> <번호> text "<글>" [--on "<PR> <사건>"]
orch board step <항목> <번호> auto|ask|plain
orch board step <항목> <번호> wait ["<조건>"]
orch board add-step <항목> "<글>" [--on "<PR> <사건>"]
orch board show <항목> [--json]
orch board get <항목> <칸> [--json]
orch board get <항목> step <번호> [--json]
orch board list [--status <상태>[,<상태>…]] [--json]
orch board del <항목> [--force]
orch board del --done
orch board clear-done <항목>
orch board clear-done --all
공통: [--board <파일>] [--repo <폴더>] [--full]
```

`--repo` 를 생략하면 워크트리에서도 주 checkout 의 보드를 쓴다. 직접 주면 `finish.board` 가 없을 때 그 작업 트리의 기본 보드를 쓴다. 새 명령의 `--board` 상대경로와 `finish.board` 는 주 checkout 기준이다. 기존 명령의 예외는 위 파일 안내를 따른다.

`get` 은 값만 한 줄로 내므로 `b=$(orch board get <항목> branch)` 로 담는다. 칸 이름은 `board.ts set` 의 칸 옵션과 같고 `status`, `step <번호>` 가 더 있다. 목록은 `orch board get --help` 에서 본다. `progress` 는 끝낸 단계/전체 단계이고 `step` 은 완료 표시 없이 줄 글을 낸다. 제목 칸이 없으면 id 를 쓴다. 값이 없으면 stdout 이 비고 종료 코드 4 다. `set -e` 셸에서는 `if b=$(orch board get <항목> branch); then …` 이나 `|| true` 로 받는다.

`list` 는 항목마다 `BOARD <항목> <상태> <끝낸>/<전체> <제목>` 을 내고, 없으면 `BOARD-NONE` 을 낸다. `--status` 에 쉼표로 상태를 여럿 줄 수 있고 모르는 상태는 종료 코드 1 이다. `--full` 은 모든 줄과 안 풀린 머지 기록도 낸다.

`del` 은 `done` 항목만 지우며 다른 상태는 `--force` 가 필요하다. `--done` 은 끝난 항목 전부를 지운다. 묻지 않고 지우므로 먼저 보려면 `orch board list --status done` 을 쓴다. 지운 항목마다 `BOARD-DEL <항목>` 을 내고 없으면 `BOARD-NONE` 이다. 지우기 전 파일은 `<보드 파일>.bak` 에 한 세대 남으며 다음 통째 저장이나 삭제가 덮는다. 진행 중 항목을 강제로 지우면 동기화가 같은 id 를 다시 만들 수 있다.

`clear-done` 은 항목 안의 끝난 단계 줄을 지우고 남은 단계를 1번부터 다시 매겨 진행률을 `0/<남은 수>` 로 만든다. `del --done` 이 끝난 항목을 지운다면 `clear-done` 은 진행 중 항목의 끝난 단계만 지운다.
`--all` 은 done 이 아닌 모든 항목에 한 번에 적용한다. 고친 항목마다 `BOARD-CLEAR <항목> <지운 수> 0/<남은 수>` 를 내고 없으면 `BOARD-NONE` 이다. 건너뛴 항목과 이유는 stderr 로 낸다.
번호 없는 참고 줄은 그대로 둔다. 명시 진행률(N/M)은 `0/(M-N)` 이 된다. 모든 단계가 끝난 항목은 끝난 항목 표시(n/n)를 그대로 둔다. done 항목, 같은 번호 단계가 둘 이상인 항목, PR 줄이 있는 기능 항목은 건너뛴다.
`stages` 칸과 worker 줄의 `stages` 는 새 번호로 바꾸고 지운 단계의 짝은 뺀다. 항목의 짝이 모두 빠지면 칸을 지워 그 뒤로는 사건 단계가 없는 항목으로 동기화한다. worker 줄은 merge 단계가 남아 있을 때만 `stages` 를 둔다.
열린 단계 승인(`--kind step`)이 있는 항목은 승인 id 의 번호가 다른 단계를 가리키게 되므로 고치지 않는다. 한 항목이면 종료 코드 1, `--all` 이면 건너뛴다. 이미 띄운 `[auto]` 단계의 기록은 새 단계 글로 이어 두어 다시 띄우지 않는다. 다음 단계 알림은 같은 단계를 한 번 더 낼 수 있다. 지우기 전 파일은 `<보드 파일>.bak` 에 남는다.

`get`, `list`, `show` 는 잠금을 잡지 않는다. `--json` 은 저장된 칸과 계산된 `progress`, `lines` 를 담은 항목 객체를 내며 `show` 는 `unmatched` 도 낸다. `get` 은 `{"id", "field", "value"}` 를 내고 빈 값은 `null` 이다. 거절하면 stdout 은 비고 이유는 stderr 에 나온다.

`set` 은 있는 항목의 상태와 제목을 고치며 `doing` 에는 진행률이 있어야 한다. 끝나지 않은 `[wait]` 단계가 남은 항목을 `done` 으로 바꾸려면 `--reason "<이유>"` 가 필요하다. 이유 없이 부르면 남은 단계를 stderr 에 보이고 종료 코드 1 로 거절하며 보드는 그대로다. 이유를 주면 `done-reason` 칸에 남긴다. wait 단계가 없어도 이유를 주면 같은 칸에 남긴다. `--reason` 은 `done` 이 아닌 상태와 함께 쓰면 사용법 오류다. `--title` 을 주면 없는 항목을 그 상태로 만든다. 단계가 없는 새 항목은 진행률이 없어 `wait` 로 만들고 `add-step` 뒤 `doing` 으로 바꾼다. 없는 항목에 `add-step` 하거나 새 항목을 상태 없이·`doing` 으로 만들려다 거절되면 만드는 명령을 stderr 로 알린다. `step` 은 보이는 줄 앞 번호로 고른다. 같은 번호가 둘이거나 없으면 거절한다. `text` 는 글에 번호를 생략하면 선택한 단계 번호를 붙인다. 다른 번호로 시작하거나 사건 꼬리표나 자동 진행 표시(`[auto]`, `[ask]`, `[wait]`, `[wait: 조건]`)를 지우면 거절한다. 새 글에 표시를 다시 적으면 그 표시를 쓰고, 표시를 지우려면 `plain` 을 쓴다. 완료 표시를 쓰지 않으면 끝냄 상태는 유지된다. `undo` 는 항목 상태를 바꾸지 않고, `decide` 의 마지막 줄을 끝내면 항목도 `done` 이 된다.

`auto`, `ask`, `wait`, `plain` 은 그 줄 번호 뒤의 자동 진행 표시(`[auto]`, `[ask]`, `[wait]`, `[wait: <조건>]`)만 바꾸고 `plain` 은 지운다. 나머지 글, 끝냄 상태, 줄 끝 사건 꼬리표는 그대로다. 조건은 `wait` 에만 줄 수 있고 `]` 와 줄바꿈은 안 된다. 줄 앞 `[merge]` 같은 사건 표시가 있는 줄과 `stages` 필드가 가리키는 번호의 줄은 사건이 끝내는 단계라 거절한다. 출력은 `BOARD-STEP <항목> <번호> <동작>` 한 줄이고 `wait` 의 조건 글은 넣지 않는다. `-` 로 시작하는 조건은 옵션으로 읽혀 사용법 오류가 난다.

`add-step` 은 단계를 세는 쪽(details, 없으면 next)에 더한다. 번호가 없으면 가장 큰 번호 다음을 붙이고, 직접 쓴 번호가 겹치거나 항목이 `done` 이면 거절한다. `progress` 값(N/M)이 있고 단계가 M 개를 넘으면 `board.ts` 가 `progress` 를 지워 단계 수로 세고 stderr 로 알린다. 넘지 않으면 새 단계가 진행률에 안 보일 수 있어 알린다.
`-` 로 시작하는 글은 옵션으로 읽혀 사용법 오류가 난다. `orch board add-step <항목> "10. - 하위 항목"` 처럼 쓰려는 단계 번호를 앞에 붙인다.
명시한 진행률을 지워 단계 수로 세려면 `board.ts set` 에 `--progress auto` 를 준다.

`--on "1455 merge"` 는 줄 끝에 `(#1455 merge)` 를 붙이고 기존 꼬리표는 바꾼다. 사건은 `pr`, `merge`, `deploy`, `release` 다. `stages` 가 있는 항목에 붙이면 기존 사건 단계의 자동 완료가 멈출 수 있어 경고한다. 자동 진행 표시만 바꿀 때는 줄 전체를 다시 쓰지 않고 위 `auto`, `ask`, `wait`, `plain` 동작을 쓴다.

`add-step` 과 `step … text` 로 쓴 글에 `#번호` 와 머지·배포·릴리스 낱말이 있는데 사건 꼬리표가 없으면 stderr 로 알린다. `stages` 나 사건 꼬리표로 관리하는 항목은 글에 적은 PR 번호로 단계를 끝내지 않는다. 둘 다 없는 항목은 글에 적은 번호의 PR 이 머지될 때 끝난다. 머지 뒤에 할 일에는 번호를 `(앞 사건: #N merge)` 로 적는다. `stages` 가 가리키는 단계의 글을 바꿀 때도 번호를 확인하라고 경고한다.

성공 출력은 `BOARD-SET <항목> <상태>`, `BOARD-STEP <항목> <번호> <동작>`, `BOARD-STEP-ADD <항목> <번호>` 한 줄이다. 단계 변경으로 상태도 바뀌면 `status=<상태>` 가 붙는다. `show` 는 `BOARD <항목> <상태> <끝낸>/<전체>` 와 미완료 번호 단계만 낸다. 명시 진행률이 앞서고 진행률이 없으면 `진행률 없음` 이다. `--full` 은 완료 단계와 참고 줄도 내며 완료 줄 앞에 `✓` 를 붙인다. 거절은 stderr 와 종료 코드 1, 사용법 오류는 2, 성공은 0 이다.

## 기능 항목

루프를 쓰는 보드 항목은 worker 하나의 일이 아니라 기능 하나의 진행을 담는다(RULE-BOARD-FEATURE). 기능이 아닌 일(버그 수정, 정리)은 이전 뜻 그대로 지시서의 `보드 항목 id:` 로 만든 항목이고 마일스톤 규칙을 쓴다. `feature` 와 `feature-repo` 로 기능 폴더를 가리킨다. 스펙을 처음 쓰는 항목은 스펙 PR 이 머지될 때 기능 폴더가 하나로 확인되면 두 칸을 채운다. 확인하지 못하면 `BOARD <id> feature-unknown` 을 알린다.

띄운 worker 가 맡은 기능 단계는 `N. 기능 <단계>` 번호 줄로 남기고, 그 번호들을 worker 줄의 `feature-steps` 에 적는다. 머지되면 그 PR 이 맡은 줄만 끝내고, 다음 단계가 있으면 새 번호로 `[ask] 기능 <다음 단계>` 줄을 더한다. 남은 구현 차수가 먼저라서 `implementation 1/2 verify` 를 머지하면 다음 줄은 `implementation 2/2` 다. 설계 PR 을 머지하면 구현이 몇 번에 나뉘는지 아직 모르므로 줄은 `implementation 1/1` 로 만든다. 설계 문서에 "PR 나눔" 표가 있으면 이 줄 대신 PR 줄이 생기고, 구현 이후의 반영과 항목 닫기는 아래 "PR 줄" 절을 따른다. 지시서가 `implementation 1/n` 으로 시작하면 띄우기가 그 줄을 `1/n` 으로 바꾼다. 띄울 때 같은 단계를 맡은 열린 줄(진행 표시나 구현 전체 수만 다른 줄 포함)이 있으면 새 줄을 더하지 않고 그 줄을 쓰며, 같은 단계를 기다리던 `[ask]` 줄은 지운다. 고를 수 있는 plan 단계는 PR 없이 완료 보고로 끝나고, 그 보고를 받으면 plan 줄을 끝내고 구현 줄을 다음 차례로 둔다.
기능 단계 뒤에 `: 설명` 이나 `(설명)` 을 붙여도 같은 단계로 보고, 띄울 때 설명과 단계 번호를 이어받는다.
`기능` 이나 단계 이름을 담았지만 이 꼴이 아닌 줄(`4. 구현 PR(...)`, `3. 기능 implementation 2/3 PR2`)은 단계로 읽지 않는다. 지시서 검사가 단계를 막을 때 그 줄을 함께 보이고, `add-step` 은 저장하되 `STEP-FORM-WARN` 으로 경고한다.

머지를 반영하는 보드 맞추기와 PR 마무리는 같은 규칙으로 보드 동작 `feature-advance` 하나를 보드 저장소에 쓴다. 줄 끝내기, 줄 더하기, 항목 상태, `pr` 와 `merged-pr` 칸이 한 잠금 안에서 함께 저장되거나 함께 저장되지 않는다. 읽은 뒤 줄이 바뀌었으면 잠금 안의 보드로 다시 판정하거나, 저장하지 않고 다음 틱이나 재시도에서 다시 읽는다. 이미 `merged-pr` 에 있는 PR 이면 아무것도 하지 않는다. 사람이 직접 부르는 명령이 아니다. 머지는 그 PR 을 가진 worker 줄이 걸린 단계에만 반영한다. 걸린 단계를 사람이 이미 끝냈으면 다음 단계를 더하거나 끝내지 않고 `BOARD <id> merge-not-advanced` 를 낸다. 스펙을 새로 만든 PR 인데 걸린 단계가 spec 이 아니면(줄을 다시 적어 번호가 다음 단계를 가리킨다) 그 단계를 끝내지 않고 `BOARD-SYNC-SKIP <id> stage-mismatch` 를 낸다. 두 경우 모두 머지만 `merged-pr` 로 옮기고 `BOARD-AUTO` 알림은 없다. PR 줄이 없는 항목에서 마지막 구현 단계(`기능 implementation` 의 N/N)를 맡은 PR 이 머지돼도, 같은 단계를 맡은 다른 worker 줄의 PR 이 아직 머지 전이거나 PR 없이 작업 중이면, 또는 머지 마무리의 마지막 PR 판정(같은 브랜치 지시서의 `참고: 뒤 PR` 절 포함)이 마지막 PR 이 아니라고 하면 그 단계를 끝내지 않고 머지만 `merged-pr` 로 옮긴다. 구현 PR 이 여럿인 기능은 마지막 구현 PR 의 머지에서 단계를 끝내고 verify 줄을 더한다. 보드 자동 진행 알림이 켜져 있으면 `STEP-READY` 로 코디네이터에게 다음 차례를 알린다. 마지막 단계가 머지되고 미완료 단계 줄이 없으면 항목을 닫는다. PR 없이 진행하는 단계는 담당 worker 의 성공 보고를 받아 끝낸다.

`orch board set <항목> --feature "<폴더>"` 는 `feature-repo` 가 가리키는 저장소에서 폴더를 확인하고 저장소 기준 상대 경로를 적는다. 그 칸이 없으면 명령의 주 체크아웃을 사용한다. `--feature ''` 로 기능 폴더 경로를 지운다.

없는 feature 경로는 `orch doctor` 가 `BOARD-FEATURE-MISSING <항목> <경로>` 로 알린다. 기능 id 는 경로의 마지막 폴더 이름이다. 같은 id 폴더가 `docs/features` 아래 다른 곳에 있으면 후보 경로를 보인다. `feature-repo` 가 있으면 그 checkout 만 보고, checkout 이 없으면 후보를 내지 않는다. done 항목은 알리지 않는다. 보드가 옛 형식이면 feature 검사 대신 `BOARD-OLD-FORMAT <경로>` 와 고칠 것을 낸다. 경고라 종료 코드를 바꾸지 않는다. 출력 계약은 `scripts/doctor/orch-doctor.ts` 머리 주석이 소유한다.

보드 맞추기가 한 항목의 기능 단계를 확인하지 못하면(맡은 worker 줄이 없거나, 줄이 맡은 단계 번호와 기능 단계 줄의 수가 다르면) 그 항목만 건너뛰고 `BOARD-SYNC-SKIP <id> <꼬리표>: <설명>` 경고를 루프 로그에 남긴다. 같은 틱의 다른 항목은 그대로 반영하고 종료 코드는 0 이다. 원인은 고치지 않으므로 경고가 틱마다 되풀이되면 코디네이터가 그 항목의 줄을 고친다. 꼬리표는 `core/feature-stages.ts` 의 `featurePlanProblem` 이 정한다. 머지 마무리(`finish-pr.ts`)는 같은 경우에 지금처럼 실패로 끝난다.

### PR 줄

설계 문서에 "PR 나눔" 표가 있는 기능 항목은 구현 이후의 진행을 단계 줄 대신 PR 줄로 보인다. 계약의 원본은 [PR 줄 스펙](../../../docs/features/board-feature-pr-rows/spec.md)과 [설계](../../../docs/features/board-feature-pr-rows/design.md)이고, 저장 형식과 보드 명령은 `extensions/work-board/bin/board.ts` 머리 주석의 "PR 줄" 이 소유한다.

- **생기는 때.** 설계 PR 이 머지되면 보드 맞추기, PR 마무리, 다른 세션 PR 연결이 머지 커밋의 설계 문서에서 표를 읽어 표의 PR 마다 줄을 만든다(`scripts/lib/board/design-table.ts`). 표가 없으면 예전처럼 `기능 implementation 1/1` 단계 줄을 더한다. 표가 깨졌거나 머지 커밋을 읽지 못하면 보드 맞추기는 `BOARD-SYNC-SKIP <id> design-invalid|design-unreadable: <이유>` 로 그 항목만 건너뛰고, PR 마무리는 실패로 끝난다. 다음 실행에서 다시 읽는다.
- **한 줄의 글.** `PR2 화면 #1109 · 리뷰 대기 · 기다림: main 충돌 해결` 처럼 표의 번호와 이름, 실제 PR, 진행, 기다림이다. 진행은 자동 상태(차례 전, 계획 전, 작업 중, CI 대기, 리뷰 대기, 머지 대기, 사용자 결정 대기, 머지됨)이고, 루프가 틱마다 열린 PR 의 CI 와 리뷰 판정으로 맞춘다(`scripts/loop/steps/pr-rows.ts`). 조회에 실패한 줄은 마지막 상태를 둔다.
- **코디네이터가 적는 것.** `orch board pr-row <항목> <번호> --progress "<문구>" --wait "<문구>"` 로 진행 문구와 기다림을 따로 적는다. 빈 글은 그 칸을 지운다. 문구를 적은 뒤 자동 상태가 바뀌면 화면이 지금 상태를 괄호로 붙인다. PR 줄의 진행을 일반 단계 줄에 적으면 보드 명령이 이 명령을 알리는 경고를 내고 그대로 저장한다.
- **worker 배정.** 지시서의 `board.pr_row`(옛 형식은 머리의 `PR 줄: <번호>`)가 줄을 정한다. 없으면 브랜치 이름의 `-prN`, 단계 글 `기능 implementation N/M` 의 설계 PR 나눔 번호 N 순으로 고르고(PR 줄이 둘 이상이면 생략한 차수는 근거로 쓰지 않는다), 띄우기가 `BOARD-PR-ROW <항목> PR<번호> <이름>` 으로 붙은 줄을 알린다. 근거가 모두 없으면 가장 앞 줄로 추측하지 않고 worker 줄만 남긴 채 `BOARD-PR-ROW-UNPICKED` 로 알린다. 그 worker 가 연 PR 은 줄에 걸린다. 이미 뜬 worker 는 `orch board pr-row <항목> <번호> --assign <워크트리>` 로 옮긴다.
- **잘못 붙은 PR 바로잡기.** `orch board pr-row <항목> <번호> --detach <PR>` 은 그 줄에서 PR 을 떼고, `--move <PR>` 은 걸린 줄에서 떼어 이 줄에 건다. 머지됨으로 표시된 줄에도 쓴다. 그 PR 을 맡은 worker 의 배정도 함께 풀거나 옮기고, 어느 줄에도 없던 PR 을 옮기면 항목에서 머지된 PR 이면 머지로 건다. 머지 반영을 놓쳐 항목의 `pr` 칸에 남은 머지 PR 은 `--move <PR> --merged` 로 머지로 걸고 `merged-pr` 로 옮긴다.
- **머지 반영.** 줄에 걸린 PR 이 모두 머지돼야 그 줄이 머지됨이다. 계획 단계 worker 가 PR 나눔 표보다 먼저 연 첫 PR 처럼 줄 대신 구현 단계 줄(`기능 implementation 1/M`)을 맡은 worker 의 PR 은 머지 때 그 PR 나눔 번호의 빈 줄에 걸고 머지로 적는다. 그 줄에 이미 다른 PR 이 있으면 걸지 않고 건너뛴다. 마지막 줄이 머지되고 다른 미완료 단계가 없으면 항목이 done 이 된다. 끝나지 않은 기능 verify, docs-consolidate 줄은 PR 줄이 모두 머지되면 다시 보이고 미완료 단계로 세어, 그 단계를 끝낼 때까지 항목이 진행 중으로 남는다. 머지된 줄이 둘 이상이면 `머지됨: PR1 #1060, PR2 #1100` 한 줄로 묶여 보이고 진행률은 PR 수만큼 센다.
- **알림.** 앞 PR 이 모두 머지돼 차례가 된 줄마다 `STEP-READY <항목> ask PR<번호> <이름>` 을 한 번 보낸다. 설계 머지 직후의 첫 줄도 같다. worker 는 코디네이터가 띄운다.
- **PR 나눔이 바뀔 때.** 더 새 설계 PR 이 머지되면 이름으로 줄을 맞춘다. 표에서 빠진 줄은 열린 PR 이 걸려 있으면 옛 이름으로 끝에 남기고 `BOARD-PR-ROW-KEPT` 로, 배정된 줄이 없어진 worker 는 `BOARD-PR-ROW-UNASSIGNED` 로 알린다. 남은 줄은 `orch board show <항목> --json` 의 줄 id 를 `--row-id` 로 주어 고친다. 그 줄의 PR 을 머지 없이 닫았으면 `orch board pr-row <항목> --row-id <줄 id> --drop` 으로 줄을 치운다. 치우지 않으면 그 줄이 항목 완료를 막는다.

**자동 반영 되돌리기.** 보드 맞추기와 PR 마무리가 worker PR 머지를 반영하면(기능 단계, 마일스톤과 일반 항목의 머지, 사건 꼬리표의 머지) 그 반영이 바꾼 줄과 칸을 항목에 기록한다. 루프 보드 단계는 새 기록마다 주 Run 에 `BOARD-AUTO <id> merge PR #<N> <끝낸 단계> -> <더한 단계>, 되돌리기: orch board undo <id>` 를 한 번 DIGEST 로 모은다. 잘못 반영했으면 `orch board undo <id>` 가 그 반영을 한 번에 되돌린다. 성공하면 `BOARD-UNDO <id> <종류> PR #<N>`, 반영 뒤 기록한 줄이나 칸이 다시 바뀌었거나 기록이 없으면 `BOARD-UNDO-REFUSED <id>: <이유>` 와 종료 코드 1 이다. 기록에 없는 줄의 변경은 되돌리기를 막지 않는다. 반영 다음 틱의 사람 차례 상태 맞추기(1시간 안)는 같은 반영으로 함께 되돌린다. 되돌린 PR 은 `auto-undone` 에 남아 보드 맞추기, PR 마무리, 압축 뒤 사건 목록이 다시 반영하거나 보이지 않는다. PR 없는 보고, 배포, 시각 대기, 끊김 줄 반영은 기록하지 않는다. 기록 규칙은 `extensions/work-board/references/behavior.md` 의 "자동 반영 기록과 되돌리기" 가 소유한다.

**다른 세션 PR 연결.** 루프 보드 단계는 보드 맞추기 다음에 기준 브랜치를 fetch 해 새 머지 PR 을 찾는다. 만든 세션, Run, 사람인지를 가리지 않는다. 최종 변경 파일이 기능 폴더 아래에 있거나 커밋 가운데 하나가 그 기능의 계획 폴더(`tasks/<계획>/`)를 바꾼 PR, 본문에 `기능: docs/features/<기능>/` 줄이 있는 PR 을 그 폴더를 가리키는 doing, wait 항목(`feature-repo` 가 이 저장소)에 붙인다. 바꾼 파일로 정한 단계(spec.md 추가나 확인 줄은 spec, design.md, technical-design.md, spec.md 의 `## 기술 설계` 절은 technical-design, 계획 폴더를 만들었다 지웠거나 지운 PR 과 본문 `기능:` 줄이 그 폴더를 가리키는 PR 은 설계 문서나 스펙을 함께 고쳐도 implementation 한 차수다. 파일로도 찾았어도 본문 줄이 그 폴더를 가리키면 이 단계 하나다)가 첫 미완료 기능 단계와 같을 때만 `feature-advance --auto link:<PR>` 로 그 줄을 끝내고 다음 줄을 더한다. 항목마다 한 틱에 하나, 머지된 순서대로다. 연결도 위 되돌리기 기록을 남겨 `BOARD-AUTO <id> link ...` 알림과 `orch board undo` 를 그대로 쓴다.
판정이 둘 이상이거나, 첫 미완료 기능 단계와 다르거나, 같은 폴더 항목이 둘 이상이거나, 보드 명령이 거절하면 붙이지 않고 `BOARD-LINK-HOLD <id> PR #<N>: <이유>, 무시: orch board ignore <id> <N>` 을 PR 마다 한 번 보낸다. 첫 미완료 기능 단계가 바뀌면(항목이 둘이었으면 하나로 줄면) 다시 판정한다. `orch board ignore <항목> <PR>` 은 그 PR 을 다시 판정하지 않고 사건 목록에서도 뺀다. 판정할 파일이 없는 PR(계획만 더한 PR, 검증 기록이나 README 만 고친 PR)은 조용히 넘긴다. 보드 맞추기와 PR 마무리가 맡는 PR(worker 줄의 PR 이나 브랜치, 마무리 중인 PR, 요청 항목), 이미 반영했거나 되돌린 PR, 항목이 생기기 전에 머지된 PR 은 보지 않는다.
`orch board follow [--dry-run] [--since <커밋>]` 은 같은 일을 한 번 돈다. `--dry-run` 은 보드와 기록을 쓰지 않고 판정 줄(`BOARD-FOLLOW <id> PR #<N> link <단계> -> <더한 단계>`, `held <이유> <판정 단계>/<첫 미완료 단계>`, `skip`)만 보이며, `--since` 는 지난 머지를 다시 본다. 기록은 `<orch 루트>/state/board-follow.json` 이고 판정 규칙은 `scripts/board/board-follow.ts` 와 `scripts/core/feature-link.ts` 머리 주석이 소유한다.

### 이슈와 맡은 쪽

항목의 `issue` 칸에 GitHub 이슈가 있으면 창이 제목 앞에 맡은 쪽(`claim` 칸)을 보이고, worker 띄우기는 현재 인스턴스가 맡았을 때만 시작한다. `claim` 과 `handoff` 칸은 `orch board claim`, `orch board handoff` 가 쓴다. 명령과 판정은 [인스턴스 분배의 맡음과 인계](instance-distribution.md#맡음과-인계)가 소유한다.

**GitHub 이슈.** 저장소 설정 `issues.enabled` 를 켜면 새 작업 항목에 GitHub 이슈가 생기고 `issue` 칸에 적힌다. `issues.scope` 로 만들 범위를 고른다. 범위를 처음 적용할 때 이미 있던 항목은 기존 항목으로 보고 자동 생성을 건너뛴다.

- 기본값 `feature` 는 기능 항목에 이슈를 만든다. 확인한 스펙으로 시작하면 worker 를 띄우기 전에, 스펙 인터뷰로 시작하면 스펙 PR 이 머지된 뒤에 만든다. 스펙의 제목, 목표 절의 앞 두 문장, 스펙 링크를 쓴다.
- `all` 은 루프를 쓰지 않는 항목과 스펙 인터뷰 항목에도 worker 를 띄우기 전에 이슈를 만든다. 제목과 배경 절의 첫 줄은 지시서에서 읽는다. 지시서 없이 직접 올린 항목은 보드 제목을 쓴다. 스펙이 기본 브랜치에 있으면 링크를 본문에 넣고, 스펙 PR 이 나중에 머지되면 같은 이슈 본문에 링크를 더한다.
- 제목과 본문은 비공개 낱말을 검사한다. 검사에 걸리거나 낱말 목록이 없으면 만들기를 건너뛰고 `ISSUE-LEAK` 또는 `ISSUE-SKIP` 으로 알린다. 원격 인스턴스로 넘길 때는 이미 연결한 이슈를 그대로 쓴다.
- 수동 명령과 상주 루프는 완료(`done`)나 결정 대기(`decide`) 항목에 새 이슈를 만들지 않는다. `orch board issue <항목>` 으로 진행 중인 항목의 만들기나 Project 추가를 다시 시도한다. 범위가 `feature` 이고 기능 폴더가 비어 있으면 `orch board set <항목> --feature "<폴더>"` 로 채운다.
- `orch board issue <항목> --attach <번호 또는 주소>` 는 이미 있는 이슈를 붙인다. 지시서 머리의 `이슈: <번호 또는 주소>` 줄도 띄울 때 같은 일을 한다.
- `orch config set issues.link_from_task true --json` 으로 켜면 보드 업무 칸의 같은 저장소 이슈 주소와 지시서의 `업무: #42` 또는 이슈 주소를 연결한다. 이미 연결한 이슈나 명시한 이슈가 있으면 이를 우선한다.
- 연결된 항목이 모두 완료되면 상주 루프가 머지된 PR 을 모아 댓글 한 건을 달고 닫는다. [배포 뒤 확인](#배포-뒤-확인)처럼 아직 끝나지 않은 단계가 있는 동안은 열어 둔다. 진행 중인 항목 없이 완료 전에 지운 항목이 있으면 "계획 안 함"으로 닫고 `ISSUE-CLOSED` 로 알린다. 인계나 다른 맥의 맡음이 있으면 기다린다. 업무 참조로 연결한 항목이 하나라도 있으면 해당 저장소의 `issues.link_from_task` 가 켜져 있을 때만 닫는다.

## 마일스톤 단계

단계 정의는 한 줄이 단계 하나다. 줄 앞 꼬리표가 그 단계를 끝낼 사건이고, 꼬리표가 없는 줄은 코디네이터가 끝내는 수동 단계다.

| 꼬리표 | 끝내는 때 | 끝내는 명령 |
| --- | --- | --- |
| `[pr]` | 항목의 PR 이 열렸다 | `board-sync.ts` |
| `[merge]` | PR 이 머지됐다 | `board-sync.ts`, `finish-pr.ts` |
| `[deploy]` | `finish.deploy_workflow` 가 머지 커밋을 성공으로 배포했다 | `board-sync.ts`, `finish-pr.ts` |
| `[release]` | 저장소가 정한 릴리스에 그 PR 이 들었다 | `board-release.ts` |

사건 하나는 그 사건과 앞 사건의 단계를 함께 끝낸다. 업무의 중간 PR 은 `[deploy]` 까지만 끝내고, 마지막 PR 만 `[release]` 와 done 으로 간다.

앞 PR 이 열린 항목에 새 브랜치의 후속 worker 를 붙이면 머지 단계 한 줄(`PR 머지 (<워크트리>)`)이 다음 번호로 더해지고(단계 정의에 `[pr]` 이 있거나 옛 두 줄 항목이면 PR·머지 두 줄), 그 번호는 후속 줄의 `stages` 에 적힌다. 각 PR 의 머지가 자기 단계만 끝내며, 한 틱에 항목마다 머지 하나만 반영한다. pr 칸에 열린 PR 이 남은 동안은 마지막 PR 이 아니라서 done 이 아니고, 배포 단계는 마지막으로 머지된 PR 의 배포로 끝난다. 앞 PR 이 아직 없거나 이미 머지됐으면 단계를 더하지 않고, 다시 열기(마일스톤 전체를 붙임)는 그대로다. 규칙의 원본은 `skills/orch/scripts/core/milestones.ts` 맨 위 설명의 「PR 묶음」 이다.

단계는 아래 순서로 처음 있는 것을 쓴다. 띄울 때 항목을 새로 만들거나 done 항목을 다시 열 때만 정하고, 이미 있는 항목의 단계는 바꾸지 않는다.

1. 지시서의 `## 보드 단계` 절. 번호 줄만 읽는다
2. `.orch/config.json` 의 `board.steps`
3. 기본값 `[merge] PR 머지` 한 줄

기본 단계는 PR 이 열려도 끝나지 않고 머지 때 끝난다. PR 이 이어지면 `board-sync.ts` 가 줄을 `1. PR #123 머지` 로 고쳐 번호를 보인다. 이미 `[pr] PR`, `[merge] 머지` 두 줄(`stages: pr=1,merge=2`)로 만든 옛 항목은 그대로 두 줄로 처리한다. 기능 항목은 위 「기능 항목」의 단계 줄이 기본 단계를 대신한다.

프론트매터의 `permissions` 에 `pr-create` 가 없으면 PR 없는 일이다. `kind: pr` 은 기존 PR 을 맡는다. 기존 줄 형식의 판정은 [지시서 완료 기준](spec-writing.md#넣을-것)을 따른다. PR 없는 일은 지시서 `## 할 일` 의 맨 앞 번호 줄을 단계로 쓴다. 번호 줄이 없으면 `보고 받기(worker_done)` 한 줄이다. 아래 「worker 보고로 단계 끝내기」 가 이 단계를 끝낸다.

배포와 릴리스 단계는 그 흐름을 가진 저장소가 `board.steps` 로 둔다. 배포 워크플로가 있어도 코어가 배포 단계를 만들지 않는다.

```json
{
  "board": {
    "steps": ["[pr] PR", "[merge] 머지", "[deploy] 검증 환경 배포", "[release] 운영 반영"],
    "done_after": "release"
  }
}
```

```markdown
## 보드 단계

1. [pr] 설정 PR
2. 사용자 확인
3. [merge] 머지
```

머지 사건 단계는 PR 상태가 MERGED 이면 끝난다. PR 본문의 기능 완료 근거 블록은 보지 않는다. 끝내지 못한 사건 단계는 `BOARD <id> event-skipped ...` 와 `BOARD <id> remaining-events ...` 로 이유와 남은 단계를 출력한다. 항목은 사건과 단계 번호의 짝을 `stages` 필드(`pr=1,merge=2`)에 둔다. 사건 꼬리표도 `stages` 도 없는 옛 항목의 규칙은 `board-sync.ts` 머리 주석이 소유한다.

**done 으로 바꾸는 때는 `board.done_after` 가 정한다.** 값은 `merge`, `deploy`, `release` 이고 기본은 `merge` 다.
마지막 PR 이 그 사건 단계에 이르면 그 번호까지의 남은 단계를 끝내고 done 으로 바꾼다. 항목에 그 사건 단계가 없으면 항목에 있는 가장 늦은 사건 단계에서 바꾼다.
그 뒤 번호에 끝나지 않은 수동 단계(꼬리표 없는 줄, 다음 PR 같은 것)가 남았으면 done 으로 바꾸지 않고 사건 단계만 끝낸다. 그 뒤에 남아도 되는 것은 나중 사건이 끝낼 사건 단계뿐이다.
`[wait]` 단계는 번호가 그 지점 앞이어도 끝내지 않는다. 그 단계가 열려 있으면 항목을 done 으로 바꾸지 않는다. 조건 전체가 그 PR 머지인 wait 만 함께 끝난다. 확인만 남았으면 같은 구간의 다른 단계는 끝내고 항목은 done 으로 바꾸지 않는다. 사람 차례만 남으면 아래 사람 차례 규칙이 상태를 wait 로 바꾼다.

**worker 보고로 단계 끝내기.** 성공한 `worker_done` 의 제목이나 본문에 `steps=2,3` 이 있으면 루프가 지시서 「할 일」 2, 3 번으로 만든 단계를 끝낸다. 짝은 PR 없는 지시서로 단계를 만들 때 worker 줄의 `todo-steps` 에 남긴다. PR 있는 일은 할 일과 보드 단계가 다른 일이라 `steps=` 로 끝내지 않는다. 보고는 그 항목을 지금 맡은 worker 의 것만 받는다. 사건 단계(`stages` 와 줄 `stages` 의 번호, 줄 앞 사건 표시, 줄 끝 사건 꼬리표)와 `[wait]` 단계는 보고로 끝내지 않는다. 번호 없는 `worker_done` 은 그 worker 줄의 `todo-steps` 가 가리키는 단계만 끝낸다. 짝이 없으면 일반 단계를 끝내지 않고, `보고 받기(worker_done)` 한 줄만 담당 worker 의 완료로 끝낸다. 남은 단계가 있으면 항목은 doing 으로 둔다. 열린 단계가 없을 때만 done 으로 바꾼다. 리뷰·검증 항목과 기능 항목은 대상이 아니다. 규칙은 `board-sync.ts` 머리 주석의 `--worker-steps` 가 소유한다.

**`board-release.ts` 를 언제 부를지는 저장소가 정한다.** 릴리스 PR 을 머지한 뒤 오버레이의 절차나 `after-deploy` 같은 이벤트 핸들러에서 부른다.
`--release <PR>` 은 그 PR 의 머지 커밋이 품은 PR 을 `pr` 필드에 둔 항목을, `--pr <N>` 은 그 번호가 `pr` 이나 `merged-pr` 필드에 든 항목을 끝낸다. `--dry-run` 은 보드를 고치지 않는다.

```bash
orch board release --release "$RELEASE_PR"
```

**PR 머지 반영은 `board-sync.ts` 에 맡긴다.** 판정은 스크립트 머리 주석이 소유한다.
결정과 다음 할 일처럼 사람만 아는 단계는 코디네이터가 직접 쓴다. 부르는 시점은 아래 「갱신 담당」 표의 「틱마다」 행에 있다.

## 직접 작성한 사건 단계

코디네이터가 직접 항목을 쓸 때는 자동으로 끝낼 단계의 줄 끝에 `(#665 merge)` 처럼 PR 번호와 사건을 붙인다.
`pr`, `merge`, `deploy`, `release` 를 쓰며, `3. develop 머지 (#665 merge)`, `4. dev 배포 (#665 deploy)`, `5. real 반영 (#665 release)` 처럼 적는다.
꼬리표가 있는 항목은 진행률을 세는 쪽의 사건 단계만 끝낸다. 꼬리표 없는 줄과 항목 상태는 코디네이터가 관리한다.
`stages` 와 함께 있어도 줄 끝 꼬리표를 우선한다. `finish-pr.ts` 도 꼬리표 항목은 일괄 완료하지 않고 `board-sync.ts` 에 맡긴다. 창에서는 꼬리표를 숨기지만 원본과 `board.ts steps` 출력에는 남는다.

## 배포 뒤 확인

기능의 기본 완료 조건과 이 단계를 두는 경우는 [기능 검증과 완료](feature-loop.md#기능-검증과-완료)를 따른다.

배포 뒤에 조회 한 번으로 닫히는 단계에는 코디네이터가 확인 명령을 붙인다. worker 는 보드를 고치지 않고 확인 방법을 보고에 적어 넘긴다.

```bash
orch board check <항목> <번호> --command "gh release view v1.2.0" --expect "v1.2.0" --pr <N>
orch board check <항목> <번호> --clear
```

- 루프는 `--pr` 의 머지 커밋 배포 성공(배포 설정이 없으면 머지)을 본 뒤, 보통 틱마다 명령을 셸 없이 돌린다. 종료 코드 0 이고 stdout 에 기대 글이 있으면 그 단계를 `--auto check:<N>` 로 끝낸다. 통과 알림은 따로 없고, 반영 알림(`BOARD-AUTO <id> check ...`)과 다음 단계 알림이 지금 규칙대로 나간다.
- 명령은 작은따옴표, 큰따옴표, 공백으로만 나눈다. 백슬래시, 닫히지 않은 따옴표, 따옴표 밖의 파이프, 세미콜론, `&`, 리다이렉트, 명령 치환, 줄바꿈은 돌리지 않는다.
- 첫 낱말에 `/` 가 있으면 그 경로가 `worker.readonly_tools` 에 정확히 있을 때만 다음 판정으로 간다. 이름만 gh 인 임의 실행 파일을 막는다.
- 첫 낱말의 이름이 gh 가 아니면, 그 낱말이 등록 목록에 정확히 있을 때만 허용하고 인자는 보지 않는다. 쓰기 하위 명령이 있는 도구를 등록하면 막지 못하므로 등록하지 않는다.
- 이름이 gh 이면 등록한 경로여도 조회 하위 명령(`pr view|list|checks|diff`, `run view|list`, `release view|list`, `issue view|list`, `repo view`)만 허용한다. `gh api`, `--web`, `-w`, 짧은 옵션에 `w` 가 묶인 것, `--watch` 는 거절한다. 등록 검사보다 이 규칙을 먼저 본다.
- 거절은 붙일 때 `CHECK-WARN` 으로, 돌릴 때 `STEP-CHECK-REFUSED <id> <번호>: <이유>` 로 한 번 알린다. 허용 규칙의 원본은 `scripts/core/step-check.ts` 다.
- 기다릴 PR 이 머지되지 않고 닫혔으면 `STEP-CHECK-FAIL` 을 한 번 보내고 멈춘다. 다른 PR 로 다시 붙인다.
- 실패하면 배포를 본 때와 붙인 때 가운데 늦은 때부터 30분 동안 60초마다 다시 돌린다. 그래도 실패면 단계를 열어 둔 채 `STEP-CHECK-FAIL <id> <번호> PR #<N>: ...` 를 마지막 출력과 함께 한 번 보내고 멈춘다. 다시 붙이면 처음부터 센다.
- 배포 뒤 할 일의 미러 줄(`배포 뒤 확인 (PR <N>) · ...`)에 붙이면, 붙은 동안 그 할 일은 `FOLLOWUP-READY` 에서 빠지고 통과하면 `orch followup done` 과 같은 경로로 할 일도 끝난다. 압축 뒤 사건 목록도 확인이 붙은 단계를 배포 사건에서 뺀다.
- `orch board undo` 로 확인 통과를 되돌리면 단계가 다시 열리고 그 단계의 확인이 지워진다. 이미 끝낸 배포 뒤 할 일과 다시 띄운 마무리는 되돌리지 않는다.
- 실행 규칙과 상태 파일(`state/board-checks.json`)은 `scripts/lib/advance/step-checks.ts` 머리 주석이 소유한다.

## 자동 진행 표시

꼬리표 없는 수동 단계 줄의 번호 뒤 맨 앞에 다음 표시를 붙인다. 표시의 꼴은 `extensions/work-board/hooks/step-marks.js` 가 소유한다.

| 표시 | 뜻 |
| --- | --- |
| `[auto]` | 미리 허락된 일이므로 코디네이터가 근거를 확인하고 묻지 않고 띄운다 |
| `[ask]` | 사용자가 정한다 |
| `[wait]`, `[wait: <조건>]` | 조건을 기다린다 |

```text
2. [auto] PR4 회차 추이 API (계획: docs/features/x/tasks/pr4)
3. [ask] real 활성화
4. [wait: 2026-11-10 19:00] real 19:00 회차
5. [wait] 기획 답 (#665 merge)
```

표시는 코디네이터가 붙인다. worker 는 계획에서 나눈 남은 PR 목록을 `worker_done` 에 적어 넘기고 보드를 고치지 않는다. `[pr]`, `[merge]`, `[deploy]`, `[release]` 사건 단계와 `stages` 필드에 든 번호의 줄에는 붙이지 않는다. 붙여도 자동 진행 표시로 읽지 않는다.

`[auto]` 는 [기능 루프의 다음 단계 worker 규칙](feature-loop.md#전이)에 따라 이어 띄울 단계에도 붙인다. 배포·회차 뒤 정리와 다시 재기, 리뷰 지적 반영과 머지에도 붙일 수 있다. 새 사용자 결정이나 지시서 허락 범위 밖의 real 쓰기·배포에는 `[ask]` 를 붙인다. 외부 글 게시 자체는 지시서의 허락을 따른다.

`[auto]` 줄에는 `(스펙: <경로>)`, `(계획: <경로>)`, `(앞 사건: #N merge)` 중 하나 이상의 근거를 적는다. 여러 근거는 모두 맞아야 한다. 절대경로는 그 자리, 상대경로는 저장소 기본 checkout 기준이다. 근거 괄호 안의 PR 번호는 그 줄을 끝내지 않는다. 줄 끝 사건 꼬리표 `(#N merge)` 는 그 사건에 그 줄을 끝내므로 앞 사건 근거 대신 쓰지 않는다.

줄 끝 꼬리표가 하나라도 있는 항목은 꼬리표 줄만 스크립트가 끝내고 항목 상태는 코디네이터가 바꾼다. 직접 쓴 항목에서는 PR 이 끝낼 줄마다 꼬리표를 붙인다. 마일스톤 항목(`stages` 필드가 있다)에는 꼬리표를 붙이지 않고, 표시 줄은 done 지점(`board.done_after`) 뒤 번호에 둔다. 앞 번호의 수동 줄은 마지막 PR 이 done 지점에 이를 때 함께 끝난다. `[wait]` 줄은 번호가 앞이어도 끝내지 않고, 열려 있으면 항목을 done 으로 바꾸지 않는다. `--board-id` 로 항목을 정한 마무리는 남은 줄과 상관없이 항목을 닫지만, 끝나지 않은 `[wait]` 가 있으면 닫지 않고 알린다.

`[Auto]`, `[maybe]` 처럼 꼴이 다른 표시는 표시 없는 줄로 읽는다. 옛 줄은 한꺼번에 고치지 않고 단계를 새로 쓰거나 고칠 때 표시를 붙인다. 루프는 doing·wait 항목의 첫 미완료 `[auto]`·`[ask]` 단계에 `STEP-READY` 를 바로 보낸다. worktree·branch 가 비어 있어도 본다. `[auto]` 는 worker 와 열린 PR 이 없음을 확인한 틱에만 알리고 `[ask]` 는 그 조건 없이 알린다. 같은 글은 루프를 다시 띄워도 다시 알리지 않으며 줄 끝 사건 꼬리표만 붙인 것은 글 변경으로 보지 않는다.

`[wait]` 는 멈춤 알림을 보내지 않는다. `[wait: YYYY-MM-DD HH:MM]` 은 머신 로컬 시각이 지나면 첫 미완료 여부와 관계없이 그 줄만 끝낸다. 그 동작만으로는 항목 상태를 바꾸지 않는다. 남은 열린 표시 없는 줄이나 `[auto]` 가 있으면 사람 차례 규칙이 같은 틱에 doing 으로 바꿀 수 있다.

`stages` 와 사건 꼬리표가 모두 없는 항목은 PR 머지 때 근거 괄호 밖에 그 PR 번호를 적은 단계를 끝낸다. `--on` 으로 단 `(#N merge)` 꼬리표는 지정한 PR 의 머지를 따른다. `[wait]` 단계는 조건 전체가 `PR #N 머지` 또는 `#N merge` 처럼 그 PR 의 머지를 가리킬 때 끝난다. 마일스톤 항목도 같다. 다른 조건의 `[wait]` 는 본문에 그 PR 번호가 있어도 열어 둔다. 잘못된 날짜와 자동으로 판정하지 않는 글 조건은 사람이 끝낸다.

사람 차례만 남은 doing 항목은 상태를 wait 로 바꾼다. 열린 단계가 하나 이상이고 모두 사람 차례이며, 살아 있는 worker 와 열린 PR 이 없을 때다. 사람 차례는 `[ask]` 와, 시각도 사건도 아닌 `[wait]` 다. `board.auto_advance` 가 false 이면 `[ask]` 는 표시 없는 줄이라 사람 차례가 아니다. `[wait: 사용자]`, 조건 없는 `[wait]`, 잘못된 날짜, 다른 저장소의 회신을 적는 글 조건이 여기 든다. `[wait: YYYY-MM-DD HH:MM]` 과 `[wait: 사건 <이름>]` 은 루프가 끝내므로 사람 차례가 아니다. 이번 틱에 닫히는 줄은 열린 단계에서 뺀다. pr 칸의 PR 을 모두 보고, 하나라도 열려 있으면 열린 PR 로 본다. 하나라도 상태를 읽지 못하면 상태를 바꾸지 않는다. wait 항목은 표시 없는 단계나 `[auto]` 가 열려 있거나, 살아 있는 worker 나 열린 PR 이 생기면 doing 으로 되돌린다. 첫 열린 단계가 사람 차례이고 살아 있는 worker 가 없으면, 열린 PR 이 모두 draft 이거나 뒤에 표시 없는 줄이나 `[auto]` 가 있어도 wait 를 유지하고, draft 가 아닌 열린 PR 이 있으면 doing 으로 되돌린다. 단계도 진행률도 없으면 doing 으로 바꾸지 않는다. 꼬리표가 있는 항목과 decide 항목은 이 규칙으로 상태를 바꾸지 않는다. 사건 단계만 열린 wait 항목은 doing 으로 올리지 않는다.

`[wait: 사건 <이름>]` 은 사건 대기다. 상주 루프가 느린 틱마다 `board.wait_events` 의 그 이름 명령을 돌려 0 이면 그 줄만 끝내고 `WAIT-EVENT <항목> <번호> <이름>` 을 바로 보낸다. 1 이면 그대로 둔다. 이름이 설정에 없거나, 명령이 다른 코드로 끝나거나, 시간 상한·출력 한도를 넘거나, 띄우지 못하면 줄을 그대로 두고 `WAIT-EVENT-ERROR` 를 한 번 보낸다. 명령은 항목을 띄운 저장소가, 띄운 저장소가 없으면 보드 파일이 든 저장소가 돌린다. 둘 다 없으면(홈 보드) 「확인할 저장소 없음」 으로 한 번 알린다. 규칙은 `scripts/lib/advance/wait-events.ts` 머리 주석이 소유한다. 표시 없는 줄은 기존 멈춤 알림을 유지하고, 띄운 `[auto]` 의 worker·PR 이 모두 없어지면 30분(`pipeline.idle_min`) 뒤 한 번 알린다. 띄운 기록이 있으면 연결 필드가 비었거나 상태가 wait 여도 본다.

마지막 `WORKER-LIMITED` 시각은 머신 전체가 공유한다. 한도 알림과 상관없이 `auto-check` 를 통과하면 띄우기를 시도한다. 마지막 한도 알림 뒤 30분이 지나면 전에 알렸지만 띄우지 않은 `[auto]` 를 한 번 더 알린다. 30분이 지난 뒤 처음 알린 단계에는 재알림이 없다. `board.auto_advance: false` 면 `STEP-READY` 를 끄고 `[auto]`·`[ask]` 를 표시 없는 줄처럼 본다. `[wait]` 와 시각 wait, 사건 wait 는 그대로다.

표시를 바꾸는 명령과 띄우는 절차는 [`replying.md` 「다음 단계 이어 가기」](replying.md#다음-단계-이어-가기)가 소유한다.

## 갱신 담당

| 시점 | 담당 | 갱신하는 것 |
| --- | --- | --- |
| worker 를 띄운 뒤 | `launch-worker.ts` | 지시서의 보드 항목 id 로 항목을 찾거나 만들어 doing 으로 두고 위 「마일스톤 단계」 로 `stages` 필드를 둔다. 항목 찾기 순서(`core/board-find.ts`), 제목 정하기, 같은 업무의 다음 PR 을 이어 쓰는 규칙, `중간 과정: PR #N` 줄, done 항목 다시 열기는 `launch-worker.ts` 와 `scripts/lib/board/board.ts` 의 `registerBoard`·`specTitle` 주석이 소유한다. 항목이 이미 있으면 제목과 단계는 사용자가 정한 마일스톤이라 그대로 둔다. 업무 연결 줄의 꼴은 `board.task_line` 이 정한다. 번호는 `task-ref`, 같은 줄의 어댑터 호스트 주소는 `task` 에 빈 칸일 때만 넣는다. 새 제목에는 번호를 붙이지 않고 같은 업무는 번호 칸으로 먼저 찾는다 |
| 성공한 `worker_done` | `orch-loop.ts`, `board-sync.ts` | 위 「worker 보고로 단계 끝내기」 대로 `steps=` 의 단계나, 번호 없는 보고이면 그 worker 가 맡은 단계를 끝낸다 |
| 준비됨 `worker_done` | `orch-loop.ts` | 그 PR 의 브랜치로 `pr` 필드가 빈 항목을 찾아 `pr` 필드를 채우고 PR 제목의 번호(`finish.task_pattern`)를 업무 칸(`task`, `task-ref`)이 둘 다 빌 때만 넣는다 |
| 틱마다 | `orch-loop.ts` → `lib/board/task-links.ts` | 번호만 있는 열린 항목의 업무 주소를 어댑터로 만들어 채운다. 실패는 항목·번호마다 한 번 `TASK-LINK-FAIL` 로 남기고 30분마다 다시 해 본다 |
| 틱마다 | `orch-loop.ts` → `board-sync.ts` | 항목의 `pr` 필드를 연결할 때 PR 제목의 번호(`finish.task_pattern`)를 업무 칸(`task`, `task-ref`)이 둘 다 빌 때만 넣고, 마일스톤 항목의 PR 이 열려 있으면 `[pr]` 단계를 끝내고, 없어진 워크트리 이름을 비우고, 결정 항목이 바뀌면 REMINDER 를 한 번 기록한다. 판정은 `board-sync.ts` 머리 주석이 소유한다 |
| 틱마다 | `board-sync.ts` | 사람 차례만 남은 doing 항목을 wait 로 바꾸고, 일이나 worker 나 열린 PR 이 생긴 wait 항목을 doing 으로 되돌린다. 판정은 `board-sync.ts` 머리 주석이 소유한다 |
| 틱마다 | `orch-loop.ts` → `board-sync.ts` | 끊김(lost)으로 적힌 worker 줄도 그 틱에 읽은 Orca 행으로 다시 본다. 같은 dispatch 가 열려 있고 끝으로 보이지 않으면 작업 중으로, 성공으로 끝났으면 done 으로 고쳐 쓴다. 같은 Task 와 워크트리에 더 새 dispatch(`orch worker resume` 이 연 것)가 있으면 그 dispatch 의 상태를 따른다. 띄운 직후 잠깐의 상태(`liveness_exited` 등)로 줄이 끊김으로 굳지 않게 하려는 것이다. 줄의 PR 이 머지된 뒤(항목의 `merged-pr` 에 있거나 done 항목의 `pr` 칸에 있다) 완료 보고 없이 `process_exited` 로 failed 가 된 줄은 남은 일이 없어 done 으로 고친다. 같은 Task 가 다른 워크트리에서 더 새 dispatch 를 띄웠거나, 같은 워크트리에 더 늦게 적힌 다른 dispatch 의 줄이 있으면 옛 줄은 done 으로 고친다. 워크트리가 정리돼 없어졌고 줄의 브랜치와 PR 번호로 열린 PR 이 없는 줄도 done 이다(열린 PR 목록을 읽지 못한 틱은 이 기준을 보지 않는다). 보고 받기(worker_done) 단계가 열린 항목의 줄과 기능 단계 보고를 기다리는 줄(`feature-report: pending`), 리뷰와 검증 줄, dispatch 가 없는 줄은 접지 않는다. 접으면 보고나 리뷰를 받은 것으로 단계와 항목이 끝난다. 그 밖에 다시 띄울 일이 남았을 수 있는 줄(워크트리가 남았거나 열린 PR 이 있는 줄)은 끊김으로 남는다. 코디네이터가 확인해 다시 띄울 일이 없으면 `orch board worker-dismiss` 로 접는다. 보드를 직접 고치지 않는다. 판정은 `core/board-workers.ts` 의 `workerRevivals`, `exitedAfterMerge`, `supersededOnWorktree`, `hasOpenPr` 가 낸다. `orch worker resume` 과 Run 옮기기는 띄운 새 dispatch 로 보드 줄을 바꾼다(`lib/board/board-relink.ts`) |
| PR 머지 뒤 | `board-sync.ts` | 그 PR 의 마무리(`finish-pr.ts`)가 돌고 있으면 그 항목은 마무리에 맡긴다. 아니면 마지막 PR 인지 판정한다([`cleanup.md`](cleanup.md) 의 「마지막 PR 판정」). gh 조회 실패로 판정하지 못하면 다음 틱에 다시 판정한다. 마일스톤 항목은 `[merge]` 단계까지(배포가 이미 성공했으면 `[deploy]` 까지) 끝내고, 마지막 PR 이 done 지점에 이르렀고 그 뒤에 끝나지 않은 수동 단계와 `[wait]` 단계가 없으면 done 으로 바꾼다. 이미 반영한 PR 은 배포 대기가 아니고 열린 PR, 다른 저장소 PR, 남은 일 줄, 작업 중 worker 가 없으며 단계가 모두 끝났을 때 다음 틱에 항목을 닫는다. 마지막 PR 을 판정하지 못한 경우에는 단계가 하나 이상이고 모두 끝났으며 열린 PR, 작업 중 worker, 남은 일 줄이 없을 때만 done 으로 바꾼다(`lib/pr/last-pr.ts` 의 `closeUnjudged`. 머지 뒤 마무리 `finish-pr.ts` 도 같은 조건을 쓴다). 보드 줄이 working 이어도 `worker-show` 로 본 dispatch 가 이미 끝났으면(`FINISHED_DISPATCH` 의 completed, failed, canceled. abandoned 는 에이전트가 아직 돌 수 있어 작업 중으로 센다) 작업 중으로 세지 않는다. 루프가 다른 Run 에 묶여 그 Run 의 `worker_done` 을 보드에 반영하지 못해도 끝난 리뷰 worker 줄이 항목을 열어 두지 않게 하려는 것이다. 조회가 실패하거나 알 수 없는 상태이거나 비어 있으면 작업 중으로 센다(`hasActiveWorker`). 중간 PR 은 `pr` 필드를 비워 `merged-pr` 에 쌓고 `남은 일:` 줄을 둔다. 옛 항목의 규칙은 `board-sync.ts` 머리 주석이 소유한다 |
| 배포 성공 뒤 | `board-sync.ts`, `finish-pr.ts` | 마일스톤 항목의 `[deploy]` 단계를 끝내고, 마지막 PR 이 done 지점에 이르렀으면 done 으로 바꾼다. `finish-pr.ts` 는 마지막 PR 인지 판정하지 못하면 중간 PR 로 보되, 위 「판정하지 못한 경우」 조건을 모두 만족하면 마지막 PR 로 보고 done 으로 바꾼다. 마무리가 종료를 실제로 확인한 worker(같은 dispatch, 줄의 PR 이 비었거나 이 PR. 종료 확인은 `FINISHED_DISPATCH` 상태일 때만이고 abandoned 나 모르는 상태는 확인하지 못한 것이다)의 구현·후속 줄은 작업 중으로 세지 않고, 그 밖의 working 줄은 `worker-show` 로 실제 dispatch 상태를 확인해 끝난 것만 뺀다. 알리지 못했거나 시간 안에 끝나지 않았거나 `--run` 이 없으면 종료를 확인한 줄은 없고, 살아 있거나 조회하지 못한 줄은 작업 중으로 센다. 단계가 없는 항목은 닫지 않는다. `merged-pr` 의 PR 은 다시 판정하지 않는다 |
| 배포 뒤 할 일 목록의 항목 | `orch followup done` | 목록에 이미 있는 항목에 붙은 「배포 뒤 확인」 단계나 별도 `followup-<PR>` 항목을 끝낸다. 마무리는 PR 본문으로 새 항목을 만들지 않는다([마무리 절차](cleanup.md#배포-뒤-할-일)). |
| 릴리스 뒤 | `board-release.ts` | 저장소가 부른다. 릴리스에 든 PR 의 항목에서 `[release]` 단계까지 끝내고, done 지점에 이르렀으면 done 으로 바꾼다 |
| 사건 꼬리표 확인 | `board-sync.ts`, `board-release.ts` | done 을 제외한 수동 항목도 줄 끝의 `(#PR번호 사건)` 을 읽어 그 줄만 끝낸다. 다른 줄과 항목 상태는 그대로 둔다 |
| 결정·수동 단계 변경 | 코디네이터 | decide·wait 상태와 꼬리표 없는 수동 단계의 완료를 `orch board set`, `orch board step` 으로 반영한다. 번호 없는 결정 줄은 `board.ts mark` 로 끝낸다. 자동 반영이 빠졌을 때만 사건 단계를 직접 고친다 |

자동 연결의 근거와 `pr`·`merged-pr` 필드의 값 읽기는 `board-sync.ts` 와 `board.ts` 머리 주석이 소유한다. 수동 갱신은 자동 반영이 누락됐을 때만 쓴다.

**DECISION-PENDING 을 받으면 코디네이터는 [`user-report.md`](user-report.md) 의 「결정 질문」 대로 사용자에게 묻는다.** 이미 물어 답을 기다리는 결정은 다시 묻지 않는다.
알림 기억과 기본 핸들러, 사용자 질문 절차는 [`waiting.md`](waiting.md) 와 [`replying.md`](replying.md) 가 소유한다.

`orch board sync`, `orch board release`는 바꾼 항목마다 `BOARD <id> …`와 끝 줄 `BOARD-SYNC <수>`, `BOARD-RELEASE <수>`를 낸다. 설명 줄과 세부 줄은 `--full`로 본다.

`items` 를 id 로 묶은 객체로 두거나 `goal` 상태가 남은 옛 보드 파일은 보드 명령, 보드 맞추기, 릴리스 반영이 읽지 않고 고칠 것을 알리며 실패한다. 새 상태로 `goal`을 쓰면 허용 상태를 알리며 거절한다. 목표 진행률 집계 명령은 더 이상 제공하지 않는다.

## 보드에 반영 안 된 사건

`orch board events` 는 doing, wait 항목에 관련됐는데 보드가 아직 반영하지 않은 사건을 최근 순으로 보인다. 줄마다 항목 id, 사건, 고칠 명령 하나다. 대화가 압축되면 같은 목록이 복원 목록([기다리기의 압축 뒤](waiting.md#압축-뒤에-이어서-진행하기)) 맨 앞에 보이고, 넘치면 끝 줄이 `N개 더, \`orch board events\`` 다.

- 머지: 열린 단계가 가리키는 PR 이 머지됐는데 `merged-pr` 에 없다. 가리키는 단계는 꼬리표 `(#N pr|merge)`, 마일스톤 `[pr]`, `[merge]` 단계, 기능 worker 줄의 맡은 단계, 진행 표시와 꼬리표가 없는 줄의 `#N` 이다. 다른 세션 PR 연결이 다음 틱을 기다리는 PR(고칠 명령 `orch board follow`)과 알리고 붙이지 않은 PR(`orch board ignore` 나 단계 끝내기)도 머지 사건이다.
- worker 보고: 성공한 `worker_done` 뒤에도 worker 줄이 작업 중이거나, PR 없는 일의 단계가 열려 있다. PR 있는 일은 머지가 단계를 끝내므로 머지 전 보고는 세지 않는다.
- 배포: 배포가 끝난 PR 의 `[deploy]` 단계, 배포를 확인한 배포 뒤 할 일의 보드 단계가 열려 있다.

마무리(finish-pr)가 도는 PR, 요청 항목, 다른 저장소가 맡는 항목과 worker 줄은 빼고, 사건 판정은 `scripts/lib/board/board-events.ts` 머리 주석이 소유한다. 목록은 보여 주기만 하고 보드를 고치지 않는다. `--run` 을 진입점이 채우지 못하면 worker 보고 사건만 빠진다.

## 못 맞춘 머지와 남은 수동 단계

옛 단계 항목은 마지막 PR 이어도 그 PR 번호(`#N`)가 적힌 줄만 끝낸다. 근거 괄호 `(앞 사건: #N merge)` 안의 번호는 세지 않는다. 남은 단계가 없으면 done, 있으면 doing 이고 PR 은 `merged-pr` 에 옮긴다. 중간 PR 은 남은 단계가 없어도 doing 이다. `PR!`(`--complete`)도 같은 규칙이며, `--board-id` 로 항목을 직접 정한 마무리는 남은 줄과 상관없이 done 으로 바꾸지만 끝나지 않은 `[wait]` 가 있으면 닫지 않고 알린다. 마일스톤 항목은 위 done 지점 규칙을 따른다.

머지를 가리키는 줄이 하나도 없고 끝나지 않은 단계가 남으면 `BOARD-UNMATCHED <항목> PR #<번호>` 를 기록한다. 마일스톤에서는 이미 끝난 머지 단계도 참조로 센다. 머지 꼬리표 `(#N merge)` 가 있고 그 단계가 모두 끝났으면, 꼬리표가 가리키지 않는 후속 PR 의 머지는 `merged-pr` 에만 쌓는다. 배포나 수동 단계가 남아 있어도 알림은 보내지 않는다. 끝나지 않은 머지 꼬리표가 있는데 PR 이 맞지 않으면 알린다. `orch board show` 는 풀리지 않은 기록을 함께 보인다. 기록은 보드 형식을 바꾸지 않고 orch 루트의 `state/board-unmatched.json` 에 둔다.

끝나지 않은 단계의 글에 이미 머지된 PR 번호(`#N`)가 있고 이번 동기화가 그 단계를 끝내지 않으면 `orch board sync` 가 항목 id, 단계 번호, PR 번호를 「갱신 필요」 로 알린다(짧은 출력은 `BOARD <항목> update-needed <단계> PR #<번호>`). 자동으로 끝내지 않는다. 일이 끝났으면 `orch board step <항목> <번호> done` 으로 끝내고, 앞으로 자동으로 끝내려면 `--on "<PR> merge"` 꼬리표를 붙인다. `stages` 가 가리키는 단계, 사건 꼬리표나 `[auto]` 같은 진행 표시가 있는 단계, 머지 반영을 미룬 항목과 done 항목은 알리지 않는다. 같은 항목·단계·PR·단계 글은 한 번만 알리고(orch 루트의 `state/board-stale-notified.json` 에 알린 기록을 둔다), 단계를 끝내거나 글에서 번호를 지우면 기록도 지워 다시 생기면 알린다. `--dry-run` 은 기록을 남기지 않는다.

사건 표시 없는 옛 단계 정의로 띄운 항목도 PR 번호가 없으면 같은 알림을 받는다. 반복해서 만드는 단계 정의에는 `[merge]` 를 붙이면 머지 사건과 연결된다. 현재 항목의 알림을 푸는 방법은 [기다리기의 알림 처리](waiting.md#못-맞춘-머지-알림)를 따른다.

### 업무 번호와 주소

`orch board set <항목> --task-ref <번호>` 와 `--task <주소>` 로 넣거나 고친다. 빈 값은 그 칸만 지운다. 번호만 넣으면 상주 루프가 주소를 만든다. `dooray` 어댑터는 `/` 없는 번호에 기본 프로젝트를 붙인다.


이미 PR 이 있는 항목은 자동으로 업무 번호를 채우지 않는다.

주소만 있는 항목은 주소와 PR 이 다른 업무일 수 있어 번호를 자동으로 채우지 않는다. 코디네이터가 `orch board set <항목> --task-ref <번호>` 로 넣는다.
