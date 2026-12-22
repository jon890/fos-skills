# 매체별 렌더링 차이

본문을 쓸 때와 미리보기를 판정할 때 읽는다.
같은 문장이 Dooray, GitHub, 위지윅에서 다르게 보이는 지점만 다룬다.

표기와 문장 구성의 판정 기준은
[`../../korean-check/SKILL.md`](../../korean-check/SKILL.md) 가 소유한다.

| 패턴 | 문제 | 대응 |
| --- | --- | --- |
| Dooray 메신저의 업무·위키 `dooray://` 마크다운 링크 | 링크로 렌더되지 않는다 | `https://<tenant>.dooray.com/...` 주소를 그대로 붙인다. `--mode messenger` 로 미리보고, 경고를 오류로 다룰 때는 `--strict` 를 준다 |
| Dooray 메신저의 굵게, 제목, 표, 목록, 코드 블록 | 기호가 그대로 보인다 | 대신 쓸 형식과 확인 범위는 [`messenger-rendering.md`](messenger-rendering.md) 가 소유한다. `--mode messenger` 가 경고한다 |
| Dooray 메신저의 제목 없는 멘션 링크 | 멘션으로 렌더되지 않고 깨진다 | `[@이름](dooray://<tenant>/members/<id> "member")` 꼴로 쓴다. `--mode messenger` 가 제목 없는 꼴을 실패로 막고, 제목이 다른 꼴은 확인되지 않았다고 경고한다 |
| 표 칸 안의 긴 글 | 칸이 옆으로 길어져 읽기 어렵다 | Dooray 업무와 위키, GitHub 에서는 `<br>` 로 줄을 나눈다. [표 칸 안의 줄바꿈](../../korean-check/references/writing-structure.md#표-칸-안의-줄바꿈) 기준을 따른다 |
| 범위 표기의 `~` | 같은 단락의 물결표가 취소선으로 해석될 수 있음 | `부터`, `까지`, `-` 또는 `\~` 사용 |
| quoted heredoc 안의 불필요한 escape | 역슬래시가 본문에 그대로 남음 | 본문 파일을 만들고 `--body-file`로 전달 |
| 위지윅 편집기에 붙여넣기 | `<style>` 태그와 `class` 가 사라짐 | 인라인 `style` 만 쓰고 렌더링된 화면에서 복사 |
| Dooray 본문을 CLI 로 읽어 다시 등록 | `<mark>` 가 백틱 세 개로 내려와 코드 표기로 바뀜 | 다시 등록할 때는 원본 본문 파일을 쓰고, 렌더 판정은 원본 페이지의 DOM 으로 한다 |
| 강조하려고 세 백틱을 감싼 문장 | 코드 블록으로 렌더돼 산문이 코드로 보임 | `<mark>` 를 쓴다 |
| Dooray 본문의 ` ```mermaid ` 블록 | 미리보기는 설정이 없으면 손그림으로 그린다. 두레이 내장 Mermaid 버전은 확인하지 못했다 | 손그림을 지정하려면 블록 첫머리의 두 `---` 줄 사이에 `config:` 를 쓰고 그 아래에 `look: handDrawn` 을 들여쓴다. 노드 색은 `classDef` 로 정의하고 `class` 나 `:::클래스명` 으로 적용한다. 머리에 지정한 모양은 미리보기 기본값보다 우선한다 |
