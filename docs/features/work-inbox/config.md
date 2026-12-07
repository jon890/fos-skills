# 알림함 설정과 상태 파일

팀 비서가 이어 읽는 파일의 위치와 형식이다. 설정과 상태는 기존 위치에 둔다. 전환 전 동작은 [알림함 스펙](spec.md)에 기록돼 있다.

## 사람 단위 설정

`${XDG_CONFIG_HOME:-~/.config}/fos-skills/inbox.json` 이다. `INBOX_CONFIG` 가 있으면 그 경로를 쓴다. 설정 파일이 없으면 알림함이 꺼진다.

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
| `adapters` | 없음(필수) | 켤 adapter 목록. `type` 으로 도구를 고른다. 기존 설정은 `dooray` 를 쓴다 |
| `messengerIntervalMinutes` | 1 | 메신저에서 다시 받는 주기 |
| `taskIntervalMinutes` | 지난 업무 커서가 있으면 1, 없으면 5 | 업무 피드를 다시 받는 주기. 이 키가 없으면 기존 `intervalMinutes` 값을 쓴다 |
| `days` | 7 | 이보다 오래된 알림은 보이지 않는다. 두레이 피드는 최근 2주만 준다 |
| `signature` | 업무 댓글은 빈 문자열, 메신저는 AI 작성 표기 | 답변 끝에 붙인다. `task`(업무 댓글)와 `messenger` 를 따로 정한다. 문자열 하나로 쓰면 메신저 값으로 읽는다. 빈 문자열이면 붙이지 않는다 |
| `reactionEmoji` | `+1` (👍) | 업무 댓글과 메신저 멘션에 달 기본 이모지 이름. |
| `defaultBoard` | 없음 | 미분류 알림을 표시할 저장소의 주 체크아웃 경로. 값이 없으면 모든 저장소 목록에 표시한다 |

수집 주기는 0보다 큰 분 단위 숫자로 설정한다.

두레이 adapter 의 키:

| 키 | 기본값 | 뜻 |
| --- | --- | --- |
| `messenger` | true | false 면 메신저 멘션을 읽지 않는다 |
| `webUrl` | 없음 | 업무 링크 앞부분. 없으면 업무 링크를 만들지 않는다 |
| `excludeProjects` | 없음 | 받지 않을 업무 프로젝트 id 또는 코드 목록. 이미 받은 항목도 다음 받기에서 지운다 |
| `excludeChannels` | 없음 | 받지 않을 메신저 대화방 id 또는 제목 목록. 이미 받은 항목도 다음 받기에서 지운다 |

## 저장소 필터

그 저장소의 `<orch 폴더>/config.json` 의 `inbox` 절이다. orch 폴더는 주 checkout 의 `.orch` 이고 `ORCH_DIR` 이 있으면 그 값이다.
`.orch/` 를 git 이 무시하는지 확인한다. 무시하지 않으면 사내 프로젝트 id 가 커밋된다.
`config.json` 의 `inbox` 절은 팀 비서가 읽고 orch도 형식을 검사한다.

옛 자리 `<orch 폴더>/config/notification.json` 은 `inbox` 절이 없을 때만 읽고 이전 경로 경고를 stderr 에 한 줄 낸다. 둘 다 있으면 `inbox` 절을 쓰고 옛 파일은 무시한다고 알린다.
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

- 포함 목록을 지정하면 범위가 일치하는 알림만 해당 저장소로 분류한다. 업무는 프로젝트 ID나 코드, 메신저는 대화방 ID나 제목을 쓴다.
- `dooray.excludeProjects` 와 `dooray.excludeChannels` 는 저장소별 숨김 목록이다. 숨김은 포함 목록과 미분류 목록에 모두 적용한다. 숨김 목록만 있으면 숨긴 범위 밖의 알림을 모두 포함한다.
- 필터가 없으면 모든 알림을 포함한다. `"enabled": false` 를 두면 해당 저장소에서 알림을 끄고 미분류 판정에서도 그 저장소의 필터를 제외한다.
- 미분류 판정에는 상태의 `repos.json` 에 등록된 저장소의 필터를 쓴다.

## 상태

기본 디렉터리는 `${XDG_STATE_HOME:-~/.local/state}/fos-skills/inbox/` 이다. `INBOX_STATE_DIR` 로 바꿀 수 있다. 메시지 발췌가 들어 있어 디렉터리는 `0700`, 파일은 `0600` 으로 만든다. 상태 JSON은 같은 디렉터리의 임시 파일에 쓴 뒤 이름을 바꿔 교체한다.

| 이름 | 내용 |
| --- | --- |
| `source-cache.json` | 받은 항목 `items`, 오류 `errors`, 캐시 시각 `fetchedAt` 과 `legacyFetchedAt`, 출처별 상태 `sources`. 출처 상태에는 시도 시각 `attemptedAt` 과 선택 값인 성공 커서 `cursor`, 인증 오류 `authError`, 전체 조회 표시 `fullScan` 이 있다 |
| `cache.json` | 이전 캐시. 새 캐시가 없을 때 읽는다 |
| `dismissed.json` | 넘긴 알림 ID 목록. 모든 저장소에 적용한다 |
| `repos.json` | 미분류 판정에 쓰는 저장소별 필터 파일 경로 목록 |
| `last-ok.json` | 이전 수집 커서. 새 캐시에 해당 출처가 없을 때 읽는다 |
| `fetch-*.lock/` | 출처별 수집 잠금 |
| `cache-write.lock/` | 캐시 갱신 잠금 |
| `react-*.lock/` | 같은 알림에 동시에 리액션을 달지 않도록 막는 잠금 |
| `<adapter>-*.json` | 이름, 업무 정보, 다시 읽을 대화방 등 도구별 캐시 |
