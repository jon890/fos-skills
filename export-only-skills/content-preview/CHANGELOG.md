# CHANGELOG: content-preview

스킬 버전은 `SKILL.md` frontmatter 의 `metadata.version` 이다. 고침은 여기에 적지 않아 그 patch 가 첫 절보다 높을 수 있다.
올리는 기준과 쓰는 형식은 fos-skills 저장소 `docs/contributing.md` 의 "버전과 변경 이력" 을 따른다.

## 0.8.0 (2026-12-26)

- GitHub 미리보기에서도 mermaid 블록을 그림으로 보여줘요. 그리지 못한 블록은 코드와 까닭 한 줄로 보여요.

## 0.7.0 (2026-12-23)

- 호환성: 의미 점검 단계를 없앴어요. 미리보기는 4단계, 등록은 5단계예요.
- 본문 표기는 미리보기 생성기가 검사하고, 직접 돌리는 검사는 제목, 고침 지시, 생성기를 거치지 않는 본문에만 남겼어요.
- 미리보기 생성기가 통과한 본문의 표기 경고도 알려요.
- 표 칸 안의 줄바꿈 기준을 `references/render-traps.md` 에 담았어요.

## 0.6.0 (2026-11-27)

- 두레이 업무와 댓글의 표기 검사와 미리보기에서 업무 링크의 대괄호, 웹 주소, 잘못 연결한 업무를 찾고 고친 예를 보여줘요.

## 0.5.0 (2026-11-27)

- 외부 공개 전 버전 체계에 맞춰 번호를 0.x로 바꿨어요.

## 4.4.0 (2026-11-26)

- 설정 파일의 `previewDriver` 나 `PREVIEW_BROWSER_DRIVER` 를 `system` 으로 두면 browser-driver 를 거치지 않고 시스템 기본 브라우저로 미리보기를 띄운다. 이미 열린 Chrome 계열이나 Safari 탭이 있으면 그 탭을 갱신한다.

## 4.3.0 (2026-11-20)

- orch 코디네이터로 돌 때는 외부 게시 확인을 채팅 대신 보드 승인 대기(`--kind post`)로 받는다고 6단계에 적는다.

## 4.2.0 (2026-11-17)

- Dooray 미리보기의 mermaid 그림을 머리 설정이 없어도 손그림으로 그린다. 그림 머리의 `config` 가 있으면 그쪽이 이긴다.
- 그림마다 머리 `config: look: handDrawn` 과 노드 종류별 `classDef` 를 넣으라는 지침을 render-traps 에 둔다.

## 4.1.0 (2026-11-13)

- 3단계에 고침 지시 문구 검사(`scripts/leak-check.ts`)를 더했다. 「지금 본문 그대로」, 「표를 아래로 바꾼다」 처럼 바뀐 곳만 적은 초안의 표시가 본문에 남으면 등록 전에 걸린 줄을 보인다.

## 4.0.0 (2026-11-06)

- 호환성: 스크립트 다섯(`dooray-preview/generate`, `github-preview/generate`, `preview_output`, `show-preview`, `style-check`)을 Node 24 의 `.ts` 로 바꿨다
- `node "$SKILL_DIR/scripts/show-preview.ts" …` 처럼 이름의 확장자만 바꿔 부른다. 생성기는 `python3` 대신 `node` 로 부른다
- 옵션, 출력, 종료 코드는 그대로다. 이 스킬을 쓰려면 Node 24 이상이 필요하다
- 값이 `-` 로 시작하는 옵션(`--title -x`)을 받는다. 옛 생성기는 사용법 오류로 거부했다
- 옛 `python3 …/generate.py`, `bash …/show-preview.sh`, `bash …/style-check.sh` 호출(허용 규칙과 오버레이 포함)은 새 이름으로 바꿔야 한다
