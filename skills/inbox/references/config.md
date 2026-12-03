# 설정, 상태, 저장소 필터

알림함을 켜거나 저장소마다 볼 알림을 나눌 때 읽는다. 설계 근거는 `docs/features/work-inbox/spec.md` 가 소유한다.

## 사람 단위 설정

`${XDG_CONFIG_HOME:-~/.config}/fos-skills/inbox.json` 이다. 이 파일이 없으면 알림함이 꺼지고 `/board` 에 알림 상자가 없다.

```json
{
  "adapters": [
    { "type": "dooray", "messenger": true, "webUrl": "https://example.dooray.com", "excludeProjects": ["EXAMPLE-PROJECT"], "excludeChannels": ["예시 개발방"] }
  ],
  "messengerIntervalMinutes": 1,
  "days": 7,
  "signature": { "task": "", "messenger": "🤖 이 메시지는 AI가 작성했고, 작성자가 검토했습니다." },
  "reactionEmoji": "+1",
  "defaultBoard": "/Users/me/work/main-repo"
}
```

| 키 | 기본값 | 뜻 |
| --- | --- | --- |
| `adapters` | 없음(필수) | 켤 adapter 목록. `type` 이 `scripts/adapters/index.ts` 의 이름 하나다 |
| `messengerIntervalMinutes` | 1 | 메신저에서 다시 받는 주기 |
| `taskIntervalMinutes` | 지난 업무 커서가 있으면 1, 없으면 5 | 업무 피드를 다시 받는 주기. 이 키가 없으면 기존 `intervalMinutes` 값을 쓴다 |
| `days` | 7 | 이보다 오래된 알림은 보이지 않는다. 두레이 피드는 최근 2주만 준다 |
| `signature` | 업무 댓글은 빈 문자열, 메신저는 AI 작성 표기 | 답변 끝에 붙인다. `task`(업무 댓글)와 `messenger` 를 따로 정한다. 문자열 하나로 쓰면 메신저 값으로 읽는다. 빈 문자열이면 붙이지 않는다 |
| `reactionEmoji` | `+1` (👍) | 업무 댓글과 메신저 멘션에 달 기본 이모지 이름. `react --emoji <이름>` 을 주면 그 값을 쓴다 |
| `defaultBoard` | 없음 | 어느 저장소 필터에도 들지 않은 「미분류」 알림을 목록으로 보일 저장소의 주 checkout 경로. 없으면 미분류도 모든 보드에 목록으로 보인다 |

보드는 1분마다 캐시를 읽고, 주기가 지난 출처만 따로 받는다. 두 주기는 0보다 큰 분 단위 숫자로 설정한다.

두레이 adapter 의 키:

| 키 | 기본값 | 뜻 |
| --- | --- | --- |
| `messenger` | true | false 면 메신저 멘션을 읽지 않는다 |
| `webUrl` | 없음 | 업무 링크 앞부분. 없으면 보드에서 링크 없이 보인다 |
| `excludeProjects` | 없음 | 받지 않을 업무 프로젝트 id 또는 코드 목록. 이미 받은 항목도 다음 받기에서 지운다 |
| `excludeChannels` | 없음 | 받지 않을 메신저 대화방 id 또는 제목 목록. 이미 받은 항목도 다음 받기에서 지운다 |

두레이 adapter 는 dooray CLI 의 인증을 쓴다. `dooray stream list` 명령이 있는 버전이 필요하다. 없으면 보드에 「두레이 업무 확인 불가」 가 보인다.
메신저 스레드 답글의 멘션은 부모 메시지가 그 대화방의 최근 300개 메시지 안에 있을 때만 모은다. 더 오래된 부모 메시지에 달린 스레드는 놓칠 수 있다.

업무 댓글에 리액션을 달려면 dooray-cli 0.35.0 이상과 유효한 웹 세션이 필요하다. 메신저 멘션에 달려면 0.36.0 이상이 필요하다. API 키 방식에서도 `dooray config set session-cookie -` 로 웹 세션을 저장한다.

