# korean-check

한국어 글을 내보내기 전에 어색한 말과 AI 가 쓴 티가 나는 기호를 한 줄씩 찾아 고치는 수고를 덜어 줘요.
스킬로 부르지 않아요. 편집 훅, 커밋 훅, 다른 스킬이 검사기를 자동으로 돌려요.
글을 쓸 때 따르는 규칙은 [`references/korean-core.md`](references/korean-core.md) 한 장이에요. 문단과 표를 읽기 쉽게 쓰는 기준과 고친 예는 [`references/korean-style.md`](references/korean-style.md#읽기-쉬운-글)에 있어요.

## 이럴 때 쓴다

- `.md` 를 고칠 때마다 바꾼 줄을 자동으로 검사하고 싶어요. 편집 훅이 든 플러그인에서는 그 훅이 하고, 훅이 없는 배치에서는 "준비" 의 설정으로 직접 걸어요
- 커밋하기 전에 스테이징한 문서의 금지어를 막고 싶어요. git 커밋 훅에서 `check.ts --staged` 를 불러요
- 업무 제목이나 커밋 메시지처럼 파일이 아닌 한 줄, 또는 편집 훅이 보지 못한 파일을 직접 검사하고 싶어요

## 사용 예시

`$KOREAN_CHECK` 는 이 폴더의 절대 경로예요. 파일 이름과 줄 번호는 예시예요.

```bash
node "$KOREAN_CHECK/scripts/check.ts" "$FILE"            # .md 파일
node "$KOREAN_CHECK/scripts/check.ts" --text "$TITLE"    # 제목, 커밋 메시지
node "$KOREAN_CHECK/scripts/check.ts" --diff "$BASE"     # 검사할 저장소 안에서. 이번에 더한 줄만 봐요
node "$KOREAN_CHECK/scripts/check.ts" --staged           # git 커밋 훅에서 스테이징한 .md 의 더한 줄을 봐요
```

```text
pr-body.md:12: 금지어 "스파이크" (열 3, 걸린 글자 "스파이크") — 권장: 사전 조사, 탐색 작업, 실증
pr-body.md:20  실패 [DASH] 평문의 엠대시: 콜론이나 접속사로 바꾼다
```

## 받는 것

| 결과 | 대상 |
| --- | --- |
| 실패(종료 코드 1) | [`references/korean-style.md`](references/korean-style.md) 의 금지어, 제목과 평문의 엠대시, 낫표, 가운뎃점, 한 단락의 물결표 두 개 |
| 경고(종료 코드 0) | 괄호 2겹 중첩, `§`, 인라인 `+` 연결, 300자를 넘는 문단, 150자를 넘는 표 칸 |

- 종료 코드 2 는 검사기가 돌지 못한 거예요
- 금지어가 걸리면 걸린 말과 권장 표현이 함께 나와요. 오탐일 때 할 일도 알려요
- 에이전트 지침 문서(`SKILL.md`, `CLAUDE.md`, `AGENTS.md` 와 `references/`, `prompts/`, `.claude/` 아래)에서는 낫표와 가운뎃점을 경고로 낮춰요

## 검사에서 빼는 것

코드 블록, 코드 스팬, YAML frontmatter 는 검사하지 않아요. 오탐이면 백틱으로 감싸면 돼요.
표 행은 낫표, 가운뎃점, 긴 칸만 봐요. 링크는 URL 을 빼고 검사해요.

저장소마다 목록 두 개를 둘 수 있어요. 한 줄에 하나씩 적고, 빈 줄과 `#` 줄은 무시해요.

- `.claude/korean-check-allow.txt`: 금지어를 품은 고유명사예요. 그 문자열만 지우고 검사해요.
  일반 낱말을 적으면 그 낱말의 검사가 꺼지니 이름 전체를 적어요. 한 글자 항목은 읽지 않아요.
  검사 대상 파일에서 `.git` 이 있는 폴더까지 올라가며 찾고, `KOREAN_CHECK_ALLOW` 로 경로를 줄 수 있어요.
- `.claude/korean-check-exclude.txt`: 검사하지 않을 외부 패키지 사본이에요. 저장소 루트 기준의 파일 경로나 `/` 로 끝나는 폴더 경로를 적어요.
  와일드카드와 상위 경로는 받지 않고, 잘못된 항목이 있으면 검사가 실패해요.
  저장소 전체 테스트와 `check.ts --staged` 만 이 목록을 봐요.

## 준비

Node 24 이상이 필요해요.

플러그인에 편집 훅(`hooks/hooks.json`)이 들어 있으면 이미 걸려 있어요. 아래 설정을 더하면 같은 알림이 두 번 와요.
편집 훅이 없는 배치에서는 검사기를 링크하고 `~/.claude/settings.json` 의 `hooks` 에 아래를 넣어요.

```bash
ln -sfn "$KOREAN_CHECK"/scripts/korean-style-check.ts ~/.claude/scripts/korean-style-check.ts
```

```json
"PostToolUse": [{
  "matcher": "Edit|Write|MultiEdit",
  "hooks": [
    { "type": "command", "command": "node ~/.claude/scripts/korean-style-check.ts --hook", "timeout": 15 }
  ]
}]
```

훅은 작업을 막지 않고 바꾼 줄의 발견만 알려요. Bash 의 heredoc, `sed`, Python 으로 만든 파일은 훅을 거치지 않아요.

채팅 답변도 같은 기준을 따르게 하려면 핵심 규칙을 규칙 폴더에 걸어요. 모든 세션의 맥락을 차지하니 이 파일 하나만 걸어요.

```bash
ln -sfn "$KOREAN_CHECK"/references/korean-core.md ~/.claude/rules/korean-core.md
```

## 함께 쓰는 스킬

- 외부에 올릴 본문을 매체별로 렌더링해 보여 주는 일은 `content-preview` 가 맡아요

## 고칠 때

금지어 표를 고치는 기준과 예외를 두는 방법은 `scripts/korean-style-check.ts` 머리말의 `매핑 표를 고칠 때` 에 있어요.
다른 위치의 표를 쓰려면 `KOREAN_STYLE_RULES` 로 경로를 줘요.
