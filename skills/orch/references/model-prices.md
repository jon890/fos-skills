# 모델별 단가

실측 기록의 토큰을 API 정가로 바꿀 때 쓰는 표다. 집계 명령(`orch routing report`)과 작업 비용 명령(`orch routing tasks`)이 이 표 하나를 읽는다.
단가는 사람이 공식 가격 문서를 확인하고 PR 로 고친다. 자동으로 가져오는 공식 경로가 없다.

- 모델 id 는 실측 기록의 `effective.model` 을 맞춘 값이다. 계열 이름(`opus`)은 정식 id 로, Grok 의 `grok-4.7-build` 같은 꼬리는 떼어 맞춘다.
- 값은 1M 토큰당 달러다. 그 제공자가 따로 받지 않는 항목은 `-` 다. `-` 항목의 토큰은 비용에 더하지 않는다.
- 표에 없는 모델과, 토큰이 있는데 단가 칸이 빈 모델의 비용은 0 이 아니라 "단가 없음" 이다.
- Claude 의 캐시 쓰기는 기록에 캐시 수명이 없어 5분 쓰기 단가(입력의 1.25배)로 둔 추정이다.
- Haiku 의 10만 토큰 넘는 요청 단가와 Fast mode 단가는 요청 단위 정보가 없어 쓰지 않는다.
- `grok-4.7` 은 프롬프트 20만 토큰 미만 구간 단가다. 그 이상이면 그 요청의 모든 토큰이 두 배이지만, 요청 크기를 기록하지 않아 그 배수는 쓰지 않는다. 표에 없는 Grok 모델의 비용은 "단가 없음" 이다.

## 단가

| 모델 id | 입력 | 출력 | 캐시 읽기 | 캐시 쓰기 | 확인한 날 | 출처 |
| --- | --- | --- | --- | --- | --- | --- |
| `claude-opus-5-6` | 4 | 20 | 0.2 | 5 | 2026-12-22 | https://platform.claude.com/docs/en/about-claude/pricing (캐시 쓰기는 5분 기준 추정) |
| `claude-sonnet-5-6` | 2 | 10 | 0.1 | 2.5 | 2026-12-22 | https://platform.claude.com/docs/en/about-claude/pricing (캐시 쓰기는 5분 기준 추정) |
| `claude-opus-5-5` | 4 | 20 | 0.2 | 5 | 2026-11-06 | https://platform.claude.com/docs/en/about-claude/pricing (캐시 쓰기는 5분 기준 추정) |
| `claude-sonnet-5-5` | 2 | 10 | 0.1 | 2.5 | 2026-11-06 | https://platform.claude.com/docs/en/about-claude/pricing (캐시 쓰기는 5분 기준 추정) |
| `claude-haiku-5-5` | 0.1 | 0.5 | 0.01 | 0.125 | 2026-11-06 | https://platform.claude.com/docs/en/about-claude/pricing (캐시 쓰기는 5분 기준 추정) |
| `claude-fable-5-2` | 8 | 40 | 0.2 | 10 | 2026-11-27 | https://platform.claude.com/docs/en/about-claude/pricing (캐시 쓰기는 5분 기준 추정) |
| `gpt-6.3-astra` | 8 | 40 | 0.4 | - | 2026-12-12 | https://developers.openai.com/api/docs/pricing |
| `gpt-6.2-astra` | 8 | 40 | 0.4 | - | 2026-11-27 | https://developers.openai.com/api/docs/pricing |
| `gpt-6.2-sol` | 2 | 10 | 0.1 | - | 2026-11-27 | https://developers.openai.com/api/docs/pricing |
| `gpt-6-astra` | 10 | 50 | 1 | - | 2026-11-06 | https://developers.openai.com/api/docs/pricing |
| `gpt-6.1-sol` | 2 | 10 | 0.1 | - | 2026-11-06 | https://developers.openai.com/api/docs/pricing |
| `gpt-6.1-terra` | 1 | 5 | 0.05 | - | 2026-11-06 | https://developers.openai.com/api/docs/pricing |
| `gpt-6-luna` | 0.1 | 0.5 | 0.01 | - | 2026-11-06 | https://developers.openai.com/api/docs/pricing |
| `grok-4.7` | 2 | 6 | 0.5 | - | 2026-12-16 | https://docs.grok.com/docs/models (20만 토큰 미만 구간 기준, 이상이면 두 배) |
