# docs-audit 오버레이: fos-skills

docs-audit 가 이 저장소에서 읽는 값이다. 감사 절차는 docs-audit 의 `SKILL.md` 가, 문서마다 따를 원본은 [docs-refresh 의 `references/sources.md`](skills/docs-refresh/references/sources.md) 가 소유한다.
ADR 폴더와 색인 생성은 [`plan-overlay.md`](plan-overlay.md) 가 갖는다.

## 문서 경계

설명 문서를 감사할 때의 범위다. 사용자가 범위를 정하면 그쪽을 따른다.

- 루트 `README.md`
- `docs/flow.md`, `docs/features/*/*/flow.md`, `docs/contributing.md`, `docs/code-architecture.md`, `docs/data-schema.md`
- `skills/*/README.md`
- `extensions/work-board/README.md`

스킬의 `SKILL.md` 와 `references/` 는 하네스 지침이라 `harness-cleanup` 이 맡는다. 이 범위에 넣지 않는다.
`docs/features/` 의 나머지 문서와 `docs/adr/` 는 기능 문서와 결정 기록이다. 설명 문서 감사에서는 링크 대상으로만 읽는다. 만들지 않은 결정을 찾을 때는 `docs/features/*/*/spec.md` 와 `docs/adr/` 를 범위로 잡는다.

## 검증 명령

```bash
# cwd: 저장소 루트
node .claude/skills/docs-refresh/scripts/check-drift.ts
node scripts/run-tests.ts scripts/release scripts/repo-checks
```

`check-drift.ts` 는 어긋남이 있으면 종료 코드 1 이다. 고친 뒤에는 0 이어야 한다.
`scripts/release` 는 스킬 README 형식을, `scripts/repo-checks` 는 매니페스트 일치를 본다.

## 코드 대조 grep

README 를 마지막으로 고친 뒤 커밋이 들어온 스킬을 git 이력으로 고른다. 고침은 CHANGELOG 에 없으므로 CHANGELOG 로 고르지 않는다. 그 스킬 README 를 먼저 의미 검사한다.
테스트, 변경 기록, 봇의 버전 커밋은 세지 않는다. 바뀐 내용은 출력의 커밋 뒤 이력(`git log <커밋>..HEAD -- <스킬 폴더>`)에서 본다.

```bash
# cwd: 저장소 루트
for d in skills/*/; do
  since="$(git log -1 --format=%H -- "${d}README.md")"
  [ -n "$since" ] || { echo "${d}README.md 없음"; continue; }
  n="$(git log --no-merges --format=%h --invert-grep --grep='^chore(plugin): ' --grep='^chore(skills): ' "$since..HEAD" -- "$d" \
    ":(exclude)${d}README.md" ":(exclude)${d}CHANGELOG.md" ":(exclude)${d}changes/" ":(exclude)${d}tests/" ":(exclude,glob)${d}**/*.spec.ts" | wc -l)"
  [ "$n" -eq 0 ] || echo "${d}README.md 커밋 ${n}개 ${since}"
done
```

문서가 적은 명령과 스크립트 이름이 실제로 있는지 본다.

```bash
# cwd: 저장소 루트
grep -rhoE 'node [a-zA-Z./_-]+\.ts' README.md docs/features/*/*/flow.md docs/code-architecture.md docs/data-schema.md | sort -u | awk '{print $2}' | while read -r f; do [ -e "$f" ] || echo "없음 $f"; done
```
