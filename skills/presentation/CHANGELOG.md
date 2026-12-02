# CHANGELOG: presentation

버전은 `SKILL.md` frontmatter 의 `metadata.version` 과 같은 값을 쓴다.
올리는 기준과 쓰는 형식은 fos-skills 저장소 `docs/contributing.md` 의 "버전과 변경 이력" 을 따른다.

## 0.3.1 (2026-12-02)

- 머지 직전 판정 단계의 이름을 "머지 전 검사"로 바꾸고 문서와 출력 문구를 맞춘다.

## 0.3.0 (2026-11-27)

- 외부 공개 전 버전 체계에 맞춰 번호를 0.x로 바꿨어요.

## 2.0.8 (2026-11-26)

- 덱의 세로 넘침을 확인할 때 플러그인 래퍼를 먼저 쓰고, 옮기기 전 드라이버 경로는 찾지 않는다.

## 2.0.7 (2026-11-26)

- `--browser` 가 드라이버를 찾는 순서를 문서에 맞게 적었다. `skills/browser/browser-driver` 가 먼저이고 `tools/browser-driver` 는 팀 저장소의 옛 자리다.

## 2.0.6 (2026-11-12)

- 덱 편집 문서와 슬라이드 규칙의 절 제목을 할 일을 말하는 이름으로 바꾸고 사고 기록을 지웠다.

## 2.0.5 (2026-11-09)

- check-deck 테스트가 korean-check 를 스크립트와 같은 순서(형제 폴더, 없으면 내보내기 전용 원본)로 찾아 팀 배치에서도 통과한다.

## 2.0.4 (2026-11-09)

- README 준비 항목에서 korean-check 검사기가 `python3` 로 돈다는 낡은 안내를 지운다. 검사기는 node 로 돈다

## 2.0.3 (2026-11-09)

- `--browser` 가 브라우저 드라이버를 `skills/browser/browser-driver/`(팀 사본은 `tools/browser-driver/`)에서도 찾는다

## 2.0.2 (2026-11-06)

- 심볼릭 링크로 부른 진입도 import.meta.main 이 없는 Node 24.0·24.1 에서 일을 하도록 직접 실행 판정을 실체 경로로 비교한다

## 2.0.1 (2026-11-06)

- 전역 금지어 검사가 korean-check 의 `korean-style-check.py` 대신 `korean-style-check.ts` 를 node 로 부른다

## 2.0.0 (2026-11-06)

- 호환성: 검사 스크립트를 `check-deck.py` 에서 Node 24 의 `check-deck.ts` 로 바꿨다. `node "$SKILL_DIR/scripts/check-deck.ts"` 로 부른다
- 옵션, 출력, 종료 코드는 그대로다. 전역 금지어는 korean-check 검사기를 자식 프로세스로 불러 읽는다. 이 스킬을 쓰려면 Node 24 이상이 필요하다

## 1.x

- 혼자 읽는 HTML 보고서는 `report` 스킬이 설치돼 있으면 그쪽이 맡는다는 경계를 description 과 README 에 더했다
- 목표 줄을 더하고 관측 문장, 개수 표기, 끝의 참조 표를 지웠다
- 문서 감사 스킬 참조를 새 이름 `docs-audit` 로 맞췄어요.
- 검사 명령을 번들 경로로 불러 덱이 있는 디렉터리에서도 돈다
- 새 스킬 배치에서 한국어 검사기와 브라우저 도구를 찾아요.
- 문서 표현만 고쳤다. 동작은 바뀌지 않았다
- 개인 로컬에서 fos-skills 플러그인으로 올렸다. 설치하면 `presentation` 스킬이 뜬다
- 스킬 안의 절대경로 다섯을 번들 상대경로로 바꿨다
