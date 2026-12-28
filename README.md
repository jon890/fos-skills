# fos-skills

foreman(작업반장)은 개발 일을 여러 에이전트에게 나눠 맡기고 PR 머지와 뒷정리까지 챙겨 줘요. 사람은 요구사항이나 머지 허용 여부처럼 직접 정할 것에만 답하면 돼요.

<img src="docs/images/board.png" width="340" alt="작업 현황 창 맨 위에 승인 대기와 정할 질문이 모여 있고, 그 아래에 열린 PR 과 진행 중인 작업이 접혀 보인다">

예시 데이터로 찍은 [`/board` 작업 현황](extensions/work-board/README.md)이에요.

```text
/fos-skills:foreman 주문 취소 API와 알림 설정 화면을 나눠 맡기고, PR 머지까지 진행해 줘.
```

## 할 수 있는 일

- 서로 다른 작업을 에이전트에게 나눠 맡겨요. 각 에이전트는 별도 Git 워크트리에서 작업해요. [foreman 사용 예시](skills/orch/README.md#사용-예시)
- 새 기능은 요구사항을 확인하고 설계, 구현, 실행 검증, 문서 정리까지 이어 가요. [기능 개발 흐름](docs/features/repo/feature-development/flow.md)
- 사람이 정할 일이 생기면 배경, 선택지, 권장안을 붙여 물어요. 진행 중인 작업과 질문은 `/board` 에 모여요. [작업 현황](extensions/work-board/README.md)
- 허락받은 PR 은 CI 와 리뷰 상태를 확인하고 차례로 머지해요. 머지 뒤에는 작업에 쓴 워크트리와 브랜치를 정리해요. [머지 큐 흐름](docs/features/merge/merge-readiness/flow.md)

## 설치하기

**foreman 으로 에이전트에게 일을 나눠 맡기려면 Orca 앱과 `orca` CLI, GitHub CLI(`gh`) 로그인이 필요해요.** Git 과 Node.js 24 이상도 준비해요. [foreman 준비 안내](skills/orch/README.md#준비)

Orca 는 여러 에이전트 세션을 띄우고 관리하는 앱이에요. [Orca 공식 다운로드](https://orca.dev/download)

Orca 없이도 `spec`, `technical-design`, `plan`, `implementation`, `verify`, `docs-consolidate` 는 현재 세션에서 각각 불러 쓸 수 있어요.

Claude Code 를 설치한 뒤 터미널에서 실행해요.

```bash
claude plugin marketplace add jon890/fos-skills
claude plugin install fos-skills@fos-skills
claude plugin details fos-skills@fos-skills
```

Claude Code 세션을 새로 열고 위 예시처럼 `fos-skills:` 접두사를 붙여 불러요.

## 써 보기 전에

- 위 설치 순서는 macOS 에서 확인했어요. 스킬과 사용 문서는 한국어예요.
- 머지는 저장소의 필수 CI 와 리뷰 조건을 따라요. 처음 쓰는 저장소는 [foreman 준비 안내](skills/orch/README.md#준비)에서 설정을 확인해요.
- 라이선스는 [MIT](LICENSE)예요.

## 흐름

![기능의 스펙·설계를 공유하며 PR 별 계획·구현·검증을 반복하는 개발 흐름](docs/images/development-loop.svg)

- `spec`: 무엇을 만들지 사용자와 정하고 확인받아요
- `technical-design`: 어느 모듈이 무엇을 맡을지 정해요
- `plan`: PR 하나에서 할 작업과 검증 명령을 정해요
- `implementation`: 계획대로 코드를 고치고 테스트해요
- `verify`: 스펙대로 동작하는지 실제로 돌려 확인해요
- `docs-consolidate`: 기능 문서를 맞추고 공통으로 뺄 규칙을 찾아요
- `foreman`(작업반장): 위 단계를 worker 에게 맡기고 PR 머지와 정리까지 이어 가요

단계마다 넘어가는 기준과 문서 배치는 [기능 개발 흐름](docs/features/repo/feature-development/flow.md) 에 있어요.

<details>
<summary>그림의 Mermaid 원본</summary>

```mermaid
flowchart TD
    A["foreman · 요청과 변경 의미 분류"] --> B{"동작·도메인 의미·계약 변경?"}
    B -->|있음| S["spec · 요구와 규칙 확정"]
    S --> T["technical-design · 책임과 적용 위치"]
    T --> P["plan · 작업과 인수 검증 계획"]
    P --> I["implementation · 코드와 문서 반영"]
    B -->|없음| L["작은 수정 · 범위와 확인 방법"]
    L --> I
    I --> V["verify · 실행 검증과 문서 검토"]
    V -->|구현 결함| I
    V -->|결정 누락| S
    V -->|설계 결함| T
    V --> D["docs-consolidate · 정합성과 공통 후보"]
    D -->|필수 수정 누락| I
    D --> PR["PR · 증거 보존과 CI"]
    PR --> R["독립 코드 리뷰 · 사전 검토 또는 PR 자동 리뷰"]
    R -->|수정 필요| I
    R --> G["foreman · 현재 변경의 완료 근거 확인"]
    G --> M["머지와 필요한 배포"]
    M --> Q{"필수 후속 검증이 남았나?"}
    Q -->|있음| E["후속 검증 · 결과 보존"]
    E -->|실패| H["미완료 · 복구 또는 수정 작업"]
    E -->|통과| F["PR 마무리 · 정리"]
    Q -->|없음| F
    F -->|다음 PR| P
    F -->|전체 요구사항 충족| DONE["기능 완료"]

    classDef define fill:#dbeafe,stroke:#60a5fa,color:#172554
    classDef implement fill:#dcfce7,stroke:#4ade80,color:#14532d
    classDef verify fill:#ffedd5,stroke:#fb923c,color:#7c2d12
    classDef docs fill:#ccfbf1,stroke:#2dd4bf,color:#134e4a
    classDef control fill:#ede9fe,stroke:#a78bfa,color:#3b0764
    classDef blocked fill:#fee2e2,stroke:#f87171,color:#7f1d1d
    class S,T,P define
    class I implement
    class V,R,E verify
    class D docs
    class A,B,L,PR,G,M,Q,F,DONE control
    class H blocked
```

그림을 다시 그리는 방법은 [docs/contributing.md 「흐름 그림 다시 그리기」](docs/contributing.md#흐름-그림-다시-그리기) 에 있어요.

</details>

## 스킬 목록

| 스킬 | 언제 쓰나 |
| --- | --- |
| [`spec`](skills/spec/README.md) | 새 기능을 만들거나 동작을 바꾸기 전에 무엇을 만들지 정할 때 |
| [`technical-design`](skills/technical-design/README.md) | 확인한 스펙을 어느 모듈이 어떻게 맡을지 정할 때 |
| [`plan`](skills/plan/README.md) | 설계를 PR 하나의 작업과 검증 명령으로 나눌 때 |
| [`implementation`](skills/implementation/README.md) | 계획대로 구현하고 개발 테스트를 돌릴 때 |
| [`verify`](skills/verify/README.md) | 구현이 스펙대로 동작하는지 실제로 돌려 확인할 때 |
| [`docs-consolidate`](skills/docs-consolidate/README.md) | 검증한 기능의 문서를 맞추고 공통 규칙 후보를 찾을 때 |
| [`foreman`](skills/orch/README.md) | 일을 worker 여럿에게 맡기고 PR 머지와 정리까지 맡길 때 |
| [`pr-review`](skills/pr-review/README.md) | 다른 사람의 PR 에 리뷰를 쓰거나, 내 PR 을 리뷰해 고치거나, 달린 리뷰를 코드에 반영할 때 |
| [`docs-audit`](skills/docs-audit/README.md) | 저장소 문서가 코드와 맞는지 점검할 때 |
| [`harness-cleanup`](skills/harness-cleanup/README.md) | CLAUDE.md 와 스킬 같은 에이전트 지침을 정리할 때 |
| [`machine-cleanup`](skills/machine-cleanup/README.md) | 지정한 컴퓨터의 디스크와 메모리 상태를 확인하고 오래된 파일, 세션, 브랜치를 정리할 때 |
| [`presentation`](skills/presentation/README.md) | 발표 자료를 HTML 슬라이드로 만들 때 |
| [`refactor`](skills/refactor/README.md) | 고칠 구조 후보를 찾거나, 다음 변경 전에 리팩터링이 필요한지 판단할 때 |
| [`report`](skills/report/README.md) | 있는 내용을 한눈에 보이는 HTML 보고서로 정리할 때 |
| [`browser`](skills/browser/README.md) | CLI 나 API 로 안 되는 웹 작업을 브라우저로 끝낼 때 |
| [`content-preview`](export-only-skills/content-preview/README.md) | 외부에 올릴 글을 등록 전에 미리 볼 때 |

## 설치와 갱신

처음 쓰면 [설치하기](#설치하기)의 등록과 설치 명령을 실행해요. 이미 설치했다면 터미널에서 다음 명령을 실행하고 Claude Code 세션을 새로 열어요.

```bash
claude plugin marketplace update fos-skills
claude plugin update fos-skills@fos-skills
```

## 기여

- 의존 설치: `npm ci --ignore-scripts`
- 테스트: `node scripts/run-tests.ts` 와 `claude plugin test .`
- PR 은 draft 없이 main 으로 열고, CI 의 모든 `Tests shard` 와 `Checks` job 이 통과해야 머지해요.

옵션, 저장소 구조, 스킬을 더할 때 고칠 곳, 버전 규칙은 [docs/contributing.md](docs/contributing.md) 에 있어요.
