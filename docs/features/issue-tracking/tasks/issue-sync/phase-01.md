# Phase 01. 이슈 글과 판단의 core 모듈, 저장소 설정 `issues` 절

**Execution profile**: standard

## 목표

파일과 네트워크를 쓰지 않는 이슈 판단을 `core/issue-text.ts` 에 두고, 저장소 설정에 `issues.enabled` 와 `issues.project` 를 더한다.
뒤 phase 의 lib 와 머지 조건이 이 판단을 부른다.

**범위 외**: GitHub 호출과 이슈 기록 파일(phase 02), `orch config set` 의 baseline 기록(phase 02), 머지 조건 표 등록(phase 05).

## 컨텍스트

**요구사항**: REQ2(설정과 저장소 조건), REQ3(제목, 본문, 낱말 검사 위치), REQ6(PR 본문 참조 판단 함수)

**근거 문서**: `docs/features/issue-tracking/spec.md`, `docs/features/issue-tracking/design.md` 의 "만들 수 있는 저장소", "이슈 글", "PR 본문의 이슈 참조", `docs/adr/028-orch-core-layer.md`

- core 층은 파일, 네트워크, 프로세스를 쓰지 않는다. `tests/core-boundary.spec.ts` 가 import 를 검사한다.
- 비공개 낱말 찾기는 `lib/private-words.ts` 의 `textFindings` 라 core 에서 부르지 않는다. core 는 제목과 본문 글을 만들고, 낱말 검사는 lib 가 한다.
- 설정 키 검사표는 `core/config-schema.ts` 의 `KEYS` 와 `core/config.ts` 의 `Section`, `SECTIONS` 다. 절을 더하면 `docs/data-schema.md` 의 "config.json 에 더하는 절" 표에 한 행을 더한다(`tests/config-docs.spec.ts` 가 대조하는 절이 있으면 맞춘다).

## 의도 메모

- 스펙 제목은 frontmatter 가 있으면 `title:` 줄, 없으면 첫 `# ` 줄이다. 기능 스펙(`docs/features/*/spec.md`)은 지시서 양식이 아니라 `lib/spec-frontmatter.ts` 의 zod 스키마를 쓰지 않고 core 에서 `---` 블록의 `title:` 줄만 읽는다.
- 목표 문장은 `## 목표` 절 첫 문단을 `다.`, `.`, `?`, `!` 뒤 빈칸에서 나눈 앞 두 문장이다. 목표 절이 없거나 비면 null 이다.
- 닫는 낱말 판단은 GitHub 의 규칙(낱말, 선택 콜론, 빈칸, 이슈 참조)을 따른다. 대소문자를 가리지 않는다.

## 작업 항목

### 1. `skills/orch/scripts/core/issue-text.ts` 신규

- `specTitle(text): string | null`, `specGoal(text): string | null`(앞 두 문장).
- `issueBody(goal, specUrl, token): string` 은 목표, 빈 줄, `스펙: <링크>`, 빈 줄, `<!-- orch-issue <토큰> -->` 다. `issueToken(body): string | null` 은 표지의 토큰을 읽는다.
- `specUrl(slug, branch, folder)` 은 `https://github.com/<slug>/blob/<branch>/<folder>/spec.md` 다.
- `repoAllowed(facts: { visibility: 'public' | 'private' | 'unknown'; owner: string } , policyOwner: string)` 은 `{ ok: true } | { ok: false; reason; kind: 'temporary' | 'permanent' }` 다. unknown 은 temporary, 비공개 타인 소유는 permanent.
- `leakWhere(lines: string[])`: lib 가 낸 위치를 `ISSUE-LEAK` 줄의 `제목` 또는 `본문 <n>번째 줄` 꼴로 맞추는 도우미.
- `closeDecision(record, seen)` 은 설계 "닫기" 표의 판단이다. 입력은 보드를 정상으로 읽었는지, 항목(있으면 status, merged-pr, feature-final-pr), 기록의 `missing`, `lastStatus`, `mergedPrs`, `finalPr`, 보내는 인계가 있는지다. 출력은 `update`, `wait`, `handed-off`, `close-completed`(PR 목록), `close-not-planned` 중 하나다.
- `prIssueProblems(body, issueUrl, { exempt: boolean })`: 이슈 주소나 같은 저장소의 `#<번호>` 가 없으면(exempt 가 아니면) 빠진 링크 이유, 닫는 낱말(close, closes, closed, fix, fixes, fixed, resolve, resolves, resolved) 뒤에 그 이슈가 오면 닫는 낱말 이유를 낸다. 다른 번호의 `#N` 은 링크로 치지 않는다.
- `issueLine(url)` 은 worker 지시서 줄에 더할 `이슈: <주소>. PR 본문에 이 줄을 그대로 두고 closes, fixes, resolves 같은 닫는 낱말을 쓰지 않는다` 글이다.
- `specIssueLine(text)`: 지시서 머리(첫 `## ` 앞)의 `이슈: <번호 또는 주소>` 값을 읽는다.

### 2. 설정 `issues` 절

- `core/config.ts` 의 `Section`, `SECTIONS` 에 `issues` 를 더한다.
- `core/config-schema.ts` 의 `KEYS` 에 `issues: { enabled: bool 기본 false, project: '<owner>/<번호>' 정규식 문자열 }` 을 더한다.
- `docs/data-schema.md` 의 "config.json 에 더하는 절" 표에 `issues` 행을 더한다.

### 3. `skills/orch/tests/core-issue-text.spec.ts` 신규

테스트마다 한국어 시나리오 이름을 쓴다(예: `test('목표 절이 없는 스펙은 이슈 본문을 만들지 않는다', ...)`).
- 제목과 목표: frontmatter 제목, `# ` 제목, 목표 세 문장 중 앞 두 문장, 목표 절 없음.
- 저장소 조건: 공개, 비공개 내 소유, 비공개 타인 소유(permanent), unknown(temporary).
- 닫기 판단: done, 한 틱만 없음(wait), 두 틱 없음과 인계(handed-off), 두 틱 없음과 `finalPr` 가 `mergedPrs` 에 듦(completed), 그 밖(not-planned), 보드 읽기 실패(아무것도 하지 않음).
- PR 본문: 바른 링크, `#7` 참조, 다른 번호 `#8`, `Closes #7`, `fixes: <주소>`, 링크 없음과 exempt.
- 설정: `issues.enabled` 에 글자를 주면 거절, `issues.project` 꼴 검사.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/core-issue-text.spec.ts skills/orch/tests/core-config-schema.spec.ts skills/orch/tests/config-docs.spec.ts skills/orch/tests/core-boundary.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/issue-text.ts` | 신규 |
| `skills/orch/scripts/core/config.ts` | 수정 (`issues` 절) |
| `skills/orch/scripts/core/config-schema.ts` | 수정 (`issues` 키 검사) |
| `skills/orch/tests/core-issue-text.spec.ts` | 신규 |
| `docs/data-schema.md` | 수정 (`issues` 절 행) |
