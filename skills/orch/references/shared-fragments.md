# 저장소 공통 지침 조각

현재 실행 중인 orch 번들의 [fragments 폴더](../fragments/)에서 이름별 Markdown 원본을 읽는다. 원본을 고친 뒤 새 번들을 배포하고, 각 저장소는 번들을 갱신해 사본에 반영한다.

## 표지 붙이기

해당 저장소 메인 세션이 작업 워크트리 루트의 `AGENTS.md` 에 조각마다 시작·끝 표지를 한 줄씩 붙인다. 들여쓰기 없이 적고, 이름은 원본 파일에서 `.md` 를 뺀 값으로 쓴다. 이름은 영문 소문자로 시작하며 소문자, 숫자, 하이픈을 쓸 수 있다.

```markdown
## Code Review Rules

<!-- orch-fragment: code-review begin -->
<!-- orch-fragment: code-review end -->

### 특히 볼 것

저장소에서 추가로 확인할 내용을 적는다.
```

코드 리뷰 지침의 등급과 보고 형식은 [code-review 원본](../fragments/code-review.md)이 소유한다. 저장소별 지침은 표지 밖에 둔다. 문서에 표지 예시를 넣을 때는 코드 블록을 여닫는 줄을 함께 적는다. 검사기는 그 안의 표지를 건너뛴다.

## 사본 확인과 반영

1. 작업 워크트리에서 `orch fragments sync` 로 조각별 차이를 확인한다. 다른 워크트리를 지정할 때는 `--repo DIR` 을 쓴다.
2. `orch fragments sync --apply` 로 차이가 있는 표지 사이를 반영한다. 표지 밖 내용과 기존 줄바꿈, 파일 권한을 보존한다.
3. `orch doctor` 에서 `FRAGMENT-OK` 를 확인하고 해당 저장소 PR 을 연다.

동기화 명령은 조각별로 `FRAGMENT-PREVIEW`, `FRAGMENT-APPLIED`, `FRAGMENT-OK` 를 표시한다. 등록한 조각이 없으면 `FRAGMENT-SKIP` 을 표시한다. 반영할 차이가 있는 경우에만 파일을 쓴다.

doctor 는 파일을 읽어 `FRAGMENT-OK` 또는 `FRAGMENT-STALE` 과 시작 표지 위치를 표시한다. 낡은 조각에는 미리보기 명령도 함께 표시한다. 등록한 조각이 없으면 조각 상태 줄을 생략한다. 조각 상태는 doctor 종료 코드에 영향을 주지 않는다.

잘못된 표지, 짝 누락, 중첩, 같은 이름의 중복, 원본 읽기 실패는 `FRAGMENT-INVALID` 로 표시한다. 동기화 명령은 이때 파일을 그대로 두고 종료 코드 `2` 를 반환한다. 표시된 위치의 표지나 원본을 고친 뒤 다시 실행한다.

## `orch spec sync-common` 과의 관계

`orch spec sync-common` 은 공통 worker 지시서의 목록 항목을 찾아 자리표시자와 `keep` 예외를 해석한다. 문서 조각은 시작·끝 표지로 범위를 정해 표와 여러 문단을 함께 교체한다. 저장소별 문구는 표지 밖에 두면 그대로 보존된다. 두 명령은 각자 비교 규칙을 갖고 파일을 원자적으로 교체하는 함수는 함께 쓴다.
