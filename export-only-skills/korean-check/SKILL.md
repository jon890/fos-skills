---
name: korean-check
metadata:
  version: "0.6.6"
description: |
  한국어로 외부에 내보내는 글을 쓰기 직전에 점검한다. 사용자가 스킬 이름을 말하지 않아도, 아래 글을 등록하려는 순간이면 먼저 연다.
  대상: PR 제목과 본문, PR 리뷰와 댓글, 이슈, 커밋 메시지, 두레이 업무와 댓글과 메신저, 메일, 사내 회신, 위키, 게시글, 아티팩트, 한국어 파일.
  `gh pr create`, `gh pr review`, `gh api ... body`, 두레이 등록 명령을 돌리기 전이 발동 시점이다.
  어휘와 문장 구성, 분량과 구조, 사람이 읽는 글의 내부 용어와 명사 나열의 판정 기준과 검사기를 이 스킬이 소유한다.
  등록 전 렌더링과 승인은 content-preview 가 맡는다.
---

# korean-check

**목표: 한국어 산출물이 나가기 전에 누가 봐도 어색한 말은 검사기로 막고, 나머지는 경고와 의미 점검으로 보고 발견과 확인 범위를 남긴다.**

두 층으로 나뉜다.

| 층 | 무엇 | 판정 수단 | 축의 소유자 |
| --- | --- | --- | --- |
| 검사기 | 매핑 표의 금지어, TILDE, DASH, QUOTE, DOT 은 실패, 문장 구성 일부는 경고 | 종료 코드와 발견 줄 | 두 검사기의 docstring |
| 의미 점검 | 검사기가 판정하지 못하는 것 | 발견 목록과 확인 범위 | `references/review-axes.md` 의 「축」 |

## 읽을 파일

| 판단할 것 | 읽을 파일 |
| --- | --- |
| 어떤 낱말을 쓸지, 문장을 어떻게 맺을지 | `references/korean-style.md` |
| 문서를 쓰거나 검토할 때 고쳐 쓴 예시와 되돌린 표기 | `references/korean-examples.md` |
| 헤더와 표를 쓸지, 밖으로 나가는 글인지 | `references/writing-structure.md` |
| 검사기가 무엇을 건너뛰는지, 훅이 언제 돌지 않는지 | `references/markdown-readability.md` |
| 이 매체에서 어떻게 렌더될지 | [`../content-preview/references/render-traps.md`](../content-preview/references/render-traps.md) |
| 검사기가 잡지 못하는 축과 발견을 처리하는 방법 | [`references/review-axes.md`](references/review-axes.md) |

## 검사기를 돌린다

`$SKILL_DIR` 은 이 `SKILL.md` 가 있는 폴더의 절대 경로이고, `$FILE` 은 검사할 `.md` 파일이다.
**스크립트는 스킬 번들에 있고 cwd 는 어디든 된다.** 상대 경로로 부르면 검사 대상 저장소에서 찾지 못한다.

```bash
# cwd: 아무 곳
node "$SKILL_DIR/scripts/check.ts" "$FILE"
node "$SKILL_DIR/scripts/check.ts" --text "$TITLE"
```

**매핑 표의 금지어, 한 단락의 물결표 오류(TILDE), 제목과 평문의 엠대시(DASH), 본문의 낫표(QUOTE)와 가운뎃점(DOT)은 실패(종료 코드 1)로 막는다.**
낫표와 가운뎃점은 사람이 읽는 글을 AI 가 쓴 것처럼 보이게 한다. 에이전트 지침 문서에서는 경고로 낮춘다. 고쳐 쓰는 방법과 지침 문서의 범위는 `references/korean-style.md` 가 소유한다.
경고 줄은 문맥을 보고 고칠지 판단한다. 맞는 표현이면 그대로 둔다.
종료 코드 규약과 나머지 인자는 `check.ts` 의 머리말이 소유한다.

**만든 방법과 무관하게 파일 경로로 직접 돌린다.**
훅이 어떤 파일을 놓치는지와 검사를 등록과 묶으면 무엇이 일어나는지는
`references/markdown-readability.md` 의 「훅이 잡지 못하는 것」 이 소유한다.

파일이 아닌 것은 `--text` 로 검사한다. 업무와 위키 제목, PR 과 이슈 제목, 커밋 메시지가 그 경로로 들어온다.

