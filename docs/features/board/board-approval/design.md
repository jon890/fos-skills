# 보드에서 사용자 승인을 받는 기능의 기술 설계

무엇을 왜 만드는지와 쓰는 말은 [스펙](spec.md)이 갖는다. 이 문서는 승인 대기를 어디에 저장하고, 버튼을 누른 뒤 실행까지 무엇을 확인하며, 중간에 실패하면 어떻게 하는지 정한다.

흐름은 이렇다.

1. 코디네이터가 `orch board approval add` 로 승인 대기를 올린다. 대기는 승인 파일에 저장된다.
2. 보드 창이 승인 파일을 읽어 상자와 버튼을 그린다.
3. 사용자가 버튼을 누르면 창 전용 명령이 기록을 쓰고, 대기를 올린 Run 으로 신호를 보낸다.
4. 신호를 받은 코디네이터가 실행 직전에 `check` 를 부른다. 통과할 때만 실행한다.

### 이 문서에서 더 쓰는 말

- **승인 파일**: 승인 대기와 끝난 기록을 담는 JSON 파일 하나다.
- **누름**: 사용자가 버튼을 눌러 낸 답 하나다. 누를 때마다 새로 만드는 값인 **nonce** 로 기록과 신호가 같은 누름인지 확인한다.
- **payload**: 메시지에 딸린, 프로그램이 읽는 JSON 이다.
- **released**: Orca 의 worker 목록에서 일을 마치고 터미널까지 놓아준 상태다.
- **훅**: Claude Code 가 도구를 부르기 전후에 돌리는 스크립트다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | 인자 검사와 종류별 필수 칸은 순수 함수 `validateAdd` 가 맡는다. 파일 쓰기와 해시는 `lib/board/approvals.ts` 가 맡는다 |
| REQ2 | 버전은 승인 파일 전체에서 하나씩 늘어나는 번호 `seq` 다. 바꿔도 되는지는 잠금 안에서 `applyAdd` 가 판정한다 |
| REQ3 | `list` 와 `cancel` 도 같은 명령이 받는다. 줄의 꼴은 `formatLine` 이 정한다 |
| REQ4 | 승인 기록을 만드는 길을 하나로 둔다. 에이전트가 그 길을 직접 부르면 훅이 거부한다(아래 "승인 기록을 쓰는 길") |
| REQ5 | 창이 5초마다 승인 파일을 읽어 상자와 상태 줄을 그린다. 읽을 준비에 실패하면 약 60초마다 다시 시도한다 |
| REQ6, REQ7 | 버튼은 창 전용 명령 `press` 를 부른다. 이 명령이 기록을 쓰고, 신호를 보내고, 보내지 못하면 되돌린다 |
| REQ8 | 첫 누름은 창 메모리에 대기와 기한(10초)만 남긴다. 기한 안에 같은 대기를 다시 누를 때만 `press` 를 부른다 |
| REQ9 | 창의 터미널이 기록의 `terminal` 과 같을 때만 버튼을 그린다. 누르면 입력란을 채우고 기록과 신호는 쓰지 않는다 |
| REQ10 | `check` 가 Orca 조회를 잠금 밖에서 끝내고, 잠금 안에서 다시 대조한 뒤 `used` 로 닫는다 |
| REQ11 | 쓸 때마다 잠금 안에서 끝난 지 7일이 지난 기록을 지운다 |
| REQ12 | 알림에 붙는 안내가 `add --keep-open` 명령을 알려 준다. 열린 대기가 있으면 잠금 안에서 그대로 두고 `kept` 를 낸다 |
| REQ13 | 범위는 스펙이 정하고 이 문서의 "막는 것과 막지 못하는 것" 이 자세히 풀어 쓴다 |

코디네이터가 따르는 규칙은 `orch board approval --help` 와, 알림마다 붙는 "다음" 안내(`lib/help/notices.ts`)에 있다.

## 책임과 경계

```text
orch board approval add/list/cancel/check → board/board-approval.ts → lib/board/approvals.ts
보드 버튼 → bin/approvals.ts → lib/board-queries/board-approvals.ts → lib/board/approvals.ts
보드 조회 → lib/board-queries/board-approval-view.ts → 경로는 orch 명령, 읽기는 Claude Code 파일 API
```

