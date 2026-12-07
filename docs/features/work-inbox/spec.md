# 업무 알림함

> 이 기능은 플러그인에서 빠져 팀 비서로 넘어갔다(2026-12-07). [설정과 상태 파일](config.md)

확인: 2026-11-02

## 목표

업무 도구에서 내가 태그된 업무와 댓글, 메신저 멘션을 `/board` 창에서 바로 보고, 맥락을 읽은 답변 초안을 내가 확인한 뒤 등록한다.
도구에 묶이지 않도록 보드와 답변 흐름은 공통 항목 모델을 쓰고, 도구마다 adapter 가 받기, 맥락 읽기, 사람 이름 풀기, 답변 등록을 맡는다. 첫 adapter 는 두레이다.
프로젝트마다 오케스트레이터와 보드를 두므로, 저장소마다 그 프로젝트의 알림만 보인다.

계기는 2026-11-02 의 두 사건이다.

- 어드민개발 81 업무 댓글에서 사용자가 태그됐는데, 사용자가 전해 주기 전까지 코디네이터가 몰랐다.
- 답변 초안이 댓글 작성자의 `organizationMemberId` 를 이름으로 풀지 않아 받는 사람을 틀리게 적었다.

## 범위

이번 기능에 드는 것:

- 공통 항목 모델과 adapter 계약, 사람 단위 설정과 상태, 저장소별 필터
- 두레이 adapter: 업무 댓글 멘션, 담당·참조로 온 새 업무, 메신저 멘션을 받고 업무 댓글이나 대화방 메시지로 답한다
- 새 스킬 `inbox`: `inbox.ts` 명령과 답변 절차
- `/board` 창의 알림 상자, 상태 줄의 새 알림 수, 답변 요청문을 채우는 단축키

범위 밖:

- 사용자 확인 없이 답변을 등록하는 동작
- Slack adapter 구현. 계약과 더할 때 바뀌는 곳만 문서로 남긴다
- 두레이 프로젝트 Hook, 비공식 WebSocket, 외부 수신 서버
- `dooray stream list` 명령 구현. `jon890/dooray-cli` 에서 별도 PR 로 한다(D3)

## 조사 결과

2026-11-02 에 두레이 공식 「서비스 API」 문서(helpdesk.dooray.com, 2026-10-23 갱신본)와 사내 검색(nbrain)으로 확인했다. 사내 검색에는 관련 문서가 없었다.

| 방법 | 공식 | 내용 | 판단 |
| --- | --- | --- | --- |
| `GET /common/v1/streams` | 있음 | 내 활동 피드. 최근 2주, 최신순, `size` 최대 200, `before` 커서, `read` 필터. 원소 타입은 project, mail, schedule, event(업무 댓글), post(업무), page, pageComment, fileEvent | 업무 알림 받기에 쓴다. 「stream API」 가 이것이고 폴링이다 |
| 프로젝트 Hook | 있음 | `postCommentCreated` 등을 지정한 URL 로 보낸다. 프로젝트마다 등록한다 | 쓰지 않는다. 로컬 세션에 공개 주소가 없다 |
| 메신저 메시지 읽기 | 없음 | 공식 API 는 보내기만 있다. `dooray messenger logs` 는 공식 문서에 없는 endpoint 다 | 메신저 멘션에 쓴다. 실패를 나머지와 떼어 둔다(R7) |
| 실시간 WebSocket | 문서에 없음 | 비공식 Go SDK 의 Socket Mode 가 `POST /agent/v1/websocket/connect` 를 쓴다. 에이전트 토큰이 따로 필요하다 | 쓰지 않는다 |
| 인증 | | `Authorization: dooray-api {TOKEN}`. 개인 토큰은 발급한 계정과 같은 권한과 ACL 을 갖는다 | dooray CLI 설정을 쓴다 |
| 호출 한도 | | Token Bucket. 남은 양과 보충량은 `X-RateLimit-*` 헤더로 오고 값은 예고 없이 바뀐다. 넘으면 429 | 5분 주기면 여유가 있다 |

