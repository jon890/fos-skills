# korean-check

한국어 글을 내보내기 전에 어색한 말과 AI 가 쓴 티가 나는 기호를 한 줄씩 찾아 고치는 수고를 덜어 준다.
스킬로 부르는 것이 아니라 편집 훅, 커밋 훅, 다른 도구가 검사기를 자동으로 돌린다.
글을 쓸 때 따르는 규칙은 [`references/korean-core.md`](references/korean-core.md) 한 장이다.

## 검사하는 것

| 결과 | 대상 |
| --- | --- |
| 실패(종료 코드 1) | [`references/korean-style.md`](references/korean-style.md) 의 금지어, 제목과 평문의 엠대시, 낫표, 가운뎃점, 한 단락의 물결표 두 개 |
| 경고(종료 코드 0) | 괄호 2겹 중첩, `§`, 인라인 `+` 연결 |

에이전트 지침 문서(`SKILL.md`, `CLAUDE.md`, `AGENTS.md` 와 `references/`, `prompts/`, `.claude/` 아래)에서는 낫표와 가운뎃점을 경고로 낮춘다.

## 명령

Node 24 이상이 필요하다. `$KOREAN_CHECK` 는 이 폴더의 절대 경로다.

```bash
node "$KOREAN_CHECK/scripts/check.ts" "$FILE"            # .md 파일
node "$KOREAN_CHECK/scripts/check.ts" --text "$TITLE"    # 제목, 커밋 메시지
node "$KOREAN_CHECK/scripts/check.ts" --diff "$BASE"     # 검사할 저장소 안에서. 이번에 더한 줄만 본다
node "$KOREAN_CHECK/scripts/check.ts" --staged           # git 커밋 훅에서 스테이징한 .md 의 더한 줄을 본다
```

종료 코드 2 는 검사기가 돌지 못한 것이다. 나머지 인자는 `scripts/check.ts` 의 머리말에 있다.

## 검사에서 빼는 것

| 대상 | 금지어 검사 | 가독성 검사 |
| --- | --- | --- |
| 코드 블록, 코드 스팬, YAML frontmatter | 제외 | 제외 |
| 표 행 | 제외 | 낫표와 가운뎃점만 검사한다 |
| 제목 | 검사한다 | 검사한다 |
| URL, 파일 경로, HTML 주석 | 파일 경로와 한 줄 주석은 검사하고 링크와 자동 링크의 URL 만 제외 | 낫표와 가운뎃점 검사에서 제외 |
| 마크다운 링크 | 링크 문구는 검사하고 URL 만 제외 | 링크 전체를 제외 |

산술식은 빼지 않는다. `GPU 수 × (A + B)` 처럼 코드 스팬으로 감싼다.

저장소마다 두는 목록은 둘이다. 한 줄에 하나씩 적고, 빈 줄과 `#` 줄은 무시한다.

- `.claude/korean-check-allow.txt`: 금지어를 품은 고유명사. 그 문자열만 지우고 검사하므로 밖의 금지어는 그대로 잡힌다.
  일반 낱말을 적으면 그 낱말의 검사가 꺼지므로 이름 전체를 적는다. 한 글자 항목은 읽지 않는다.
  검사 대상 파일에서 `.git` 이 있는 폴더까지 올라가며 찾고, 환경 변수 `KOREAN_CHECK_ALLOW` 로 경로를 줄 수 있다.
- `.claude/korean-check-exclude.txt`: 검사하지 않을 외부 패키지 사본. 저장소 루트 기준의 파일 경로나 `/` 로 끝나는 폴더 경로다.
  와일드카드와 상위 경로는 받지 않고, 잘못된 항목이 있으면 검사가 실패한다.
  저장소 전체 테스트와 `check.ts --staged` 만 이 목록을 본다.

## 훅 설정

플러그인에 든 편집 훅(`hooks/hooks.json`)은 `.md` 를 고칠 때 바꾼 줄의 발견만 알리고 작업을 막지 않는다. 플러그인을 설치했으면 아래 설정을 더하지 않는다. 함께 걸면 같은 알림이 두 번 온다.
Bash 의 heredoc, `sed`, Python 으로 만든 파일은 훅을 거치지 않는다.

플러그인 없이 걸려면 `$CHECKOUT`(이 저장소를 체크아웃한 경로)의 검사기를 `~/.claude/scripts/` 에 링크하고 `~/.claude/settings.json` 의 `hooks` 에 아래를 넣는다.

```bash
ln -sfn "$CHECKOUT"/export-only-skills/korean-check/scripts/korean-style-check.ts ~/.claude/scripts/korean-style-check.ts
```

```json
"PostToolUse": [{
  "matcher": "Edit|Write|MultiEdit",
  "hooks": [
    { "type": "command", "command": "node ~/.claude/scripts/korean-style-check.ts --hook", "timeout": 15 }
  ]
}]
```

`--hook` 하나가 금지어와 가독성 검사를 함께 돌린다.

## 핵심 규칙 링크

채팅 답변도 같은 기준을 따르게 하려면 규칙 폴더에 건다. 모든 세션의 맥락을 차지하므로 이 파일 하나만 건다.

```bash
ln -sfn "$CHECKOUT"/export-only-skills/korean-check/references/korean-core.md ~/.claude/rules/korean-core.md
```

## 고칠 때

금지어 표를 고치는 기준과 예외를 두는 방법은 `scripts/korean-style-check.ts` 머리말의 `매핑 표를 고칠 때` 에 있다.
다른 위치의 표를 쓰려면 `KOREAN_STYLE_RULES` 로 경로를 준다.