- **[`core/approvals.ts`](../../../../skills/orch/scripts/core/approvals.ts)** 는 상태를 바꾸는 규칙이다. 파일과 프로세스를 모르고 시각은 인자로 받는다. [ADR-028](../../../adr/028-orch-core-layer.md)의 `core/` 규칙을 따른다.
- **[`lib/board/approvals.ts`](../../../../skills/orch/scripts/lib/board/approvals.ts)** 는 승인 파일을 읽고 쓰고, 미리보기 해시를 계산하고, 신호를 보내고 읽는다.
- **[`lib/worker/worker-terminal.ts`](../../../../skills/orch/scripts/lib/worker/worker-terminal.ts)** 는 터미널이 worker 인지 판정한다. 다른 세션으로 보내는 글을 막는 훅과 함께 쓴다.
- **[`bin/approvals.ts`](../../../../extensions/work-board/bin/approvals.ts)** 는 창 전용 명령이다. orch 명령 표에는 넣지 않는다.
- **[`register.js`](../../../../extensions/work-board/hooks/register.js)** 는 그리기와 사람 입력을 맡는다. 창의 판정은 버튼을 그릴지 정하는 데만 쓰고, 누를 수 있는지는 명령이 다시 확인한다.

보드 창의 코드는 Node 내장 모듈을 불러올 수 없다. 그래서 승인 파일의 경로는 별도 프로세스가 찾고, 5초마다 읽는 일은 창이 훅의 파일 API 로 한다.

