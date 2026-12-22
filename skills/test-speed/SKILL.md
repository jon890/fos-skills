---
name: test-speed
description: |
  느린 테스트 파일을 찾아 원인을 분류하고, 제품 동작과 확인 범위를 지키면서 테스트를 가볍게 한 뒤 확인 기준으로 검증한다.
  "테스트가 느려", "느린 테스트 줄여 줘", "테스트 시간 줄이기", "test-speed-slow 항목 처리", "테스트 경량화",
  "CI 가 오래 걸려", "느린 spec 파일 고쳐 줘", "test-speed" 같은 요청이나, 보드에 느린 테스트 항목이 올라왔을 때 이 스킬을 쓴다.
  node 실행기, Gradle, Playwright 저장소에서 같은 절차로 쓴다.
  테스트 시간 기록과 보드 알림은 orch 가, CI 구성(shard 수, 러너) 변경은 이 스킬 밖이다.
metadata:
  version: "0.4.1"
---
# test-speed

**목표: 느린 테스트 파일마다 원인과 고친 방법이 남고, 제품 동작과 하위 명령별 진입 경로 확인을 지킨 채 테스트 시간이 줄어든 PR 이 열린다.**

- 시간보다 확인 범위가 먼저다. 빨라졌어도 확인하던 동작을 잃었으면 실패다.
- 기록은 `orch test-times top` 과 `orch test-times check` 로만 읽는다. 기록 파일을 직접 열지 않는다. 꼴이 바뀌어도 이 스킬이 깨지지 않게 하려는 것이다.
- 고치는 범위는 테스트 쪽(준비 작업 공유, 대역)과 제품 코드의 판단 함수 꺼내기까지다. 제품 동작은 바꾸지 않는다.

## 워크플로우 개요

| 단계 | 이름 | 통과 조건 | reference |
| --- | --- | --- | --- |
| 1 | 찾기 | 대상 파일 목록과 파일마다 최근 시간이 있다 | [`tools.md`](references/tools.md) |
| 2 | 분류 | 파일마다 원인 분류 하나 이상과 근거(코드 줄이나 실측)가 있다 | [`causes.md`](references/causes.md) |
| 3 | 고치기 | 고친 파일마다 테스트가 통과하고, 고치기 전과 뒤의 시간을 같은 조건으로 쟀다 | [`causes.md`](references/causes.md) |
| 4 | 확인 | 확인 기준 세 가지를 채웠고 PR 본문에 빼거나 줄인 확인 항목 목록이 있다 | [`checks.md`](references/checks.md) |

## 1. 찾기

orch 를 쓰는 저장소면 기록에서 읽는다.

```bash
orch test-times top --limit 10
orch test-times check
```

`top` 은 줄마다 `<초>s <이름> (<기록 수>회)` 를 낸다. `check` 는 기준을 넘은 것을 `TEST-TIMES-SLOW` 줄로 내고, 넘은 것이 없으면 `TEST-TIMES-OK`, 기록이 모자라 판단을 미룰 때는 `TEST-TIMES-PENDING` 을 낸다.
보드 항목 `test-speed-slow` 에서 왔으면 그 항목의 파일 목록을 대상으로 삼는다.
기록이 없거나(`TEST-TIMES-NONE`) orch 가 없는 저장소면 [`tools.md`](references/tools.md) 의 도구별 절에 나온 방법으로 결과 파일에서 시간을 얻는다.

한 번에 너무 많이 잡지 않는다. 원인이 같은 파일끼리 묶어 PR 하나에 담는다.

## 2. 분류

파일마다 [`causes.md`](references/causes.md) 의 원인 분류 표에서 해당하는 분류를 고르고, 그 표의 "알아보는 방법" 으로 근거를 남긴다.
근거 없이 짐작으로 고르지 않는다. 짐작으로 고친 곳이 실제 병목이 아니면 시간은 그대로고 확인 범위만 줄어든다.

결과는 아래 꼴로 남긴다. PR 본문에 그대로 옮긴다.

```text
<파일> <고치기 전 시간>s
- 분류: <원인 분류>
- 근거: <코드 줄이나 실측>
- 고치는 방법: <방법>
```

## 3. 고치기

분류별 고치는 방법은 [`causes.md`](references/causes.md) 를 따른다.
고친 뒤 전후 시간은 [`scripts/bench.ts`](scripts/bench.ts) 로 잰다. 고친 파일을 돌리는 테스트 명령을 `--` 뒤에 넘긴다.

```bash
node <이 스킬 폴더>/scripts/bench.ts --base origin/main --runs 3 -- node scripts/run-tests.ts <고친 파일>
```

- 기준 커밋의 전체 복사본을 임시 폴더에 git 저장소로 만들고 node_modules 를 링크한다. 부분 복사본은 import 가 깨지고, git 저장소가 아닌 복사본은 `check-subcommand-tests` 가 잘못된 기준을 낸다.
- `orch slot heavy` 를 쥔 채 before 와 after 를 번갈아 돌리고 시간, 부하, 통과 수를 표로 낸다. 부하가 흔들려도 두 쪽이 같은 시간대에 섞여 돌아 비교할 수 있다.
- 표와 쪽마다 가장 작은 값, 가운데 값 줄을 PR 본문에 옮긴다. 통과 칸은 테스트 수다. 통과 수가 두 쪽에서 다르면 시간보다 먼저 그 까닭을 본다.
- 테스트를 지우거나 옮겨 확인 범위가 줄었는지 줄 단위로 잴 때는 [`scripts/v8-coverage.ts`](scripts/v8-coverage.ts) 를 쓴다. 자식 프로세스의 기록까지 합친다. 사용법은 [`tools.md`](references/tools.md) 의 "자식 프로세스까지 모은 줄 커버리지" 절에 있다.
- orch 가 없는 저장소는 `--no-slot` 을 준다. 4단계의 전후 비교도 같은 스크립트에 `-- node scripts/test-runner/check-subcommand-tests.ts` 를 넘겨 기준 복사본에서 돌릴 수 있다. 실행마다 출력이 마지막 줄 `로그:` 폴더의 `<순서>-<쪽>.log` 에 남으니, `diff <폴더>/1-before.log <폴더>/2-after.log` 로 `ZERO` 줄을 비교한다.

## 4. 확인

[`checks.md`](references/checks.md) 의 확인 기준 세 가지를 채운다.
fos-skills 저장소면 하위 명령별 진입 경로 확인을 아래 명령으로 고치기 전과 뒤에 돌려 `ZERO` 줄이 늘지 않았는지 본다.

```bash
node scripts/test-runner/check-subcommand-tests.ts
```

다른 저장소는 [`tools.md`](references/tools.md) 의 도구별 절에 있는 직접 세는 법을 따른다.
