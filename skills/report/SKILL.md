---
name: report
description: |
  이미 있는 내용(대화, 파일, 조사 결과, 코드, 문서)을 결론이 먼저 보이는 HTML 보고서 한 파일로 만들어 기본 브라우저로 띄운다.
  "/report", "HTML 로 시각화해서 설명해 줘", "보고서로 만들어 줘", "한눈에 보이게 정리해 줘", "표로 비교해서 보여 줘" 같은 요청이면 형식을 묻지 않고 이 스킬을 쓴다.
  사용자가 "보고서" 라고 말하지 않아도, 밤사이 요약, 조사 결과, 정리 보고를 파일로 건네려는 순간 이 스킬을 쓴다.
  그 보고는 Markdown 파일이 아니라 이 스킬의 HTML 보고서로 만든다(사용자 결정 2026-12-13).
  코디네이터의 상태 보고, 머지 결과, 아침 요약, 결정을 묻기 전 배경도 이 스킬의 HTML 보고서로 만든다.
  청중 앞에서 넘기며 말하는 발표는 `presentation`, 외부에 게시할 글은 `content-preview`, 혼자 읽는 설명과 보고서는 `report` 가 맡는다.
  웹 조사는 하지 않는다. 조사가 필요하면 조사를 먼저 하고 그 결과를 넘긴다.
metadata:
  version: "0.6.3"
---

# report

**목표: 넘겨받은 내용이 결론이 첫 화면에 보이는 HTML 보고서 한 파일이 되어, 검사를 통과한 채 기본 브라우저에 떠 있다.**

**보고서는 처음 읽는 사람이 한 번에 알아듣는 한국어로 쓴다. 읽는 사람이 낱말의 뜻이나 문장 사이의 관계를 짐작하느라 멈추지 않게 하기 위해서다.**

`$SKILL_DIR` 은 하네스가 알려 주는 이 스킬의 base 디렉터리다.

- **넘겨받은 내용만 쓴다.** 웹 검색이나 새 조사를 하지 않는다. 빈 곳은 채우지 않고 「확인하지 못한 것」 에 남긴다. 필요한 조사는 이 스킬 밖에서 먼저 끝낸다.
- **원문을 바꾸지 않는다.** 줄이는 것은 본문뿐이고, 사실, 수치, 날짜, 출처, 「추정」 표시는 그대로 옮긴다.
- 청중 앞에서 넘기며 말하는 발표는 `presentation`, 외부에 게시할 글은 `content-preview`, 혼자 읽는 설명과 보고서는 `report` 가 맡는다.
- 코디네이터가 사용자에게 보이는 보고는 담을 것과 파일 이름을 `orch session --help` 에서, 사용자에게 묻는 배경 보고서는 `orch question --help` 에서 본다.

## 워크플로우 개요

| 단계 | 이름 | 통과 조건 | reference |
| --- | --- | --- | --- |
| 1 | 재료 모으기 | 보고서에 넣을 원문(대화, 파일, 조사 결과)의 범위가 정해졌다 | |
| 2 | 구성 고르기 | 세 구성 가운데 하나를 골랐고 고른 이유가 한 줄로 있다 | [`layouts.md`](references/layouts.md) |
| 3 | 틀에 채우기 | `$OUT` 에 틀을 복사해 한국어 작성 규칙에 맞게 내용을 채웠다 | [`template.html`](assets/template.html), [`layouts.md`](references/layouts.md) |
| 4 | 검사 | 구조·표기 검사를 통과했고, korean-check 의 의미 점검 통과 조건을 충족했다 | [`review-axes.md`](../../export-only-skills/korean-check/references/review-axes.md) |
| 5 | 띄우고 알리기 | 보고서를 띄웠고 응답에 경로, 구성, 검사 결과와 의미 점검 범위가 있다 | |

## 1. 재료 모으기

사용자가 가리킨 파일, 대화, 코드와 문서가 원문이다. 가리킨 것이 없으면 이번 대화에서 바로 앞에 나온 설명이나 조사 결과를 원문으로 본다.

## 2. 구성 고르기

[`references/layouts.md`](references/layouts.md) 를 읽고 조사 보고서, 개념 설명, 비교·결정 자료 가운데 하나를 고른다.

## 3. 틀에 채우기

파일 자리를 정한다. git 저장소 안이면 `<저장소>/.orch/previews/`, 밖이면 세션 임시 폴더다. orch 를 쓰는 저장소에서는 `orch cleanup handoff` 가 며칠 지난 보고서를 휴지통 폴더로 옮긴다.
`$SLUG` 는 주제를 나타내는 영문 소문자, 숫자와 `-` 로 된 이름이다(예: `cache-ttl-policy`).
`$REPORT_TMP` 는 하네스가 시스템 프롬프트로 알려 준 세션 임시 폴더(scratchpad)다. 알려 준 것이 없으면 비워 둔다.

```bash
SLUG="cache-ttl-policy"
REPORT_TMP=""
if ROOT=$(git rev-parse --show-toplevel 2>/dev/null); then DIR="$ROOT/.orch/previews"; else DIR="${REPORT_TMP:-$TMPDIR}"; fi
mkdir -p "$DIR" && OUT="$DIR/$SLUG.html" && echo "$OUT"
```

