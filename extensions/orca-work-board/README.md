# Orca 작업보드

오른쪽 패널에서 저장소를 고르면 지금 볼 일과 작업 내역을 펼쳐 보여 줘요. 한 곳만 등록돼 있으면 자동으로 골라요. 등록이 바뀌어 선택을 잃으면 다시 골라야 해요. 메인이 없어도 읽을 수 있는 내역은 보여 줘요. 작업 요청과 승인 실행은 아직 연결하지 않았어요.

## 설치 폴더 만들기

Node 24 이상과 npm이 필요해요. 같은 커밋을 받은 깨끗한 저장소 루트에서 실행해요. `OUT`은 아직 없는 폴더예요.

```bash
npm ci --ignore-scripts
OUT="$(mktemp -d)/work-board"
node scripts/release/build-orca-board.ts "$OUT"
orca plugin validate "$OUT"
orca plugin inspect "$OUT"
orca plugin test "$OUT"
orca plugin check "$OUT"
```

설치할 때는 만들어진 폴더 전체를 써요. 소스 폴더에는 공통 모듈과 작업 프로세스 묶음이 없어요. Orca에서 이 폴더의 권한과 해시를 확인하고 신뢰하는 버전만 승인하세요. 변경을 되돌릴 때는 이전 폴더를 다시 선택해요.

- 패널은 별도 호스트 권한을 요청하지 않아요. 작업 프로세스는 사용자 계정 권한으로 실행돼요. 로컬 Git과 Orca CLI로 등록과 작업 상태를 읽고 GitHub CLI로 PR을 조회해요.
- 개발 저장소와 npm 패키지는 실행할 때 필요하지 않아요. 패널은 선택한 저장소에서 코드를 불러오지 않아요.
- `plugin test`와 `plugin check`는 설치 없이 대역으로 검사해요. 검사 코드도 계정 권한으로 실행되므로 신뢰할 수 있는 폴더에서만 실행하세요.

## 기존 창과 대조하기

| 입력 | 두 창에서 확인할 결과 |
| --- | --- |
| 승인 카드와 같은 단계의 직접 요청 | 지금 볼 것에 한 번만 표시 |
| 담당자가 반장에게 질문 | 본문은 숨기고 해당 담당자에 답 기다림 표시 |
| 담당자가 활동을 재개하거나 머지 차례를 확인 | 해당 작업에 작업 중 표시 |
| PR 검사 실패 뒤 오랫동안 변화 없음 | 막힌 PR 안내 |
| 같은 우선순위의 작업 | 파일에 적힌 순서 유지 |

기존 창은 [표시 규칙](../work-board/references/behavior.md)을 따라요. Orca에서는 처음부터 내역을 펼쳐요. [조회 검사](../../skills/orch/scripts/lib/board-queries/runtime-panel.spec.ts)가 고정 시각과 가짜 저장소로 순서와 활동을 대조해요.
