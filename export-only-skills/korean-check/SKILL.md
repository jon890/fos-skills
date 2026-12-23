---
name: korean-check
metadata:
  version: "0.9.1"
description: |
  한국어로 외부에 내보내는 글을 쓰기 직전에 점검한다. 사용자가 스킬 이름을 말하지 않아도, 아래 글을 등록하려는 순간이면 먼저 연다.
  대상: PR 제목과 본문, PR 리뷰와 댓글, 이슈, 커밋 메시지, 두레이 업무와 댓글과 메신저, 메일, 사내 회신, 위키, 게시글, 아티팩트, 한국어 파일.
  `gh pr create`, `gh pr review`, `gh api ... body`, 두레이 등록 명령을 돌리기 전이 발동 시점이다.
  어휘와 문장 구성, 분량과 구조, 사람이 읽는 글의 내부 용어와 명사 나열의 판정 기준과 검사기를 이 스킬이 소유한다.
  등록 전 렌더링과 승인은 content-preview 가 맡는다.
---

# korean-check

**목표: 한국어 산출물이 나가기 전에 누가 봐도 어색한 말은 검사기로 막고, 나머지는 읽어서 찾아 발견과 확인 범위를 남긴다.**

## 1. 쓰기 전에 기준을 읽는다

| 판단할 것 | 읽을 파일 |
| --- | --- |
| 낱말과 문장 | [`references/korean-style.md`](references/korean-style.md) |
| 헤더와 표를 쓸지, 밖으로 나가는 글인지 | [`references/writing-structure.md`](references/writing-structure.md) |
| 고쳐 쓴 예시 | [`references/korean-examples.md`](references/korean-examples.md) |
| 매체마다 다르게 렌더되는 형식 | [`../content-preview/references/render-traps.md`](../content-preview/references/render-traps.md) |

`references/korean-core.md` 는 규칙 폴더에 링크해 모든 세션이 읽는 요약이다. 이 스킬에서 따로 읽지 않는다.

## 2. 검사기를 돌린다

`$SKILL_DIR` 은 이 `SKILL.md` 가 있는 폴더의 절대 경로다. `$BASE` 는 PR 의 기준 브랜치(`origin/main` 등)이고, 생략하면 커밋하지 않은 변경만 본다.

```bash
node "$SKILL_DIR/scripts/check.ts" "$FILE"              # .md 파일
node "$SKILL_DIR/scripts/check.ts" --text "$TITLE"      # 제목, 커밋 메시지
node "$SKILL_DIR/scripts/check.ts" --diff "$BASE"        # 검사할 저장소 안에서. 이번에 더한 줄만 판정
```

- 종료 코드 1 은 고칠 것이 있다는 뜻이고, 2 는 검사기가 돌지 못했다는 뜻이다. 경고 줄은 문맥을 보고 정하며, 맞는 표현이면 그대로 둔다.
- 남이 함께 고치는 문서는 `--diff` 로 본다. 기존 줄의 발견은 고치지 않고 보고에 남긴다.
- 편집 훅은 Bash 로 만든 파일, 제목, 커밋 메시지를 보지 못한다. 훅이 조용해도 직접 돌린다.
- 나머지 인자와 커밋 훅용 `--staged` 는 `check.ts` 의 머리말에 있다. 검사에서 제외하는 것과 허용 목록은 [`references/markdown-readability.md`](references/markdown-readability.md) 에 있다.

## 3. 검사기가 잡지 못하는 축을 읽는다

**종료 코드 0 은 본문이 통과했다는 뜻이 아니다.** [`references/review-axes.md`](references/review-axes.md) 의 축으로 본문을 직접 점검하고, 확인한 범위와 반영하지 않은 발견을 보고에 남긴다.

- 짧은 댓글 한 줄만 이 단계를 건너뛴다. PR 본문과 Dooray 업무 본문은 짧아도 건너뛰지 않는다.
- 별도 검토 역할에 넘기는 것은 아티팩트를 발행하기 전, 사용자가 요청했을 때, 부르는 스킬이 요구할 때다.

## 4. 등록한다

본문 파일을 만드는 명령과 등록 명령을 나눠 실행한다. 한 명령으로 묶으면 등록 명령 훅이 본문을 읽지 못해 막거나 검사하지 못한 채 지나간다.

등록 명령 훅(nhn-dev 플러그인의 `korean-check-hook`)이 있으면 이렇게 한다.

- 등록이 막히면 안내된 줄을 고쳐 다시 실행한다. 오탐이면 사용자에게 알린다.
- 등록한 뒤 실패 알림을 받으면 수정 명령으로 같은 글을 고친다. 메일, 메신저, PR 리뷰처럼 고칠 수 없는 글은 다시 보내지 말고 사용자에게 알린다.
- 훅을 끄는 `KOREAN_CHECK_HOOK=off` 는 사용자가 세션을 시작하기 전에 정한다.