streams 의 `event` 원소는 `postId`, 작성자의 `organizationMemberId` 와 이름, 본문을 함께 준다.
멘션은 본문 안의 `dooray://{orgId}/members/{memberId}` 링크로 가린다. 표기는 dooray-cli 스킬의 `references/mention-link.md` 가 소유한다.
메신저 본문의 멘션 표기는 실제 로그로 확인하지 못했다. 같은 멤버 링크로 가정하고 인수 검증에서 확인한다.

## 요구사항과 인수 조건

| ID | 요구사항 | 관측할 인수 조건 |
| --- | --- | --- |
| R1 | 설정한 adapter 에서 새 알림을 받는다. 받는 주기는 [출처별 받기 스펙](../inbox-messenger-fast/spec.md)이 정한다 | 업무 댓글에서 나를 멘션하면 그 업무 프로젝트를 필터로 가진 `/board` 알림 상자에 항목이 보인다 |
| R2 | 항목은 도구에 관계없는 공통 모델이다 | 가짜 adapter 를 등록하면 `inbox.ts board` 와 보드가 코드 변경 없이 그 항목을 보인다 |
| R3 | 맥락의 모든 사람은 이름으로 풀린다 | `inbox.ts context <id>` 출력의 작성자가 모두 이름이고, 풀지 못한 id 가 있으면 종료 코드 1 이다 |
| R4 | 사용자 확인 없이 등록하지 않는다 | `inbox.ts reply` 는 `--yes` 없이 합성한 본문만 내고 종료 코드 3 이다. 답변 요청문은 미리보기와 확인 단계를 담는다 |
| R5 | 이미 답한 것과 넘긴 것을 가린다 | 알림 뒤에 내 댓글이나 메시지가 있으면 다음 주기에 새 알림 수에서 빠지고 보드의 흐린 「답함 n」 수에 포함된다. `inbox.ts dismiss` 한 항목은 모든 보드에서 사라진다. 리액션 성공 뒤의 처리는 [inbox-react](../inbox-react/spec.md)의 REQ4 를 따른다 |
| R6 | 사람 단위 설정이 없으면 기능이 꺼진다 | 설정 파일이 없으면 `/board` 에 알림 상자와 `i` 단축키가 없고 받기 명령을 부르지 않는다 |
| R7 | 받기 실패를 adapter 와 출처마다 보인다 | 메신저 조회가 실패하면 메신저만 「확인 불가」 이고 업무 알림은 보인다. 429 나 토큰 오류는 상자 머리의 오류 한 줄이고 이전 항목은 남는다 |
| R8 | 저장소마다 그 프로젝트의 알림만 보인다 | 필터 파일이 있는 저장소는 필터에 든 항목만 목록으로 보인다. 필터 파일이 없으면 모두 보인다 |
| R9 | 어느 필터에도 들지 않는 알림을 놓치지 않는다 | 기본 보드에는 미분류 항목이 목록으로, 다른 필터 보드에는 「미분류 n」 수만 보인다. 기본 보드를 정하지 않으면 미분류도 모든 보드에 목록으로 보인다 |
| R10 | 답변은 보낸 사람을 id 로 멘션하고 표기를 붙인다 | `reply` 가 합성한 본문 앞에 보낸 사람의 멤버 링크가, 끝에 `signature` 가 있다. `signature` 가 빈 문자열이면 붙이지 않는다 |
| R11 | 사람 단위 설정에서 프로젝트와 대화방을 제외한다 | `excludeProjects` 에 든 프로젝트 id 또는 코드와 `excludeChannels` 에 든 대화방 id 또는 제목의 알림은 다음 받기에서 저장된 항목까지 사라진다. 어느 보드의 목록·미분류·알림 수에도 들지 않는다 |