## 저장소 필터

그 저장소의 `<orch 폴더>/config.json` 의 `inbox` 절이다. orch 폴더는 주 checkout 의 `.orch` 이고 `ORCH_DIR` 이 있으면 그 값이다.
`.orch/` 를 git 이 무시하는지 확인한다. 무시하지 않으면 사내 프로젝트 id 가 커밋된다.
`config.json` 은 orch 가 읽는 파일이기도 하다. orch 의 새 번들을 설치한 뒤에만 `inbox` 절을 넣는다. 옛 번들은 모르는 절을 설정 오류로 거부한다.

옛 자리 `<orch 폴더>/config/notification.json` 은 `inbox` 절이 없을 때만 읽고 「옛 자리」 경고를 stderr 에 한 줄 낸다. 둘 다 있으면 `inbox` 절을 쓰고 옛 파일은 무시한다고 알린다.
옮기는 법은 옛 파일의 내용을 `config.json` 의 `inbox` 키 값으로 넣고 옛 파일을 지우는 것이다. `orch doctor --repo` 가 옛 파일을 찾으면 알린다.

```json
{
  "dooray": {
    "projects": ["2345678901234567890", "EXAMPLE-PROJECT"],
    "channels": ["예시 개발방", "3456789012345678901"],
    "excludeProjects": ["정기알림"],
    "excludeChannels": ["4567890123456789012"]
  }
}
```

- 숨김 목록 외에 adapter 이름 아래의 목록 값 가운데 하나가 알림의 범위와 같으면 그 저장소의 알림이다. 두레이 업무는 프로젝트 id 나 코드, 메신저는 대화방 id 나 제목과 맞춘다.
- `dooray.excludeProjects` 와 `dooray.excludeChannels` 는 이 저장소의 보드에서 숨길 범위다. 프로젝트 id 나 코드, 대화방 id 나 제목을 쓴다. 기본 보드의 미분류 목록도 이 설정을 따른다. 다른 보드의 분류와 알림 받기는 계속된다.
- 숨김 목록만 설정하면 기존에 모든 알림을 보던 보드처럼, 숨김 범위 밖의 알림을 모두 보인다. 보드에서 숨기면 범위의 id 를 저장한다. 목록과 되돌리기 명령은 [inbox 스킬](../SKILL.md#이-보드에서-프로젝트나-대화방-숨기기) 에 있다.
- 파일이 없는 저장소의 보드는 모든 알림을 보인다.
- `"enabled": false` 를 두면 그 저장소의 보드는 알림을 보지 않는다. 알림함 설정이 없을 때와 같이 `board` 가 `{"enabled":false}` 를 내서 알림 상자, 상태 줄의 「알림 n」, `i` 단축키가 없다. 받기는 다른 저장소 보드를 위해 그대로 한다. 끈 저장소의 목록은 다른 보드의 미분류 판정에 세지 않는다. 개인 프로젝트 저장소에 쓴다.

```json
{ "enabled": false }
```
- 미분류 판정은 Claude Code 세션이 열린 적 있는 저장소의 필터만 센다.

## 상태

`${XDG_STATE_HOME:-~/.local/state}/fos-skills/inbox/` 다. 사내 메시지 발췌가 들어 있어 폴더는 0700, 파일은 0600 으로 만든다.
지워도 다음 받기에서 다시 만든다. 넘김 기록과 출처별 커서도 함께 사라진다. 다음 받기는 업무 피드를 15일 전부터, 메신저를 `days` 기간만큼 다시 읽는다.
파일마다 담는 것은 `scripts/lib/store.ts` 머리 주석이 소유한다.

## adapter 를 더할 때

새 도구의 adapter 를 더할 때 바뀌는 곳은 [`adding-adapter.md`](../../../docs/features/work-inbox/adding-adapter.md) 에 있다.