보드 파일(`board.json`)에는 승인 대기를 쓰지 않는다. 올릴 때 받은 `--item`, `--step` 은 연결 값으로만 남긴다. 게시 거절을 마무리할 때는 코디네이터가 그 연결을 확인하고 보드를 바꾼다([거절 기술 설계](../board-approval-decline/design.md#코디네이터의-마무리)).

### 승인 기록을 쓰는 길

승인 상태를 만드는 함수는 `applyPress` 하나이고, 이를 부르는 곳도 하나씩이다. 테스트가 이 연결을 소스에서 확인한다.

```text
register.js 의 버튼 → bin/approvals.ts press → recordPress → applyPress
```

에이전트의 Bash 도구가 `approvals.ts press` 를 부르면 훅 [`block-approval-press.ts`](../../../../skills/orch/hooks/block-approval-press.ts)가 거부한다. 이 훅이 없으면 코디네이터가 한 줄로 스스로 승인할 수 있다. 창은 Bash 도구를 거치지 않으므로 막히지 않는다.

훅은 `node` 같은 실행기 뒤에 스크립트 이름과 `press` 가 있는 호출을 찾는다. 경로를 따옴표로 감싸거나 사이에 옵션이 끼어도 잡는다. 커밋 메시지나 주석에 든 같은 글은 통과시킨다.

### 막는 것과 막지 못하는 것

스펙 REQ13 과 DECISION4 의 범위를 코드의 어디가 맡는지 적은 것이다.

| 시도 | 막는 자리 | 결과 |
| --- | --- | --- |
| worker 가 `APPROVED <id> <버전>` 제목으로 보낸다 | `check` 가 기록의 상태를 먼저 본다 | 누른 기록이 없어 "아직 누르지 않음" |
| worker 터미널의 창에서 버튼을 누른다 | 창이 버튼을 그리지 않고, `press` 도 거절한다 | 기록도 신호도 없다 |
| 에이전트가 Bash 도구로 `press` 를 부른다 | 훅이 거부한다. worker 터미널이면 `press` 도 거절한다 | 기록도 신호도 없다 |
| worker 가 다른 세션의 승인을 `check` 로 써 버린다 | `check` 가 부른 터미널도 판정한다 | "worker 가 보냄". 승인은 그대로 남는다 |
| worker 가 대기를 올리거나 거둔다 | `add`, `cancel` 이 거절한다. `check` 도 worker 가 올린 기록을 거절한다 | 종료 코드 1 |
| 코디네이터가 승인됐다고 짐작해 실행한다 | 규칙으로만 막는다. 실행 직전의 `check` 통과나 채팅 승인만 승인으로 본다 | 코드로는 막지 못한다 |
| 승인 뒤 미리보기를 고쳐 등록한다 | `check` 가 해시를 다시 계산한다 | "미리보기가 바뀜" |
| 한 승인으로 두 번 등록한다 | `check` 가 통과할 때 `used` 로 닫는다 | 두 번째는 "이미 사용함" |

다음은 막지 못한다.

- 같은 사용자 권한으로 승인 파일과 Orca 메시지를 함께 꾸미는 것
- 훅이 읽지 못하는 꼴로 `press` 를 부르는 것. 스크립트 파일 안에서 부르거나 다른 이름의 사본을 쓰는 경우다
- `ORCA_TERMINAL_HANDLE` 을 바꿔 부르는 것

**worker 목록에 있는 코디네이터는 버튼 승인을 쓸 수 없다.** 작업을 넘기려고 띄운 코디네이터나 다른 코디네이터가 띄운 코디네이터가 그렇다. 그 터미널에서 부른 `check` 는 "worker 가 보냄" 으로 거절되고, `add` 와 `cancel` 도 거절된다. 스펙 DECISION21 의 결과이며, 이런 코디네이터는 채팅으로 승인받는다.

## 인터페이스와 데이터

### 명령

| 명령 | 하는 일 |
| --- | --- |
| `orch board approval add <id> --title <제목> --kind <종류> [...]` | 대기를 올린다 |
| `orch board approval list [--full]` | 열린 대기를 낸다. `--full` 은 끝난 기록도 낸다 |
| `orch board approval cancel <id> [--reason <이유>]` | 열린 대기를 거둔다 |
| `orch board approval check <id> [--version <버전>] [--peek]` | 실행 직전에 확인하고 승인을 쓴다 |
| `orch board approval decline-check <id> --version <버전> --message-id <ID> [--finish ...]` | 게시 거절을 확인하고 마무리한다. [거절 기술 설계](../board-approval-decline/design.md)가 정한다 |

- **id**: 영문자와 숫자로 시작하고 `.`, `_`, `-` 만 더 쓸 수 있다. 공백이나 `:` 는 한 줄 출력과 버튼 키를 깨뜨린다.
- **Run 이 없을 때**: 종료 코드 1 이고 저장하지 않는다. 사용법 오류인 2 와 구분하려고 명령 표에서 필수로 두지 않고 스크립트가 확인한다.
- **worker 판정**: `add` 와 `cancel` 은 부른 터미널이 worker 이거나 판정하지 못하면 종료 코드 1 이다. Orca 조회가 시간을 넘기면 알리고 한 번 다시 묻는다.
- **터미널 변수가 없는 셸**: worker 가 아닌 것으로 본다. 다만 `command` 종류는 버튼이 그 터미널을 쓰므로 거절한다.
- **기다린 시간**: `N분`, 60분부터 `N시간`, 하루부터 `N일` 로 적는다.
- **`list --full` 의 끝난 줄**: `APPROVAL <id> <kind> <상태> v<버전> <제목>` 이다. 상태는 아래 표의 영문 값이다. 링크가 있으면 줄 끝에 붙는다.

`command` 종류의 명령이 한글로 시작하거나 명령 꼴이 아닌 한글 문장이면 사용법 오류로 거절하고 `--kind step` 을 안내한다. 다른 컴퓨터에서 돌 명령일 수 있어 실행 파일이 있는지는 보지 않는다.

### 승인 파일의 위치

orch 상태 폴더의 `store/board/approvals.json` 이다. 상태 폴더를 새 배치로 옮기지 않은 저장소에서는 `state/approvals.json` 이다. 저장소마다 하나이고, 그 저장소의 모든 Run 이 함께 쓴다(스펙 DECISION23).

설정 `finish.board` 가 다른 저장소의 보드를 가리키면 그 보드가 있는 루트의 승인 파일을 쓴다. 보드 창이 보드와 같은 루트의 승인 파일을 읽기 때문이다. 설정이 없거나 보드 위치가 `<루트>/.orch/board.json` 꼴이 아니면 저장소 자신의 루트를 쓴다.

보드를 함께 쓰는 저장소 둘이 같은 날 지식 묶음을 만들면 카드 id(`knowledge-<날짜>`)가 겹친다. 그래서 승인 파일이 다른 루트에 있는 저장소의 지식 카드는 id 에 저장소 구분 8자를 넣는다. 꼴은 `knowledge-<저장소 구분 8자>-<묶음 키>` 다.

### 저장 꼴

```json
{
  "seq": 12,
  "entries": [
    {
      "id": "post-361-done",
      "version": 12,
      "kind": "post",
      "title": "361 마무리 댓글 등록",
      "state": "open",
      "run": "run_67445446b89f",
      "terminal": "term_b02d94c2-...",
      "preview": { "path": "/abs/.orch/previews/post-361-done/0a1b2c3d4e5f/361-done.html", "sha256": "…" },
      "item": null, "step": null, "then": "업무 361 에 댓글 등록",
      "real": null, "command": null,
      "links": ["https://github.com/owner/repo/pull/12"],
      "createdAt": "2026-11-10T03:00:00.000Z",
      "closedAt": null,
      "press": null,
      "note": null,
      "reason": null
    }
  ]
}
```

| 칸 | 뜻 |
| --- | --- |
| `seq` | 마지막으로 매긴 버전. `add` 마다 1 늘린다. 기록을 지워도 줄지 않아 버전이 겹치지 않는다 |
| `state` | `open`(열림), `approved`(승인, 아직 안 씀), `used`(사용함), `revise`(고쳐 달라), `declined`(보내지 않음), `cancelled`(취소), `replaced`(바뀜) |
| `preview` | `{ path, sha256 }`. `command` 는 `null` 이다. 아래 설명을 따른다 |
| `real` | `real` 종류만 `{ target, change, rollback }` |
| `command` | `command` 종류만 채운다 |
| `links` | 게시 대상 주소 목록. https 만 받는다. 칸이 없는 옛 기록은 빈 목록으로 읽는다 |
| `press` | 창이 쓰는 누름 기록. `{ action, terminal, origin, at, nonce }`. 동작은 `approve`, `revise`, `decline` 이다 |
| `closedAt` | 닫힌 시각. 버튼으로 닫힌 것은 누른 시각, `used` 는 `check` 가 통과한 시각이다. 7일 보관의 기준이다 |
| `declineHandledAt` | 코디네이터가 거절을 마무리한 시각. 옛 기록과 처리하지 않은 기록에는 없다 |
| `note` | 고칠 내용이나 거절 이유. 거절 이유가 비었으면 `null` 이다 |
| `reason` | `cancel --reason` 의 값. 정리 작업이 닫은 기록은 `expired` 다 |

형식의 원본은 [`core/approvals.schema.ts`](../../../../skills/orch/scripts/core/approvals.schema.ts)다.

**미리보기는 복사해 둔다.** 세션 임시 폴더는 재부팅하면 비워져, 며칠 열린 대기의 미리보기가 사라질 수 있다. `previews/` 폴더 밖의 파일은 `<previews>/<id>/<해시 12자리>/` 에 복사하고 그 경로를 적는다. 같은 폴더의 `*.md` 본문도 함께 복사한다.

**`.md` 를 받으면 읽기 좋은 HTML 을 만들어 연결한다.** `path` 와 `sha256` 은 HTML 의 것이고, 원문은 `source` 에 둔다. 같은 내용인지는 원문 해시로 정하고, `check` 는 둘 다 다시 계산한다. HTML 을 만들지 못하면 원문을 그대로 연결하고 이유를 stderr 에 낸다.

### 상태 바꾸기

```mermaid
---
config:
  look: handDrawn
---
stateDiagram-v2
  classDef open fill:#fff3bf,stroke:#e8a600
  classDef done fill:#d3f9d8,stroke:#2b8a3e
  classDef stop fill:#ffe3e3,stroke:#c92a2a
  [*] --> open: add
  open --> approved: 창에서 승인
  open --> revise: 창에서 고쳐 달라
  open --> declined: 창에서 보내지 않음(post 만)
  open --> cancelled: cancel
  open --> replaced: 같은 id 의 add
  approved --> open: 신호를 보내지 못해 되돌림
  revise --> open: 신호를 보내지 못해 되돌림
  declined --> open: 전달 거부를 확인해 되돌림
  approved --> used: check 통과
  approved --> cancelled: 정리 기한이 지남
  revise --> cancelled: 정리 기한이 지남
  class open open
  class used,approved done
  class revise,declined,cancelled,replaced stop
```

- 같은 id 의 `add` 가 열린 대기를 바꾸는 조건은 [스펙](spec.md#대기를-올리고-거두기)이 정한다.
- `cancel` 은 열린 대기만 닫는다. 승인됐지만 아직 쓰지 않은 대기에 부르면 "열린 대기가 없다" 로 거절한다.
- 정리 기한은 `approved` 와 `revise` 에만 있고, 같은 id 의 가장 새 기록에만 적용한다. [스펙](spec.md#대기를-올리고-거두기)의 REQ11 예외다.

### 창이 부르는 명령

```text
node bin/approvals.ts where --repo <주 checkout>      → 승인 파일 절대경로 한 줄(옛 호출용)
node bin/approvals.ts self [--live]                   → {"terminal":"term_…"|null,"worker":true|false|null,"timeout":true|false}
node bin/approvals.ts press <id> <버전> approve|revise|decline [--note=<글>] --origin <kind> --repo <주 checkout>
                                                      → 0 이면 PRESS-OK <메시지 id>, 1 이면 stderr 한 줄 이유
```

**`self` 는 이 창에서 버튼을 그려도 되는지 답한다.** `worker` 가 참이거나 `null`(판정 못 함)이면 창은 버튼을 그리지 않는다. 터미널이 없는 창(Orca 밖)은 worker 가 아닌 것으로 본다. Orca worker 는 늘 터미널 변수를 갖기 때문이다(사용자 2026-11-10).

| 상태 | 버튼 자리에 보이는 것 |
| --- | --- |
| 읽는 중 | "누를 수 있는 창인지 확인하는 중이에요" |
| worker 다 | "코디네이터 창이나 다른 창에서 누르세요" |
| 모른다 | "누를 수 있는 창인지 확인하지 못했어요. 곧 다시 확인해요". 시간 초과면 앞에 "Orca 응답이 늦어" 와 걸린 시간이 붙는다 |

모를 때와 worker 일 때의 안내를 나눈 것은, 사용자가 메인 세션을 worker 창으로 오해하지 않게 하려는 것이다.

**`self` 를 부르는 때**는 다음과 같다.

- 세션을 시작할 때 released 까지 한 번 읽는다. 이 전체 조회가 한 번 성공하기 전에는 `--live` 를 쓰지 않는다.
- 그 뒤 승인 대기가 있는 동안 60초마다 `self --live` 로 다시 읽는다. 일반 터미널도 나중에 worker 가 될 수 있기 때문이다. 대기가 없으면 읽지 않는다. 조회가 무겁다.
- 판정하지 못하면 10초 뒤 한 번 더 확인한다.
- 한 번 worker 로 본 터미널은 그 세션 동안 worker 로 둔다.

`--live` 는 같은 컴퓨터의 세션이 함께 쓰는 worker 터미널 목록으로 답한다. 목록은 5분마다 새로 만들고 15분까지만 쓴다. 그사이 놓친 worker 는 `press` 가 released 까지 다시 판정해 거절한다.

세션을 시작할 때 worker 로 확인된 창은 5초마다 읽기와 상태 줄을 끈다. `/board` 를 열 때만 읽는다.

**`press` 는 다음 차례로 돈다.**

1. 터미널이 worker 이거나 판정하지 못하면 거절한다. 터미널 변수가 없으면 판정 없이 지나가고 `press.terminal` 은 `null` 이다.
2. 잠금 안에서 가장 최근 기록이 그 버전이고 `open` 인지 본다. 맞으면 상태, `closedAt`, nonce 가 든 `press` 를 쓴다. 아니면 이유를 낸다.
3. 잠금 밖에서 `run:<기록의 run>` 으로 신호를 보낸다. 유형은 `status`, 제목은 `APPROVED` 나 `REVISE` 에 id 와 버전을 붙인 것이다.
4. 보내지 못하면 잠금 안에서 `open` 으로 되돌리고 이유를 낸다. 기록의 nonce 가 2번에서 쓴 것과 같을 때만 되돌린다.
5. 성공하면 기록을 다시 쓰지 않는다. `check` 가 payload 의 nonce 로 메시지를 찾는다.

2번의 이유는 기록의 상태로 정한다. 버전이 다르면 "내용이 바뀌었어요", 코디네이터가 거뒀으면 "코디네이터가 거뒀어요", 그 밖에 이미 끝났으면 "다른 창에서 이미 눌렀어요" 다.

3번의 payload 는 `{"source":"board-approval","action","id","version","nonce"}` 다. 본문에는 제목, 승인 뒤 할 일, 미리보기 경로, 고쳐 달라는 글을 적는다. 보낸 쪽(`--from`)은 주지 않는다. Orca 가 그 터미널로 정하고, 터미널에서 `--from run:` 을 주면 거부한다.

4번에서는 Orca 가 성공이라고 답했어도 메시지 id 가 없으면 보내지 못한 것으로 본다. 보내기의 한도는 30초이고, 창이 `press` 전체를 기다리는 한도는 90초다.

글은 `--note=<글>` 한 낱말로 준다. `-` 로 시작하는 글이 옵션으로 읽히지 않게 하려는 것이다.

게시 거절(`decline`)은 신호의 유형과 실패 처리가 다르다. [거절 기술 설계](../board-approval-decline/design.md#인터페이스와-데이터)를 따른다.

### 버튼과 누른 사람의 기록

- 버튼 키에는 카드 id, 버전, 동작이 들어간다. 답을 보내는 동안 같은 id 와 버전의 버튼과 글칸을 잠근다.
- 성공하면 id 와 버전이 같은 행을 바로 뺀다. 실패하면 이유를 보인다. 두 경우 모두 목록을 다시 읽는다.
- 미리보기 버튼은 `open` 을, 없으면 `xdg-open` 을 부른다. 처음에는 `file://` 링크를 주려 했지만, 링크가 로컬 파일을 여는지가 터미널마다 달라 버튼으로 정했다(스펙 DECISION27).

창은 누름을 일으킨 쪽을 `press.origin` 에 남긴다. 버튼 이벤트에는 누가 눌렀는지 적는 `origin` 칸이 없다(2026-11-10 실측에서 모두 `none` 이었다). 그래서 이 창의 코드를 부른 쪽의 이름을 대신 남긴다. 사람이 버튼을 누르면 Claude Code 가 부르므로 `engine` 이 남고, 다른 플러그인이 부르면 그 플러그인의 이름이 남는다.

이 값은 나중에 확인할 기록일 뿐이고 버튼을 막는 조건이 아니다. 모델은 창의 버튼을 누를 수 없고 플러그인 코드만 누름을 만든다. 출처를 믿을 수 있는지 모르는 채 조건으로 걸면 모든 버튼이 멈출 수 있다.

### 신호와 `check` 의 판정

`check <id> [--version <버전>]` 는 다음 차례로 돈다. `--version` 은 코디네이터가 받은 신호 제목의 버전이다.

1. 잠금 없이 읽어 그 id 의 가장 최근 기록을 고른다.
2. 상태가 `approved` 가 아니면 상태에 맞는 이유로 거절한다. `open` 은 "아직 누르지 않음", `used` 는 "이미 사용함" 이다.
3. 미리보기 해시를 다시 계산한다. 파일이 없거나 다르면 "미리보기가 바뀜" 이다.
4. `--version` 이 기록의 버전과 다르면 "버전이 다름" 이다.
5. 기록의 Run 메일함에서 payload 가 모두 같은 신호를 찾는다. 찾지 못하거나 조회에 실패하면 "신호를 읽지 못함" 이다.
6. 신호를 보낸 터미널, 누른 터미널, 올린 터미널, `check` 를 부른 터미널을 함께 판정한다. 하나라도 worker 면 "worker 가 보냄" 이고, 조회에 실패하면 "신호를 읽지 못함" 이다.
7. 잠금을 잡고 다시 읽는다. 버전, 상태, nonce, 미리보기 해시가 모두 그대로일 때만 `used` 로 닫고 `APPROVAL-OK` 를 낸다.

4번이 있어 버전 12 의 신호를 들고 있는 사이 버전 13 이 승인돼도 12 를 기준으로 실행하지 않는다.

7번에서 조회하는 동안 같은 id 로 다시 올렸으면 새 기록의 상태로 이유를 낸다. 새 기록은 보통 `open` 이라 "아직 누르지 않음" 이다. 앞 버전에 눌린 승인이 새 내용에 쓰이지 않는다(스펙 REQ2).

Orca 조회(5, 6번)는 몇 초 걸려 다른 쓰기가 잠금을 기다리는 5초를 넘길 수 있다. 그래서 잠금 밖에서 하고, 그 사이 바뀐 것은 7번이 다시 읽어 잡는다.

**신호는 `inbox --terminal run:<Run> --limit 200` 으로 찾는다.** 2026-11-10 에 확인한 결과다.

- 최근 메시지부터 온다. 표본 200건의 순번이 45650 에서 44602 로 모두 내림차순이었다.
- 이미 읽은 메시지도 읽음 상태를 바꾸지 않고 다시 읽는다. 0.56초 걸렸다.
- 비교한 `check --all` 은 100건에 0.58초였다.

승인 뒤 메시지가 200건 넘게 쌓이면 5번에서 "신호를 읽지 못함" 이 된다. 코디네이터는 규칙대로 사용자에게 묻고 같은 id 로 다시 올린다.

**보낸 터미널과 누른 터미널이 같은지는 보지 않는다.** 확인한 것은 코디네이터 터미널과 Orca 밖 셸뿐이고, 다른 Run 의 코디네이터는 확인하지 않았다. Orca 가 보낸 쪽을 다르게 정하는 경우가 있으면 정상 승인이 모두 거절된다. 둘 다 worker 인지 판정하므로 worker 가 보낸 신호는 어느 쪽으로든 잡힌다.

Orca 밖 창에서 누르면 `press.terminal` 이 `null` 이다. 보낸 쪽도 비거나 Orca 가 정한 값일 수 있어, 이때는 올린 터미널과 있으면 보낸 쪽만 본다. 스펙 REQ13 의 막지 못하는 것에 든다.

### worker 판정 두 가지

`lib/worker/worker-terminal.ts` 는 터미널이 worker 인지 두 가지 방법으로 판정한다.

| 방법 | 읽는 터미널 상태 | 쓰는 곳 |
| --- | --- | --- |
| 훅용 | 작업 중인 터미널(active)과, 일은 끝났지만 아직 Orca 가 거두지 않은 터미널(reclaimable, release_unknown, release_pending, retained) | `block-worker-terminal-send.ts` |
| 승인용 | 위에 이미 거둔 터미널(released)을 더한다 | `add`, `cancel`, `check`, `self`, `press` |

승인용은 끝난 worker 의 터미널도 찾아야 한다(스펙 DECISION21). 그래서 훅이 쓰는 빠른 판정(`agentIdentity`)과 "worker 아님" 기억을 쓰지 않는다. 기억을 쓰면 released 조회를 건너뛴다.

released 행은 많다(실측 2243행, 45쪽). 그래서 끝난 Run 의 결과를 컴퓨터에 저장해 두고(`worker-run-cache.ts`), 그 뒤 새 dispatch 가 생기지 않았을 때만 쓴다.

승인용의 시간 한도는 33.267초다. 2026-11-10 에 실제 Run 에서 11,089ms, 10,019ms, 9,270ms 가 걸렸고, 가장 큰 값의 3배로 정했다. 한도를 넘으면 판정하지 못한 것으로 보고 거절한다.

## 실패와 일관성

- **잠금**: 승인 파일마다 잠금 파일을 둔다. 5초 기다리고, 30초 넘은 잠금은 무시한다(스펙 DECISION12). 못 잡으면 종료 코드 1 이다. 잠금 안에서 읽고, 바꾸고, 옆 파일에 쓴 뒤 이름을 바꾼다. Orca 조회는 잠금 안에서 하지 않는다.
- **되돌리기에도 실패했을 때**: 기록은 `approved` 로 남고 상자에서는 빠진다. nonce 가 든 메시지가 없어 `check` 는 "신호를 읽지 못함" 으로 거절한다. 창은 "승인 기록을 되돌리지 못했어요. 코디네이터에게 다시 올려 달라고 하세요" 라고 알린다.
- **신호를 받자마자 `check` 를 부를 때**: 기록을 먼저 쓰고 신호를 보내며, 보낸 뒤에는 기록을 고치지 않는다. 그래서 기록과 nonce 가 이미 있다.
- **두 창에서 동시에 누를 때**: `press` 가 잠금 안에서 `open` 인지 보므로 하나만 기록된다. 다른 창에는 "다른 창에서 이미 눌렀어요" 가 뜬다.
- **`add` 와 누름이 겹칠 때**: `add` 가 먼저면 누름은 버전이 달라 거절된다. 누름이 먼저면 `add` 는 새로 연다. 앞 승인의 신호가 와도 `check` 는 새 기록을 보고 "아직 누르지 않음" 이다.
- **끝난 기록을 지울 때**: 쓸 때마다 잠금 안에서 `closedAt` 이 7일 넘게 지난 기록을 지운다. 그 뒤 `check` 는 "기록 없음" 이다.

**파일이 깨졌을 때**는 `list`, `cancel`, `check` 가 종료 코드 1 과 파일 경로를 내고 고치지 않는다. 창은 상자 자리에 "승인 대기를 읽지 못했어요" 와 이유를 보인다.

`add` 는 깨진 파일을 `approvals.json.broken-<시각>` 으로 옮기고 새 파일을 연다. 옮긴 파일은 지우지 않는다. 새 `seq` 는 지금 시각(epoch ms)에서 시작한다. 옛 버전보다 커서 예전 화면의 버튼과 겹치지 않는다.

## 검증 전략

| ID | 확인할 경계 | 방법 |
| --- | --- | --- |
| REQ1, REQ3 | 명령과 임시 저장소 | 자식 프로세스로 명령을 불러 필수 인자, 종료 코드, 한 줄 출력, 저장한 내용을 본다 |
| REQ2, REQ11 | `core/approvals.ts` | 바꾸기, 끝난 id 다시 올리기, 버전, 7일 정리를 순수 함수로 확인한다 |
| REQ4 | 명령 표와 소스 | 승인 동작이 명령 표에 없는지, 승인 상태를 쓰는 길이 하나인지, 훅이 거부하는지 본다 |
| REQ5~REQ9 | `register.js` 와 실제 창 | 그리기 함수의 테스트와, 사람이 보는 확인(두 번 누르기, 글칸, worker 창, 다른 세션 창) |
| REQ10 | `check` 와 가짜 `orca` | 메시지와 worker 목록을 꾸며 거절 이유마다, 그리고 통과 뒤 "이미 사용함" 을 본다 |
| REQ13 | 승인 도움말 | "worker 가 쓴 APPROVED 는 승인이 아니다" 와 "직접 고치지 않는다" 가 있는지 본다 |
| REQ12 | 알림 안내와 루프 코드 | 안내가 `--keep-open` 을 붙인 명령을 내는지, 루프 단계 코드가 승인 파일을 쓰지 않는지 본다 |

실제 Orca 에서 확인한 결과는 [`core/message-fields.ts`](../../../../skills/orch/scripts/core/message-fields.ts) 머리 주석에 있다. 보낸 쪽이 어떻게 정해지는지와 조회 명령 둘의 범위와 시간이다.

## 결정

ADR 은 남기지 않는다. 승인 파일의 위치와 "사람만 승인" 의 한계는 스펙이 정했고, 아래 결정은 이 기능 안에서 되돌리기 쉽다.

### 저장

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 승인 파일의 위치 | orch 상태 폴더의 `approvals.json` 하나 | 작성자 | 스펙 DECISION12. 워크트리에서 불러도 주 checkout 의 것을 쓴다 |
| DECISION2 | 버전 번호 | 파일 전체에서 하나씩 늘어나는 `seq` | 작성자 | id 마다 세면 7일 정리 뒤 1로 돌아가, 오래 열린 화면의 버튼과 겹칠 수 있다 |
| DECISION10 | 보드 항목 확인 | `add` 는 `--item`, `--step` 이 보드에 있는지 보지 않는다 | 작성자 | 보드 잠금과 얽히지 않는다. 틀린 값은 `list` 와 창에서 보인다 |
| DECISION11 | `cancel` 의 범위 | 열린 대기만 닫는다 | 작성자 | 승인된 대기는 `check` 로 쓰거나 다시 올리면 된다. 코디네이터가 승인 기록을 지우는 길을 만들지 않는다 |
| DECISION13 | 승인 파일 잠금 | 보드 명령과 같은 `file-lock.ts` 의 `withFileLock` 을 쓴다 | 작성자 | 스펙 DECISION12. 처음에는 `lib/events.ts` 의 잠금으로 바꿨다가(독립 검토 발견 1), 잠금 규약을 하나로 두려고 되돌렸다 |
| DECISION15 | `add --keep-open` | 같은 id 의 열린 대기가 있으면 바꾸지 않고 `kept` 와 0 을 낸다 | 작성자 | `list` 로 보고 올리면 그 사이 다른 쪽이 올릴 수 있다. 잠금 안에서 확인해 스펙 DECISION24 를 지킨다 |
| DECISION16 | 깨진 승인 파일 | `add` 가 옆 이름으로 옮기고 새로 연다. 다른 동작은 거절만 한다 | 작성자 | 파일을 직접 고치지 못하게 했으므로 되살릴 방법이 필요하다. 옮기기만 해 기록을 잃지 않는다 |

### 누름과 확인

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION3 | 승인 기록을 쓰는 길 | 창 전용 명령 `press` 하나. orch 명령 표에 넣지 않고, 에이전트가 Bash 로 부르면 훅이 거부한다 | 작성자 | 창은 파일을 쓸 수 없어 프로세스를 불러야 한다. 훅이 없으면 코디네이터가 스스로 승인할 수 있다(독립 검토 발견 2) |
| DECISION4 | 기록과 신호의 순서 | 기록을 먼저 쓰고 신호를 보낸다. 실패하면 되돌리고, 성공하면 다시 쓰지 않는다 | 작성자 | 보낸 뒤 메시지 id 를 쓰다 실패하면 승인을 영영 못 쓴다(독립 검토 발견 7) |
| DECISION5 | worker 터미널 판정 | 훅의 조회를 `worker-terminal.ts` 로 옮겨 함께 쓴다. 승인 명령은 모두 released 까지 읽는다 | 작성자 | 창과 `check` 의 범위가 다르면 버튼은 보이는데 `check` 가 거절한다(독립 검토 발견 3). 훅은 7초 한도 때문에 좁은 범위를 쓴다 |
| DECISION6 | 신호 메시지 찾기 | payload 의 id, 버전, nonce 로 찾고 관련된 터미널을 모두 판정한다. 보낸 쪽과 누른 쪽이 같은지는 보지 않는다 | 작성자 | 제목으로 찾으면 worker 가 보낸 같은 제목과 섞인다(독립 검토 발견 5, 6) |
| DECISION7 | Orca 조회와 잠금 | 조회는 잠금 밖, 상태 바꾸기는 잠금 안에서 다시 대조한다 | 작성자 | 잠금을 기다리는 5초 안에 조회가 끝난다는 보장이 없다 |
| DECISION8 | 버튼을 숨기는 창 | worker 이거나 판정하지 못한 Orca 터미널. Orca 밖에서 연 창은 버튼을 보인다 | 사용자 2026-11-10 | 판정하지 못하면 worker 일 수 있다. Orca worker 는 늘 터미널 변수를 가지므로 변수가 없으면 worker 가 아니다 |
| DECISION9 | 누른 사람의 기록 | 이벤트를 일으킨 쪽을 `press.origin` 에 남기기만 한다. 버튼을 막는 조건으로 쓰지 않는다 | 작성자 | 이벤트의 꼴이 확인되지 않아 조건으로 걸면 모든 버튼이 멈출 수 있다(독립 검토 발견 9) |
| DECISION12 | 코디네이터 규칙의 자리 | 사용자에게 묻고 답을 받는 절차와 한곳에 둔다. 지금은 `orch board approval --help` 다 | 작성자 | 처음에는 `references/replying.md` 에 두었다. 그 문서가 없어지며 명령 도움말로 옮겼다 |
| DECISION14 | worker 의 `add`, `cancel` | 거절한다. `check` 도 worker 가 올린 기록을 거절한다 | 작성자 | worker 가 올리면 코디네이터의 Run 으로 기록돼, worker 가 적은 할 일이 승인으로 이어질 수 있다(독립 검토 발견 8) |
