---
name: test-speed
description: |
  느린 테스트 파일을 찾아 원인을 분류하고, 제품 동작과 확인 범위를 지키면서 테스트를 가볍게 한 뒤 확인 기준으로 검증한다.
  "테스트가 느려", "테스트 시간 줄이기", "test-speed-slow 항목 처리", "CI 가 오래 걸려" 같은 요청이나, 보드에 느린 테스트 항목이 올라왔을 때 쓴다.
  node 실행기, Gradle, Playwright 저장소에서 같은 절차로 쓴다.
  테스트 시간 기록과 보드 알림은 orch 가, CI 구성(shard 수, 러너) 변경은 이 스킬 밖이다.
metadata:
  version: "0.4.5"
---
# test-speed

**목표: 느린 테스트 파일마다 원인과 고친 방법이 남고, 제품 동작과 하위 명령별 진입 경로 확인을 지킨 채 테스트 시간이 줄어든 PR 이 열린다.**

- 시간보다 확인 범위가 먼저다. 빨라졌어도 확인하던 동작을 잃었으면 실패다.
- 고치는 범위는 테스트 쪽(준비 작업 공유, 대역)과 제품 코드의 판단 함수 꺼내기까지다. 제품 동작은 바꾸지 않는다.

## 워크플로우 개요

| 단계 | 이름 | 통과 조건 | reference |
| --- | --- | --- | --- |
| 1 | 찾기 | 대상 파일 목록과 파일마다 최근 시간이 있다 | [`tools.md`](references/tools.md) |
| 2 | 분류 | 파일마다 원인 분류 하나 이상과 근거(코드 줄이나 실측)가 있다 | [`causes.md`](references/causes.md) |
| 3 | 고치기 | 고친 파일마다 테스트가 통과하고, 고치기 전과 뒤의 시간을 같은 조건으로 쟀다 | [`causes.md`](references/causes.md) |
| 4 | 확인 | 확인 기준을 모두 채웠고 PR 본문에 빼거나 줄인 확인 항목 목록이 있다 | [`checks.md`](references/checks.md) |

## 1. 찾기

orch 를 쓰는 저장소면 아래 명령으로만 기록을 읽는다. 기록 파일을 직접 열지 않아야 꼴이 바뀌어도 이 스킬이 깨지지 않는다.

```bash
orch test-times top --limit 10   # 줄마다 `<초>s <이름> (<기록 수>회)`
orch test-times check            # 기준을 넘은 것마다 TEST-TIMES-SLOW. 없으면 TEST-TIMES-OK, 기록이 모자라면 TEST-TIMES-PENDING
```

보드 항목 `test-speed-slow` 에서 왔으면 그 항목의 파일 목록을 대상으로 삼는다.
기록이 없거나(`TEST-TIMES-NONE`) orch 가 없는 저장소면 [`tools.md`](references/tools.md) 의 도구별 절을 따른다.
원인이 같은 파일끼리 묶어 PR 하나에 담는다.

## 2. 분류

짐작으로 고친 곳이 실제 병목이 아니면 시간은 그대로고 확인 범위만 줄어든다. 그래서 고치기 전에 아래 꼴로 근거를 남기고 PR 본문에 그대로 옮긴다.

```text
<파일> <고치기 전 시간>s
- 분류: <원인 분류>
- 근거: <코드 줄이나 실측>
- 고치는 방법: <방법>
```

## 3. 고치기

전후 시간은 [`scripts/bench.ts`](scripts/bench.ts) 로 잰다. 기준 커밋의 복사본과 지금 작업 폴더를 번갈아 돌려 부하가 흔들려도 비교할 수 있다. 옵션과 출력은 그 파일의 머리 주석이 소유한다.

```bash
node "$SKILL_DIR/scripts/bench.ts" --base origin/main --runs 3 -- node scripts/run-tests.ts <고친 파일...>   # $SKILL_DIR 은 이 스킬 폴더. orch 가 없으면 --no-slot
```

- 맥이 다른 일로 바쁘면 CPU 시간으로 비교한다. 대기나 폴링을 줄였거나 Gradle 데몬, Docker 처럼 떠 있던 프로세스가 일하면 CPU 시간에 드러나지 않으므로, 맥이 한가할 때 걸린 시간으로 비교한다.
- 결과 표와, 쪽마다 가장 작은 값과 가운데 값 줄을 PR 본문에 옮긴다. 통과 수가 두 쪽에서 다르면 시간보다 먼저 그 까닭을 본다.
- 테스트를 지우거나 옮겨 확인 범위가 줄었는지 줄 단위로 잴 때는 `tools.md` 의 "자식 프로세스까지 모은 줄 커버리지" 를 따른다.

## 4. 확인

[`checks.md`](references/checks.md) 의 확인 기준을 모두 채워야 PR 을 연다.