**남이 함께 고치는 기존 문서는 이번에 더한 줄만 판정한다.**
파일 전체를 돌리면 손대지 않은 문장의 위반까지 실패로 막힌다.
`--diff` 는 발견을 「이번 변경」 과 「기존 줄」 로 나눠 내고, 종료 코드는 이번 변경 몫만 본다.
cwd 는 검사할 저장소 안이다. `$BASE` 는 비교 기준이고, 브랜치 전체를 보려면 `origin/main` 같은 기준 브랜치를 준다.

```bash
# cwd: 검사할 저장소 안
node "$SKILL_DIR/scripts/check.ts" --diff "$BASE"
node "$SKILL_DIR/scripts/check.ts" --diff "$BASE" -- "$FILE"
```

기존 줄의 발견은 완료 보고에 범위 밖 발견으로 남긴다. 기준을 생략하면 커밋하지 않은 변경만 본다.

**커밋 훅에서는 `--staged` 로 돌린다.**
스테이징한 `.md` 에서 이번에 더한 줄만 판정하고, 금지어마다 매핑 표의 권장 표현을 한 줄씩 붙인다.
작업 트리가 아니라 스테이징된 내용을 읽으므로 커밋될 내용과 검사 내용이 같다. 발견이 없으면 아무것도 내지 않는다.
대상과 출력, 종료 코드는 `check-diff.ts` 의 머리말이 소유한다.

```bash
# cwd: 검사할 저장소 안
node "$SKILL_DIR/scripts/check.ts" --staged
```

저장소 전체 테스트에서 외부 패키지 사본을 제외하는 `.claude/korean-check-exclude.txt` 는 `references/markdown-readability.md` 의 「표기」 가 소유한다.

## 검사기가 잡지 못하는 축을 본다

**검사기의 종료 코드 0 은 본문이 통과했다는 뜻이 아니다.**
축과 발견 형식, 통과 조건은 [`references/review-axes.md`](references/review-axes.md) 가 소유한다.

**긴 문서와 정형 양식은 메인이 축 목록으로 직접 점검한다.**
완료 보고에 확인한 범위와 반영하지 않은 발견을 남긴다.
PR 본문과 Dooray 업무 본문은 짧아도 정형 양식이라 이 층을 건너뛰지 않는다.
이 층을 건너뛰는 것은 짧은 댓글 한 줄뿐이고, 검사기 통과로 끝낸다.
분량 구간의 판정 기준은 `references/writing-structure.md` 가 소유한다.

**별도 검토 역할에 넘기는 것은 아티팩트 페이지를 발행하기 전, 사용자가 요청했을 때, 부르는 스킬이 요구할 때다.**
별도 검토에도 같은 축과 발견 형식을 쓴다.

검사기에 넣을 파일이 없고 제목처럼 한 줄도 아닌 산출물은 이 층만 적용한다.
채팅 답변이 그렇다.

## 훅에 걸기

fos-skills 플러그인은 `hooks/hooks.json` 으로 편집 훅(`korean-style-check.ts --hook`)을 기본으로 건다. 링크 설치에서 거는 방법은 `README.md` 가 소유한다.
훅 모드의 동작은 `references/markdown-readability.md` 가 소유한다.

**훅 알림과 검사기 실패에 붙은 `제안` 줄은 고칠 때 참고한다.**
낫표 제안은 그 줄을 그대로 옮겨 써도 된다. 가운뎃점 제안은 예시라 "와/과" 나 목록이 맞으면 그쪽으로 고친다.

### 등록 명령 훅

등록 명령 훅이 있는 환경에서는 `gh` 나 `dooray` 에 실제로 전달하는 제목과 본문을 검사한다.
본문을 만드는 명령과 등록 명령을 나눠 실행한다. 훅이 읽을 수 있도록 본문 파일을 먼저 만들고 등록할 때 경로를 넘긴다.

nhn-dev 플러그인의 `korean-check-hook` 은 Bash 등록 명령 전후로 제목과 본문을 확인한다.

- 검사에 실패해 등록이 막히면 안내된 줄을 고쳐 다시 실행한다. 오탐이면 사용자에게 알린다.
- 같은 명령에서 본문 파일을 바꾸는 동작을 훅이 해석하지 못해 막히면, 파일을 먼저 쓴 뒤 등록 명령을 따로 실행한다.
- 등록 뒤에 실패 알림을 받으면 본문을 고치고 수정 명령으로 같은 글을 수정한다. 메일, 메신저, PR 리뷰처럼 수정할 수 없는 글은 다시 보내지 말고 사용자에게 알린다.
- 훅을 끄는 `KOREAN_CHECK_HOOK=off` 는 사용자가 세션을 시작하기 전에 설정한다.
