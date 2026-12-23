# 저장소 공통 지침 조각

현재 실행 중인 orch 번들의 [fragments 폴더](../fragments/)에서 이름별 Markdown 원본을 읽는다. 원본을 고친 뒤 새 번들을 배포하고, 각 저장소는 번들을 갱신해 사본에 반영한다.

## 표지 붙이기

해당 저장소 메인 세션이 작업 워크트리 루트의 `AGENTS.md` 나 그것이 가리키는 추적 Markdown 에 조각마다 시작·끝 표지를 한 줄씩 붙인다. 들여쓰기 없이 적고, 이름은 원본 파일에서 `.md` 를 뺀 값으로 쓴다. 이름은 영문 소문자로 시작하며 소문자, 숫자, 하이픈을 쓸 수 있다.

```markdown
## Code Review Rules

<!-- orch-fragment: code-review begin -->
<!-- orch-fragment: code-review end -->

### 특히 볼 것

저장소에서 추가로 확인할 내용을 적는다.
```

코드 리뷰 지침의 등급과 보고 형식은 [code-review 원본](../fragments/code-review.md)이 소유한다. 저장소별 지침은 표지 밖에 둔다. 옛 절에 있던 규칙 가운데 조각에 없는 것(건수 표, 판정 줄, 시간 기준 `@codex review` 호출, 그 밖의 저장소 운영 규칙)은 지우거나 표지 밖 다른 절로 옮긴다. sync 와 doctor 는 `AGENTS.md` 와, 표지 글자가 든 추적 Markdown 을 함께 본다. 커밋하지 않고 `git add` 도 하지 않은 새 문서는 `AGENTS.md` 만 본다. 문서에 표지 예시를 넣을 때는 코드 블록을 여닫는 줄을 함께 적는다. 검사기는 그 안의 표지를 건너뛴다.

## 사본 확인과 반영

1. 작업 워크트리에서 `orch fragments sync` 로 차이를 확인한다.
2. `orch fragments sync --apply` 로 표지 사이만 반영한다.
3. `orch doctor` 에서 `FRAGMENT-OK` 를 확인하고 해당 저장소 PR 을 연다.

`FRAGMENT-INVALID` 면 sync 는 아무 파일도 쓰지 않는다. 표시된 위치의 표지나 원본을 고친 뒤 다시 실행한다.

## 공통 worker 규칙과의 관계

공통 worker 규칙은 저장소에 복사하지 않고 띄울 때 스킬에서 바로 합친다(`orch spec common-check --help`). 문서 조각은 저장소가 추적하는 문서에 남는 문단을 시작과 끝 표지로 맞추는 방법이다.
