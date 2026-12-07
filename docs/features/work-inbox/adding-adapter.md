# adapter 를 더할 때 바뀌는 곳

> 2026-12-07 알림함 제거 전의 구현 기록이다. 설정과 상태 파일은 [알림함 설정](config.md)에 남아 있다.

이전 알림함에 Slack을 붙인다면 아래 파일을 수정하는 설계였다. 코드 경로는 [보드 알림 제거 전 소스](https://github.com/jon890/fos-skills/tree/b982791a/skills/inbox)를 기준으로 한다.

1. `skills/inbox/scripts/adapters/slack.ts` 에 `lib/model.ts` 의 `Adapter` 동작을 구현한다. 받기는 내 멘션 검색이나 Socket Mode, 맥락은 스레드 답글, 답변은 스레드에 보내기다.
2. `skills/inbox/scripts/adapters/index.ts` 의 표에 `slack` 줄을 더한다.
3. 설정의 `adapters` 에 `{ "type": "slack" }` 을, 저장소 필터에 `"slack": { "channels": [...] }` 를 더한다.

공통 항목 모델을 쓰므로 기존 보드, 요청문과 `inbox.ts` 명령으로 Slack 알림을 처리하는 설계였다. 알림 상자와 `inboxTag`는 [보드 알림 제거 PR](https://github.com/jon890/fos-skills/pull/886)에서 빠졌다.