## 설계

### 공통 항목 모델 (R2)

```ts
type InboxItem = {
  id: string              // '<adapter>:<출처>:<원본 id>'. 같은 알림은 같은 id 다
  adapter: string         // 'dooray'
  source: string          // adapter 안의 출처. 두레이는 'task', 'messenger'
  kind: 'mention' | 'assigned' | 'cc'
  title: string           // 업무 제목이나 대화방 이름
  url: string             // 사람이 여는 주소. 모르면 ''
  scope: string[]         // 저장소 필터와 맞출 값. 두레이 업무는 프로젝트 id 와 코드, 메신저는 대화방 id 와 이름
  from: { id: string; name: string }
  at: string              // ISO 8601
  excerpt: string         // 본문 앞부분 한 줄
  target: Record<string, string>   // 답변을 등록할 곳. adapter 만 읽는다
  state: 'new' | 'answered' | 'dismissed'
}
```

### adapter 계약 (R2, R3, R5)

| 동작 | 하는 일 | 두레이 |
| --- | --- | --- |
| `sources`, `fetch(request, source)` | 켜진 출처를 알리고 지정한 출처의 항목과 오류를 낸다 | 업무는 피드 커서까지, 메신저는 `messenger channels --since` 로 바뀐 방만 읽는다. [출처별 받기 설계](../inbox-messenger-fast/design.md) |
| `context(item)` | 본문, 앞 대화, 참여자 | 업무 본문과 댓글 목록, 대화방의 앞 메시지 |
| `resolvePeople(ids)` | 사람 id 를 이름으로 | `dooray --json member get`, 사람 단위 캐시 |
| `answered(item)` | 알림 뒤에 내 답이 있는지 | 업무 댓글 목록이나 대화방 메시지에서 알림 시각 뒤의 내 글 |
| `reply(item, body)` | 확인받은 본문을 등록 | `dooray post comment add --id` 나 `dooray messenger channel-send --channel` |

메신저 호출 수는 두 가지로 줄인다. 지난 받기 뒤에 바뀐 대화방만 읽고(`--since`), 봇 방과 나와의 대화는 건너뛴다.
한 번에 읽는 방은 바뀐 방의 오래된 순으로 20개까지다. 남은 방은 마지막으로 읽은 방의 시각을 커서로 남겨 다음 받기가 이어서 읽는다. 읽지 못한 방은 따로 적어 다음 받기에 다시 읽는다.
업무 피드도 지난 받기 뒤만 읽는다. 커서는 출처마다 따로 두어, 한 출처의 실패가 다른 출처의 받기를 멈추지 않는다.
Slack adapter 를 더하면 adapter 파일 하나와 등록 줄 하나, 필터 파일의 `slack` 키가 는다. 보드와 답변 흐름은 바뀌지 않는다.

### 파일 (R6, R8, R9, D9~D12)

| 파일 | 단위 | 내용 |
| --- | --- | --- |
| `${XDG_CONFIG_HOME:-~/.config}/fos-skills/inbox.json` | 사람 | 켤 adapter, [출처별 받기 주기](../../../skills/inbox/references/config.md), `days`(기본 7), `signature`, `defaultBoard`(주 checkout 경로), adapter 별 값(두레이 웹 주소 등). 없으면 기능이 꺼진다 |
| `${XDG_STATE_HOME:-~/.local/state}/fos-skills/inbox/` | 사람 | 받은 항목 캐시와 받은 시각, 넘김 기록, 이름 캐시, 필터를 가진 저장소 목록 |
| `<orch 폴더>/config.json` 의 `inbox` 절 | 저장소 | adapter 별 키 아래 볼 범위. 두레이는 `projects`(id 나 코드)와 `channels`(id 나 이름), Slack 은 `channels` |