**같은 주제를 다시 만들면 같은 슬러그로 덮어쓴다.**

`assets/template.html` 을 `$OUT` 으로 복사하고 예시 내용을 원문으로 바꾼다.
[`references/layouts.md`](references/layouts.md) 의 「한국어로 채우기」 를 읽고 문장, 낱말, 표와 숫자를 다듬는다.

```bash
cp "$SKILL_DIR/assets/template.html" "$OUT"
```

- `<style>` 과 `<script>` 는 고치지 않는다. 모든 보고서가 같은 모양이어야 읽는 사람이 매번 형식을 새로 익히지 않는다.
- 컴포넌트 앞의 `<!-- 컴포넌트: ... -->` 주석이 쓰는 법을 알려 준다. 고른 구성에 없는 컴포넌트는 지운다.
- 단락 길이, 표, 접는 절, 출처 표기는 `references/layouts.md` 의 「모든 구성에 공통인 규칙」 을 따른다.
- 밖의 자원은 기본으로 막는다. 이미지가 꼭 필요하면 `data:` 로 넣는다. 본문의 `https://` 링크는 괜찮다.
- 외부 스타일시트가 필요한 경우 `~/.claude/overlays/report.md` 의 [허용 목록 형식](references/layouts.md#외부-스타일시트)을 따른다.
- `<title>`, 머리의 날짜와 독자, 목차의 절 이름, footer 의 원본을 원문에 맞게 바꾼다.

## 4. 검사

Mermaid 코드 블록이 있으면 구조 검사 전에 그림으로 바꾼다.

```bash
node "$SKILL_DIR/scripts/render-mermaid.ts" "$OUT"
```

`npx` 와 설치된 Chrome 이 필요하다. Chrome 이 기본 위치에 없으면 `REPORT_CHROME_PATH` 에 실행 파일 경로를 지정할 수 있다.
도구가 없거나 그림을 만들지 못하면 해당 코드 블록을 그대로 두고 종료 코드 1 과 이유를 출력한다.
이 경우에도 아래 검사를 계속하고, 5단계에서 코드로 남은 그림과 이유를 알린다.

이어서 구조 검사와 표기 검사를 돌린다.
**검사기의 종료 코드 0 만으로 이 단계를 통과하지 않는다. 아래 의미 점검까지 마쳐야 보고서를 띄운다.**

```bash
node "$SKILL_DIR/scripts/check-report.ts" "$OUT"
node "$SKILL_DIR/scripts/check-report.ts" --korean "$OUT"
```

**구조 검사가 실패하면 출력의 줄과 종류를 보고 고쳐 다시 검사한다. 고쳐 다시 검사하는 것은 두 번까지다.**
그래도 실패하면 깨진 보고서를 띄우지 않는다. 5단계를 건너뛰고 응답에 경로와 남은 위반을 그대로 적는다.

`--korean` 이 종료 코드 1 이면 걸린 낱말을 korean-check 매핑 표의 권장 표현으로 고치고 다시 돈다. 줄 번호는 `--text` 출력의 줄이다.
종료 코드 2 는 korean-check 를 찾지 못한 경우다. 그 스킬이 이 세션에 있으면 base 디렉터리를 `KOREAN_CHECK` 로 주고 다시 돈다.
그래도 없으면 의미 점검을 통과한 경우에만 띄우고 응답에 「표기 검사를 돌리지 못했다」 고 적는다.

**korean-check 스킬의 [`review-axes.md`](../../export-only-skills/korean-check/references/review-axes.md) 를 읽고, 그 문서의 축과 통과 조건으로 의미를 직접 점검한다.**
제목, 요약, 표, 접힌 상세와 출처까지 보고서 전체를 확인한다.
발견 처리와 근거 확인은 그 문서를 따르고, 확인한 범위와 반영하지 않은 발견은 5단계 응답에 남긴다.
해당 문서를 찾지 못했거나 의미 점검의 통과 조건을 충족하지 못하면 띄우지 않고 경로와 남은 이유를 알린다.

## 5. 띄우고 알리기

```bash
if command -v preview-refresh >/dev/null; then preview-refresh "$OUT"; else open "$OUT"; fi
```

이미 띄운 보고서를 고친 뒤에는 새 탭을 만들지 않고 열린 탭을 새로 고친다. `preview-refresh` 는 같은 파일의 열린 탭이 있으면 그 탭을 새로 고치고, 열린 탭이 없을 때만 새로 연다(사용자 결정). 이 명령이 없는 환경에서만 `open` 으로 연다.

띄우기가 실패하면(원격 셸, 화면 없음) 다시 시도하지 않고 경로만 알린다.

응답에는 아래 정보를 쓴다. 의미 점검에서 반영하지 않은 발견이 있으면 그 내용과 이유를 한 줄로 덧붙인다.
그림을 만들지 못한 Mermaid 블록이 있으면 해당 흐름도와 코드로 남긴 이유를 덧붙인다.

```text
보고서: /절대/경로/cache-ttl-policy.html
구성: 비교·결정 자료(선택지 셋을 놓고 고르는 내용이라서)
검사: 구조 통과, 표기 통과, 의미 점검 통과
의미 점검 범위: 제목, 요약, 표, 접힌 상세, 출처
```
