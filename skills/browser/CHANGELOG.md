# CHANGELOG: browser
스킬 버전은 `SKILL.md` frontmatter 의 `metadata.version` 이다. 고침은 여기에 적지 않아 그 patch 가 첫 절보다 높을 수 있다.
올리는 기준과 쓰는 형식은 fos-skills 저장소 `docs/contributing.md` 의 "버전과 변경 이력" 을 따른다.

## 0.7.0 (2026-12-17)

- 버튼만 누르면 기존 세션으로 넘어가는 로그인 화면은 묻지 않고 눌러요.
- 아이디, 비밀번호, OTP 를 직접 넣어야 할 때만 사용자에게 넘겨요.

## 0.6.0 (2026-12-14)

- 호환성: browser-driver 가 예전 설정 위치 `~/.claude/browser.config.json` 을 더 이상 읽지 않는다. 그 파일만 있으면 옮기는 명령을 stderr 경고로 낸다
- 설치 캐시 밖에서 설정 후보가 없거나 여럿이면 `config-path` 가 빈 줄을 내고 설정 없이 자동 감지로 돈다. 설정이 필요하면 `BROWSER_CONFIG` 로 지정한다

## 0.5.0 (2026-12-01)

- 브라우저 드라이버로 파일 선택 칸을 채우거나 화면에 로컬 파일을 끌어다 놓을 수 있어요.

## 0.4.0 (2026-11-27)

- 외부 공개 전 버전 체계에 맞춰 번호를 0.x로 바꿨어요.

## 3.0.0 (2026-11-12)

- 호환성: 옛 `tools/browser-driver/browser_driver.py` 를 지웠다. 옛 링크를 쓰던 사람은 아래 명령으로 다시 건다
- 새 링크: `ln -sfn …/skills/browser/browser-driver/browser_driver.ts ~/.claude/scripts/browser-driver`