orch 폴더는 주 checkout 의 `.orch` 다(`ORCH_DIR` 이 있으면 그 값). 워크트리에서 불러도 같은 파일을 읽는다. 해석은 `skills/orch/scripts/lib/paths.ts` 의 `orchDir` 이 소유한다.
`.orch/` 는 이 저장소와 ai-analysis 에서 git 이 무시해 사내 id 가 커밋되지 않는다.
「미분류」 는 필터 파일을 가진 저장소 가운데 어느 필터에도 들지 않는 항목이다. 보드가 받기를 부를 때 자기 저장소를 상태 폴더의 저장소 목록에 적는다.

### 받기와 표시 (R1, R7)

보드 훅은 1분마다 `node <플러그인 루트>/inbox/scripts/inbox.ts board --repo <주 checkout> --json` 을 부른다.
이 명령은 지금 캐시를 저장소 필터로 나눠 바로 낸다. 마지막 받기부터 주기가 지난 출처만 `inbox.ts fetch` 로 따로 띄운다.
받기는 두레이 호출이 수십 번 들 수 있어 보드 훅의 시간 제한 안에서 기다리지 않는다. 그래서 처음 켠 직후의 첫 응답은 빈 목록이고 다음 호출부터 받은 항목이 보인다.
따로 띄운 받기는 출처별 잠금을 잡고 adapter 의 `fetch` 와 새 항목의 `answered`(출처마다 15개까지)를 부른 뒤 캐시를 쓴다. 받기 프로세스가 끝났으면 다음 받기가 잠금을 회수한다.
받기가 실패한 출처는 직전 항목을 그대로 두고 오류를 출처마다 남긴다.

### 답변 흐름 (R4, R10)

보드 훅은 모델에 직접 요청을 보내지 못해(`extensions/work-board/references/behavior.md` 「훅이 직접 보내지 않는 이유」) 입력란에 요청문을 채운다.
`1`~`9` 는 그 항목을 살피는 요청문을, `i` 는 새 항목 전체를 훑는 요청문을 채운다.
권장 동작과 리액션 확인 규칙은 [inbox-react](../inbox-react/spec.md)가 정한다. 절차는 `inbox` 스킬을 따른다.

### 테스트

