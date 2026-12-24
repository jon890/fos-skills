# CHANGELOG: presentation

스킬 버전은 `SKILL.md` frontmatter 의 `metadata.version` 이다. 고침은 여기에 적지 않아 그 patch 가 첫 절보다 높을 수 있다.
올리는 기준과 쓰는 형식은 fos-skills 저장소 `docs/contributing.md` 의 "버전과 변경 이력" 을 따른다.

## 0.3.0 (2026-11-27)

- 외부 공개 전 버전 체계에 맞춰 번호를 0.x로 바꿨어요.

## 2.0.0 (2026-11-06)

- 호환성: 검사 스크립트를 `check-deck.py` 에서 Node 24 의 `check-deck.ts` 로 바꿨다. `node "$SKILL_DIR/scripts/check-deck.ts"` 로 부른다
- 옵션, 출력, 종료 코드는 그대로다. 전역 금지어는 korean-check 검사기를 자식 프로세스로 불러 읽는다. 이 스킬을 쓰려면 Node 24 이상이 필요하다
