# CHANGELOG: browser
버전은 `SKILL.md` frontmatter 의 `metadata.version` 과 같은 값을 쓴다.
올리는 기준과 쓰는 형식은 fos-skills 저장소 `docs/contributing.md` 의 "버전과 변경 이력" 을 따른다.

## 0.7.1 (2026-12-18)

- ego 가 반환값 뒤에 붙이는 공간 상태 줄을 값에서 떼어 표준 오류로 보내요.

## 0.7.0 (2026-12-17)

- 버튼만 누르면 기존 세션으로 넘어가는 로그인 화면은 묻지 않고 눌러요.
- 아이디, 비밀번호, OTP 를 직접 넣어야 할 때만 사용자에게 넘겨요.

## 0.6.2 (2026-12-17)

- ego 가 결과 뒤에 진단 줄을 출력해도 `reset` 은 닫은 탭을 알리고 `js` 는 실행 결과를 반환해요.

## 0.6.1 (2026-12-15)

- browser-driver 테스트가 드라이버를 main 함수로 부르고 백엔드를 메모리 가짜로 대신해 자식 프로세스를 띄우지 않는다. 드라이버 동작과 출력은 그대로다

## 0.6.0 (2026-12-14)

- 호환성: browser-driver 가 예전 설정 위치 `~/.claude/browser.config.json` 을 더 이상 읽지 않는다. 그 파일만 있으면 옮기는 명령을 stderr 경고로 낸다
- 설치 캐시 밖에서 설정 후보가 없거나 여럿이면 `config-path` 가 빈 줄을 내고 설정 없이 자동 감지로 돈다. 설정이 필요하면 `BROWSER_CONFIG` 로 지정한다

## 0.5.7 (2026-12-07)

- browser-driver README 의 테스트 실행 안내를 저장소 배치와 상관없는 문장으로 고친다.
- 미리보기 설정 경로 테스트가 스킬을 한 폴더에 모은 배치에서도 content-preview 를 찾아 건너뛰지 않게 한다.

## 0.5.6 (2026-12-07)

- README 의 스킬 선택 표와 pylike.ts 머리 주석에서 개인 스킬 이름을 뺀다.

## 0.5.5 (2026-12-07)

- agent-browser 백엔드를 더 이상 관리하지 않는다고 표시한다. 고르면 stderr 에 경고를 내고, doctor 와 README 와 설정 예시에 같은 표시를 붙이고 ego lite 를 권한다.

## 0.5.4 (2026-12-07)

- HTML 보고서와의 경계 문장에서 개인 스킬 이름을 뺀다.

## 0.5.3 (2026-12-07)

- README 의 낫표와 가운뎃점을 따옴표와 쉼표로 고쳤다

## 0.5.2 (2026-12-04)

- 사용 중인 플러그인과 링크 설치 환경에서 브라우저 드라이버를 찾는 방법을 안내한다.

## 0.5.1 (2026-12-04)

- 드라이버 명령과 백엔드별 제약을 어디서 확인하는지 정리했어요.
- 백엔드를 추가할 때 쓰는 옵션과 대기 함수 이름을 바로잡았어요.

## 0.5.0 (2026-12-01)

- 브라우저 드라이버로 파일 선택 칸을 채우거나 화면에 로컬 파일을 끌어다 놓을 수 있어요.

## 0.4.0 (2026-11-27)

- 외부 공개 전 버전 체계에 맞춰 번호를 0.x로 바꿨어요.

## 3.0.6 (2026-11-26)

- 플러그인 래퍼를 드라이버 본체보다 먼저 쓰고, 이전 배치의 설정 경로 탐색을 제거한다. 사내 시스템 전용 스킬이 있으면 먼저 쓴다.

## 3.0.5 (2026-11-26)