공통 모델, 필터, 캐시, 명령은 가짜 adapter 와 임시 폴더로 테스트한다. 두레이 adapter 의 변환은 공식 문서 예시와 dooray CLI 출력 필드를 본뜬 고정 응답으로 테스트한다.
보드 표시는 `claude plugin test` 의 화면 테스트로 본다. 실제 두레이 등록은 테스트에서 부르지 않는다.
R1, R5, R7 의 실제 동작은 `dooray stream list` 가 배포된 뒤 인수 검증에서 확인한다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| D1 | 받는 범위 | 업무 댓글 멘션, 나에게 담당·참조로 온 새 업무, 메신저 멘션. 메신저는 실패해도 나머지 알림은 보이고 메신저만 「확인 불가」 로 보인다 | 사용자 2026-11-02 | 미리보기 확인 뒤 메신저를 더했다 |
| D2 | 확인 주기와 받는 주체 | 받기 주기는 [출처별 받기 스펙](../inbox-messenger-fast/spec.md)의 REQ3과 REQ5가 대신한다. 여러 세션은 사람 단위 캐시를 함께 쓴다 | 사용자 2026-11-24 | 메신저와 업무를 각자 주기에 받는다 |
| D3 | 두레이 받기 경로 | dooray-cli 에 `dooray stream list` 명령을 더하고 adapter 가 부른다. dooray-cli PR 이 먼저다 | 사용자 2026-11-02 | 토큰을 CLI 설정 한곳에 둔다 |
| D4 | 소유 스킬 | 새 스킬 `inbox` 가 모델, adapter, 명령, 답변 절차를 맡고 work-board 는 표시와 요청문만 맡는다 | 사용자 2026-11-02 | 보드 없이 대화 요청으로도 쓴다 |
| D5 | 이미 답한 것과 넘긴 것 | 알림 뒤에 내 답이 있으면 자동 「답함」, 답할 필요 없는 것은 넘김으로 기록한다. 리액션은 [inbox-react](../inbox-react/spec.md)의 DECISION8 을 따른다 | 사용자 2026-11-02 | 두레이 API 로 읽음 처리를 할 수 없다 |
| D6 | 보여 줄 기간 | 최근 7일. 설정 `days` 로 바꾼다 | 사용자 2026-11-02 | streams 는 2주만 준다 |
| D7 | 답변의 AI 작성 표기 | 기본으로 붙이고 설정 `signature` 로 바꾸거나 끈다 | 사용자 2026-11-02 | 개인 규칙과 다른 사용자를 함께 맞춘다 |
| D8 | 답변의 받는 사람 멘션 | 알림을 보낸 사람을 id 로 멘션한다 | 사용자 2026-11-02 | 이름 오기를 막는다 |
| D9 | 저장소별 필터를 둘 곳 | 그 저장소의 `<orch 폴더>/config.json` 의 `inbox` 절. 절이 없으면 필터 없이 모두 보인다. 옛 자리 `config/notification.json` 은 한 major 동안 `inbox` 절이 없을 때만 읽고 경고하며, 다음 major 에 지운다. 캐시, 넘김, 기본 보드는 사람 단위 파일에 둔다 | 사용자 2026-11-08 | 2026-11-02 에는 그 저장소의 `<orch 폴더>/config/notification.json` 에 두고, 파일이 없으면 필터 없이 모두 보이게 정했다. `.orch/` 는 git 이 무시해 사내 id 가 커밋되지 않는다. orch 설정 파일 하나로 모으고 docs-check → docs-audit 때와 같이 옛 자리를 한 major 읽는다 |
| D10 | 어느 필터에도 들지 않는 알림 | 사람 단위 설정의 `defaultBoard` 에 목록, 다른 필터 보드에는 수만. 지정이 없으면 모든 보드에 보인다 | 사용자 2026-11-02 | 놓치지 않고 각 보드는 자기 프로젝트에 집중한다 |
| D11 | 넘김 기록 공유 | 사람 단위로 공유한다 | 사용자 2026-11-02 | 알림 하나는 사람 하나에게 온 것이라 처리도 한 번이다 |
| D12 | 공통 모델과 adapter 계약 | 위 「설계」 의 모델과 표를 따른다. 리액션 동작은 [inbox-react](../inbox-react/spec.md)의 DECISION10 을 따른다 | 작성자 | 사용자 요청(2026-11-02)의 공통 모델, adapter 동작 목록에 답한 여부 판정을 더했다 |
| D13 | 사람 단위 파일 위치 | `${XDG_CONFIG_HOME:-~/.config}/fos-skills/inbox.json` 과 `${XDG_STATE_HOME:-~/.local/state}/fos-skills/inbox/` | 작성자 | 설정과 상태를 나누는 XDG 관례다 |
| D14 | 메신저 호출 줄이기 | 바뀐 방만, 봇 방과 나와의 대화 제외, 오래된 순으로 한 번에 20개, 남은 방은 커서로 다음 받기에 잇는다 | 작성자 | 사용자가 D1 답에서 호출 수를 줄이라고 했다. 20 은 5분 사이에 바뀌는 방 수보다 넉넉한 값이고, 오래된 순이어야 남은 방을 놓치지 않는다 |
| D15 | 보드 훅의 호출 주기 | 1분마다 `inbox.ts board` 를 부르고 주기가 지난 출처의 받기를 따로 띄운다 | 작성자 | 다른 보드에서 넘긴 항목을 1분 안에 반영하면서 두레이 호출은 D2 를 지킨다. 받기를 기다리면 훅의 시간 제한에 받기가 죽어 잠금이 남는다 |