- 드라이버를 찾는 순서에서 PATH 의 `browser-driver` 를 빼고 플러그인의 `bin/browser-driver` 를 스킬 폴더 기준 경로로 찾는다. Codex 처럼 플러그인 `bin/` 을 PATH 에 올리지 않는 도구에서도 같은 순서로 찾는다.
- 본문과 `browser-driver/README.md` 의 예시가 드라이버를 `"$SKILL_DIR/browser-driver/browser_driver.ts"` 에서 부르고 `"$B"` 를 따옴표로 감싼다. 설치 경로에 공백이 있어도 명령이 둘로 갈라지지 않는다.
- 하위 에이전트에게 넘기는 지시 문구가 드라이버의 절대 경로(`DRIVER_PATH`)를 채워 넘긴다. 맡는 쪽이 스킬 폴더를 몰라도 드라이버를 부른다.

## 3.0.4 (2026-11-24)

- Orca 가 스크린숏 파일 경로를 돌려주면 요청한 위치에 그 파일을 복사한다.

## 3.0.3 (2026-11-20)

- 드라이버 링크를 거는 안내가 fos-skills 저장소 `docs/contributing.md` 의 「링크로 설치」 로 옮겨 간 것을 가리켜요

## 3.0.2 (2026-11-17)

- ego 내부 대기가 멈춰도 명령의 대기 시간에 정리 여유를 더한 뒤 실행한 자식 프로세스만 종료한다.
- 실제 프로세스가 시간을 넘겼을 때 실패로 끝나고 다른 자식 프로세스는 남는지 검사한다.

## 3.0.1 (2026-11-13)

- `shot` 에 `--size WxH` 를 더했다. 찍기 전에 뷰포트를 그 크기로 바꾼다. orca 와 ego 백엔드가 지원하고 다른 백엔드는 종료 코드 2 로 거절한다

## 3.0.0 (2026-11-12)

- 호환성: 옛 `tools/browser-driver/browser_driver.py` 를 지웠다. 옛 링크를 쓰던 사람은 아래 명령으로 다시 건다
- 새 링크: `ln -sfn …/skills/browser/browser-driver/browser_driver.ts ~/.claude/scripts/browser-driver`

## 2.x

- description 의 ego-browser 문장에서 본문이 이미 갖는 소유 설명을 빼고 경계만 남겼다.
- browser-driver README 의 옛 링크 설명을 원본 체크아웃과 팀 사본으로 나눠, 팀 사본에는 옛 이름 진입이 없고 install 로 링크를 다시 건다고 적는다.
- browser-driver 테스트의 반복 명령을 함수 호출로 옮겨 준비 비용을 줄인다. 백엔드와 옵션·출력·종료 코드의 대표 CLI 대조는 유지한다.
- 호환성: 브라우저 드라이버를 `tools/browser-driver/` 에서 이 스킬의 `browser-driver/` 로 옮기고 Node 24 의 `.ts` 로 바꿨다. 진입은 `browser_driver.ts` 다
- 옵션, stdout, stderr, 종료 코드, 설정 파일 경로 판정은 그대로다. 설치 캐시 판정은 새 자리와 팀 사본 자리를 모두 읽는다
- 옛 `tools/browser-driver/browser_driver.py` 는 옛 링크가 돌도록 node shebang JS 로 남기고 stderr 에 새 명령을 알린다. 다음 major 에 지운다
- `install` 이 링크를 진입 파일로 건다. 전에는 링크가 `driver/admin.py` 를 가리키는 잘못이 있었다
- 새 링크는 `ln -sfn …/skills/browser/browser-driver/browser_driver.ts ~/.claude/scripts/browser-driver` 다. Python 은 필요 없고 Node 24 이상이 필요하다

## 1.x

- 브라우저 작업을 browser-driver 로 끝내는 스킬이다. CLI 와 공개 API 를 먼저 보고, 로그인과 되돌리기 어려운 버튼만 사람이 확인한다
- 작업마다 `BROWSER_EGO_SPACE` 로 공간을 열고 실패해도 `reset` 으로 닫으며, 저장소 오버레이를 읽고 새로 안 화면 순서와 함정을 더한다
- 하위 에이전트에 넘길 지시 문구를 `references/delegation.md` 에 두고, 설명에 `ego-browser` 스킬과의 경계를 적었다
