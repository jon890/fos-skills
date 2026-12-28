// 바뀐 파일이 영향을 주는 테스트를 고른다. run-tests.ts --changed 가 부른다.
//
// 왜 필요한가:
//   worker 가 고칠 때마다 전체 테스트(400개 넘는 파일)를 돌면 맥 하나에서 30분을 넘기도 한다. 바뀐 파일을 직접이나 간접으로 쓰는
//   테스트만 돌고 전체는 CI 와 머지 전 검사에 맡긴다. 근거는 docs/features/repo/test-speed/spec.md 의 REQ7 과 design.md 「골라 돌리기」 다.
//
// 바뀐 파일:
//   `git merge-base HEAD <기준>` 부터 작업 트리까지의 변경(커밋한 것, 안 한 것 모두)과 추적하지 않는 새 파일이다. 이름 바꾸기는 지우기와 더하기로 센다.
//
// 그래프:
//   git 이 추적하거나 무시하지 않는 코드 파일(.ts, .mts, .js, .mjs, .cjs)의 문자열을 모아 「이 파일을 쓰는 파일」 역방향 그래프를 만든다.
//   TypeScript 로 파싱하지 않고 주석을 건너뛰며 문자열만 훑는다. 잘못 읽어 더 고르는 쪽은 괜찮고, 덜 고르는 쪽은 CI 가 받친다.
//   - 문자열 하나: `/` 가 있거나 확장자로 끝나면 경로 후보다. import, export from, import(), new URL(..., import.meta.url) 이 여기 든다.
//     `"scripts"` 같은 낱말 하나는 보지 않는다. 폴더 전체를 끌어와 너무 많이 고르기 때문이다.
//   - 같은 호출 안의 문자열 조각: `join(ROOT, "skills", "orch", "SKILL.md")` 의 조각을 `/` 로 이어 한 번 더 본다.
//   - 템플릿 문자열의 앞 고정 부분: `../scripts/${name}.ts` 는 `../scripts/` 폴더 참조다. 그 폴더 아래 파일이 바뀌면 고른다.
//   후보는 그 파일의 폴더 기준, 저장소 루트 기준 순으로 맞춘다. 둘 다 없고 `/` 가 있는 후보는 같은 패키지(skills/<이름>/ 처럼)
//   안에서 끝이 같은 파일로 맞춘다. `join(SCRIPTS_DIR, "dooray-preview", "generate.ts")` 처럼 앞 조각이 변수인 경우다.
//   앞 조각이 변수라 이름만 남은 `join(SKILL, "SKILL.md")` 은 같은 패키지에 그 이름의 파일이 하나뿐일 때 그 파일로 맞춘다. 여럿이면 가리지 못해 세지 않는다.
//   `join(ORCH, "..", "..", "docs", "x.md")` 처럼 `..` 로 시작하는 조각은 `..` 를 떼고 저장소 루트 기준이나 끝이 같은 하나뿐인 파일로 맞춘다.
//   끝 맞추기와 폴더 참조는 테스트 쪽 파일(tests/ 아래 파일과 어디에 있든 *.spec.ts)에서만 센다. 제품 모듈의 명령 표처럼 스크립트 이름을 늘어놓은 파일을 거치면
//   그 모듈을 import 하는 테스트가 모두 골라진다(2026-12-06 측정: 문서 한 파일 변경에 272개).
//   배포하는 폴더(SHIPPED_DIRS)의 제품 모듈이 저장소 루트 기준으로 적은 문서(.md) 경로는 참조로 세지 않는다. 이 모듈은 설치돼 다른 저장소에서
//   돌고, 거기 적힌 `docs/contributing.md` 는 그 저장소에서 찾을 이름이다. 그 파일의 폴더 기준으로 적은 문서(`../references/x.md`)는 함께
//   배포해 실제로 읽으므로 센다. scripts/ 와 .claude/ 의 도구는 이 저장소 문서를 읽으므로 그대로 센다.
//   폴더 참조는 참조하는 파일의 조상 폴더(`..`, 저장소 루트)는 빼고 센다. 스킬 전체를 끌어오지 않게 하려는 것이다.
//   지운 파일은 아는 경로에 넣어 옛 경로를 가리키던 파일을 지금 트리에서 찾는다.
//
// 고르기:
//   바뀐 파일에서 역방향으로 닿는 *.spec.ts 를 모은다. 테스트는 tests/ 폴더 아래에 있어도, 스크립트 옆에 있어도 된다.
//   문서에서 출발하면 테스트 파일에서 멈춘다. 문서 내용은 그것을 읽는 테스트의 결과만 바꾸고, 그 테스트를 이름이나 폴더로 가리키는 파일에는 영향이 없다.
//   바뀐 파일 자체가 테스트면 넣고, 바뀐 `<이름>.ts` 옆에 `<이름>.spec.ts` 가 있으면 참조가 없어도 넣는다.
//   폴더를 훑거나 실행 중에 명령을 찾는 검사는 STRUCTURAL_CHECKS 에 등록된 경로가 바뀌면 직접 관련 테스트로 고른다.
//   파일이 있는지만 보는 검사는 그 경로를 지웠을 때만 고른다.
//   기록한 입력으로 명령을 돌리는 고정 출력 검사(RECORDED_CHECKS)는 그 명령이 import 하는 파일이 바뀌면 직접 관련 테스트로 고른다.
//   실행 설정(RUNTIME_FILES)이 바뀌었거나 그래프 계산이 실패하면 전체를 고른다. 고르기 실패가 통과로 보이지 않게 하려는 것이다.
//   실행 설정이 바뀌었으면 영역마다 대표 테스트 하나(quickTests)도 고른다. 로컬은 타입 검사, 직접 관련 테스트, 대표 테스트만 돌고
//   나머지는 CI 가 확인한다(스펙 DECISION4). 대표를 고르는 규칙은 areaTests 가 소유한다.
//   tsc 는 바뀐 .ts 파일이 하나라도 있으면 돈다(지운 것 포함). 타입 오류는 import 그래프 밖으로도 번진다.
//   플러그인 테스트(claude plugin test .)는 `.claude-plugin/` 아래나 SKILL.md, *.test.ts 가 바뀌었을 때 돈다(스펙 DECISION21).
//   hooks.json 의 modules 가 가리키는 hooks 모듈이 거슬러 불러오는 파일이 바뀌어도 돈다. 그 파일이 hooks 모듈에서 못 읽는 node: 모듈을
//   새로 불러오면 플러그인 테스트에서만 드러나기 때문이다(PR #1164).
//   전체, 플러그인 테스트, 고른 파일이 구조 검사를 빼고 SELECT_HEAVY_MIN 개 이상이면 무거운 검사 대기열을 거친다(needsHeavy).

import { spawnSync } from "../lib/spawn.ts"
import { existsSync, readFileSync } from "node:fs"
import { posix } from "node:path"
import type { Times } from "./shard-times.ts"

// 바뀌면 영향이 전체에 미치는 실행 설정 파일. 저장소 루트 기준 경로다. tsconfig*.json 은 RUNTIME_PATTERN 이 맡는다.
export const RUNTIME_FILES = [
  "package.json",
  "package-lock.json",
  "scripts/run-tests.ts",
  "scripts/test-runner/run-tests-reporter.ts",
  "scripts/test-runner/no-process-preload.ts",
  "scripts/test-runner/child-process-guard.ts",
  "scripts/test-runner/no-process-allowlist.ts",
  "scripts/test-runner/no-process-allowlist.txt",
  "scripts/test-runner/test-select.ts",
]
const RUNTIME_PATTERN = /^tsconfig[^/]*\.json$/

// orch 스크립트의 규칙을 보는 구조 검사 폴더. 소스를 글자로만 읽어 폴더 전체가 2초 안에 끝나므로(2026-12-23 실측 1.5초) 대기열 기준에서 세지 않는다.
const STRUCTURE_DIR = "skills/orch/tests/structure/"

const DOC_FILE = /\.md$/

// 파일 이름을 직접 참조하지 않는 검사를 바뀐 경로로 고른다. deletedOnly 면 지운 파일의 경로만 본다.
type StructuralCheck = { path: { test: (file: string) => boolean }; tests: string[]; deletedOnly?: boolean }
const STRUCTURAL_CHECKS: StructuralCheck[] = [
  // 저장소의 모든 글 파일을 읽는 검사. 어느 파일이 바뀌어도 깨질 수 있다.
  // 실행 정책은 확장자 없는 실행 파일의 첫 줄, 문서에 적은 옛 호출, 스킬 밖 TypeScript 의 import 까지 본다.
  { path: /./, tests: ["scripts/repo-checks/public-names.spec.ts", "scripts/repo-checks/runtime-policy.spec.ts"] },
  // 테스트와 도우미가 프로세스를 띄우는지 허용 목록과 대조하는 검사. 허용 목록을 읽는 코드와 목록이 바뀌어도 깨질 수 있다.
  {
    path: { test: (file: string) => TEST_FILE.test(file) || TEST_HELPER_FILE.test(file) || file.startsWith("scripts/test-runner/no-process-allowlist") },
    tests: ["scripts/test-runner/check-no-process-tests.spec.ts"],
  },
  // 직접 실행 판정과 STORED 의 쓰임을 코드 전체에서 찾는 검사.
  {
    path: /^(?:skills|export-only-skills|extensions|modules|scripts|githooks|\.claude)\/.+\.(?:ts|js|mjs)$/,
    tests: ["scripts/repo-checks/kit-copies.spec.ts", "scripts/repo-checks/stored-schemas.spec.ts"],
  },
  // 문서 전체의 표기를 보는 검사.
  { path: DOC_FILE, tests: ["export-only-skills/korean-check/tests/check-diff.spec.ts"] },
  // 스킬과 구성 요소의 README, CHANGELOG, 버전, 변경 이력 조각의 형식을 모두 훑는 검사.
  {
    path: /^(?:skills|export-only-skills|extensions)\/[^/]+\/(?:SKILL\.md|CHANGELOG\.md|(?:[^/]+\/)?README\.md|changes\/.+)$/,
    tests: ["scripts/release/check-skill-docs.spec.ts"],
  },
  // 스킬 폴더 목록과 매니페스트를 대조하는 검사. 스킬을 더하거나 지우면 깨질 수 있다.
  { path: /^(?:(?:skills|export-only-skills)\/[^/]+|extensions\/orch-compat)\/SKILL\.md$/, tests: ["scripts/repo-checks/plugin-manifest.spec.ts"] },
  { path: /^skills\/orch\/SKILL\.md$/, tests: ["skills/orch/tests/structure/docs-size.spec.ts"] },
  // 폴더의 훅 진입 파일을 걸어 본다.
  { path: /^githooks\//, tests: ["githooks/install.spec.ts"] },
  // 매니페스트가 가리키는 훅 설정의 명령과 루트 bin/ 의 파일 목록을 읽는다.
  { path: /^skills\/[^/]+\/hooks\/hooks\.json$|^bin\//, tests: ["scripts/repo-checks/plugin-manifest.spec.ts"] },
  { path: /^skills\/orch\/scripts\/core\/.+\.ts$/, tests: ["skills/orch/tests/structure/core-boundary.spec.ts"] },
  // scripts/ 폴더 전체를 훑는 검사. 어느 파일이 바뀌어도 깨질 수 있다.
  {
    path: /^skills\/orch\/scripts\/.+\.ts$/,
    tests: ["board-approval-docs", "board-approval-static", "board-store-boundary", "check-peek", "core-dedup", "docs-contract", "github-port-static"].map((name) => `${STRUCTURE_DIR}${name}.spec.ts`),
  },
  // 생산 코드에서 작업 폴더 글자를 찾는 검사. work-folder.spec.ts 의 ROOTS 와 같다.
  {
    path: /^(?:extensions|modules|scripts|skills|githooks)\/.+\.(?:ts|js|mjs)$/,
    tests: [`${STRUCTURE_DIR}work-folder.spec.ts`],
  },
  // scripts/ 와 함께 hooks/ 도 훑는 검사.
  { path: /^skills\/orch\/hooks\/.+\.ts$/, tests: ["github-port-static", "help-limits"].map((name) => `${STRUCTURE_DIR}${name}.spec.ts`) },
  // 스크립트 옆에 둔 검사 가운데 묶음 폴더나 명령 표의 스크립트를 모두 읽는 것.
  { path: /^skills\/orch\/scripts\/.+\.ts$/, tests: ["bundle", "commands", "spec/spec"].map((name) => `skills/orch/scripts/lib/${name}.spec.ts`) },
  // 같은 폴더를 훑되 테스트는 빼고 읽는 것. 알림 이름, 설정 검사표를 불러오는 곳, 커밋으로 거르는 CI 조회, 자동인지 정하지 않은 GitHub 조회의 이름을 찾는다.
  {
    path: /^skills\/orch\/scripts\/.+(?<!\.spec)\.ts$/,
    tests: ["lib/help/notices", "lib/github/gh-caller", "core/config-schema", "queue/merge-queue"].map((name) => `skills/orch/scripts/${name}.spec.ts`),
  },
  // 확장자 없는 실행 파일은 경로 후보로 세지 않는다.
  { path: /^skills\/orch\/scripts\/lib\/guard\/[^/.]+$/, tests: ["skills/orch/scripts/lib/guard/guard.spec.ts"] },
  // 상태 폴더 경로를 직접 만드는 코드를 찾는 검사.
  { path: /^(?:skills\/orch|extensions|modules|scripts)\/.+\.(?:ts|js|mjs)$/, tests: ["skills/orch/scripts/lib/state-layout.spec.ts"] },
  // 테스트 파일마다 import 를 따라가 홈을 바꾸는 도우미에 닿는지 보는 검사. 어느 테스트도 이 검사를 가리키지 않는다.
  { path: /^(?:skills|extensions|modules|scripts)\/.+\.ts$/, tests: ["skills/orch/tests/helpers/session-home.spec.ts"] },
  // 훅 폴더의 파일이 모두 등록됐는지 보는 검사. 새 훅은 어느 테스트도 가리키지 않는다.
  { path: /^skills\/orch\/hooks\/[^/]+\.ts$/, tests: ["skills/orch/hooks/bash-gate.spec.ts", "skills/orch/hooks/coordinator-hooks.spec.ts"] },
  { path: /^skills\/machine-cleanup\/.+\.md$/, tests: ["skills/machine-cleanup/tests/rm-guard.spec.ts", "skills/machine-cleanup/tests/delete-commands-doc.spec.ts"] },
  { path: /^skills\/machine-cleanup\//, tests: ["skills/machine-cleanup/tests/server-boundary.spec.ts"] },
  { path: /^(?:README\.md|(?:skills|export-only-skills|docs|extensions)\/.+\.md)$/, tests: ["scripts/docs/doc-script-refs.spec.ts"] },
  // 같은 검사가 문서가 가리키는 스크립트가 있는지도 본다. 내용은 읽지 않으므로 고치기만 한 스크립트에는 고르지 않는다.
  { path: /^(?:skills|export-only-skills)\/[^/]+\/(?:scripts|bin)\//, deletedOnly: true, tests: ["scripts/docs/doc-script-refs.spec.ts"] },
  // 문서가 부르는 `orch <묶음> <동작>` 은 명령 표로 푼다. 표의 이름을 바꾸면 문서에 없는 명령이 남는다.
  { path: /^skills\/orch\/scripts\/lib\/commands\.ts$/, tests: ["scripts/docs/doc-script-refs.spec.ts"] },
  // 사람이 읽는 문서의 긴 문단과 긴 표 칸을 막는 검사. 대상은 long-blocks.ts 의 DOCS 와 같다.
  { path: /^(?:docs\/.+\.md|(?:(?:skills|export-only-skills|extensions)\/(?:.+\/)?)?README\.md)$/, tests: ["scripts/repo-checks/long-blocks.spec.ts"] },
  // 스킬 문서와 그 문서가 연결한 표기 규칙 문서의 링크를 따라간다.
  { path: /^(?:skills\/report|export-only-skills\/korean-check\/references)\/.+\.md$/, tests: ["skills/report/tests/skill-doc.spec.ts"] },
  // 스킬 이름을 변수로 이어 두 스킬의 문서 테스트를 읽는다.
  { path: /^skills\/(?:browser|report)\/tests\/skill-doc\.spec\.ts$/, tests: ["skills/harness-cleanup/tests/find-test-requirements.spec.ts"] },
  // 옛 스크립트 경로를 저장소 전체에서 찾는 검사.
  { path: /\.(?:md|ts|js|json|py|sh|ya?ml)$/, tests: ["skills/orch/tests/structure/script-folders.spec.ts"] },
  // 지시서 틀과, 틀이 가리키는 다른 스킬의 문서를 읽는다.
  { path: /^skills\/[^/]+\/(?:references|templates)\/.+\.md$/, tests: ["skills/orch/tests/structure/docs-contract.spec.ts"] },
  { path: /^skills\/orch\/scripts\/loop\//, tests: ["skills/orch/tests/structure/loop-steps.spec.ts"] },
  // 공통 지시서의 명령을 진입점에서 이름으로 부르고 실제 도움말과 사용법 오류를 본다(template-script-path.spec.ts).
  {
    path: /^skills\/orch\/scripts\/(?:queue\/(?:gate|reserve-migration)|worker\/worker-ask|feedback\/feedback-candidates|study\/study-candidates|knowledge\/knowledge-candidates|config\/orch-config|lib\/help\/(?:queue|records|knowledge|worker|config|index|format|next))\.ts$/,
    tests: ["skills/orch/scripts/lib/spec/template-script-path.spec.ts"],
  },
  // 쓰기 명령을 진입점에서 부르는 메인 Run 검사(main-guard.spec.ts).
  {
    path: /^skills\/orch\/scripts\/(?:request\/orch-request|worker\/(?:launch-worker|make-worktree|send-to-worker|continue-worker|resume-worker|adopt-sessions)|queue\/(?:merge-with-finish|merge_queue|queue-stop|finish-pr|notify-conflicts|reserve-migration)|cleanup\/(?:cleanup-sweep|remove-worktree|handoff-cleanup)|board\/board-(?:edit|sync|follow|release|approval))\.ts$/,
    tests: ["skills/orch/scripts/lib/coordinator/main-guard.spec.ts"],
  },
  // 진입점의 startScript 또는 공용 테스트 도우미에서 스크립트를 불러 실행한다.
  {
    path: /^skills\/orch\/scripts\/board\/board-edit\.ts$/,
    tests: [
      "skills/orch/scripts/board/board-edit-next.spec.ts",
      "skills/orch/scripts/board/board-edit-repo.spec.ts",
      "skills/orch/scripts/board/board-edit-step.spec.ts",
      "skills/orch/scripts/board/board-follow.spec.ts",
    ],
  },
  { path: /^skills\/orch\/scripts\/board\/board-follow\.ts$/, tests: ["skills/orch/scripts/loop/steps/board-path-callers.spec.ts"] },
  { path: /^skills\/orch\/scripts\/board\/board-approval\.ts$/, tests: ["skills/orch/scripts/lib/approval-cmd/approval-cmd.spec.ts"] },
  { path: /^skills\/orch\/scripts\/config\/orch-config\.ts$/, tests: ["skills/orch/scripts/config/config-reference.spec.ts", "skills/orch/scripts/lib/machine/machine-config.spec.ts"] },
  { path: /^skills\/orch\/scripts\/worker\/launch-wait\.ts$/, tests: ["skills/orch/scripts/loop/steps/launch-queue.spec.ts"] },
  // 모델 표와 한도 대체 표를 써서 worker 를 띄우는 테스트. import 로도 닿지만 여러 단계를 거쳐 직접 관련 테스트에는 들지 않는다.
  {
    path: /^skills\/orch\/scripts\/core\/model-table\.ts$/,
    tests: [
      "skills/orch/scripts/worker/launch-worker.spec.ts",
      "skills/orch/scripts/worker/launch-worker-checks.spec.ts",
      "skills/orch/scripts/worker/relaunch-worker.spec.ts",
      "skills/orch/scripts/worker/resume-worker.spec.ts",
    ],
  },
  // 다른 폴더에 있는 표기 검사기와 그 규칙 문서를 찾아 실행하는 테스트.
  {
    path: /^export-only-skills\/korean-check\/(?:scripts\/.+\.ts|references\/korean-style\.md)$/,
    tests: [
      "githooks/commit-msg.spec.ts",
      "skills/presentation/tests/check-deck.spec.ts",
      "skills/report/scripts/check-report.spec.ts",
      "skills/report/tests/check-report.spec.ts",
      ...["dooray-preview", "github-preview", "preview-output", "style-check"].map((name) => `export-only-skills/content-preview/tests/${name}.spec.ts`),
    ],
  },
  // 저장 파일의 형식 정의를 모두 찾아 문서의 목차와 대조하는 검사와, 경로를 적은 줄의 예외를 보는 검사.
  { path: /\.schema\.ts$/, tests: ["scripts/repo-checks/stored-schemas.spec.ts", "skills/orch/scripts/lib/state-layout.spec.ts"] },
  // 기록 폴더를 훑어 사례마다 다시 돌리는 검사. 상태 폴더 배치 검사는 고정 출력 기록을 새 배치에서 한 번 더 돌린다.
  { path: /^skills\/orch\/tests\/fixtures\/github-recorded\/.+\.json$/, tests: ["skills/orch/scripts/lib/github/github-contract.spec.ts"] },
  { path: /^skills\/orch\/tests\/(?:golden|loop-order)\//, tests: ["skills/orch/tests/cli/state-layouts.spec.ts"] },
  // 테스트 도우미 폴더의 파일이 불러올 때 환경 변수를 넣는지 보는 검사.
  { path: /^skills\/orch\/tests\/(?:fixtures|helpers)\/[^/]+(?<!\.spec)\.ts$/, tests: ["skills/orch/tests/helpers/session-env.spec.ts"] },
  // 내보내는 스킬 목록에 맞는지는 검사 자체가 판단한다. orch 는 내보내지 않고 두 검사 모두 그 코드를 읽지 않아 문서만 본다.
  { path: /^(?:skills|export-only-skills)\/[^/]+\/.+\.md$/, tests: ["scripts/team-export/exported-neutral-wording.spec.ts"] },
  { path: /^(?:skills\/(?!orch\/)|export-only-skills\/)[^/]+\/.+(?<!\.md)$/, tests: ["scripts/team-export/exported-neutral-wording.spec.ts"] },
  { path: /^(?:skills\/(?!orch\/)|export-only-skills\/)[^/]+\/.+\.[cm]?[tj]s$/, tests: ["scripts/team-export/exported-imports.spec.ts"] },
]

// 기록한 입력의 script 칸에 적힌 명령을 실행 중에 import 해서 돌리는 고정 출력 검사(golden-run.ts 의 runGolden).
// 테스트와 그 명령에서 import 로 닿는 파일이 바뀌면 출력이 달라질 수 있어 직접 관련 테스트로 고른다.
// 폴더 이름을 늘어놓지 않는다. 모듈을 옮기거나 새 폴더를 만들면 빠져서 CI 에서만 실패했다(PR #1419, #1436).
const RECORDED_CHECKS = [
  { test: "skills/orch/tests/cli/golden.spec.ts", records: "skills/orch/tests/golden/", scripts: "skills/orch/scripts/" },
  { test: "skills/orch/tests/cli/loop-order.spec.ts", records: "skills/orch/tests/loop-order/", scripts: "skills/orch/scripts/" },
]

// 고른 파일이 이 수 이상이면 대기열을 거친다(설계 DECISION3, 2026-12-06 실측 파일 평균 19초).
export const SELECT_HEAVY_MIN = 20

// 영역 대표로 먼저 보는 테스트의 시간 상한(초). shard-times.json 의 CI 시간으로 본다.
// 2초로 두면 영역 47곳의 대표를 한 파일씩 돌아도 1분 안에 끝난다(2026-12-25 실측, 설계 DECISION14).
export const QUICK_TEST_SEC = 2

// 테스트 파일. tests/ 폴더 아래에 두는 방식과 스크립트 옆에 두는 방식을 함께 받는다. run-tests.ts 의 수집도 이 값을 쓴다.
export const TEST_FILE = /\.spec\.ts$/
// 프로세스 금지 검사가 테스트와 함께 훑는 도우미 파일.
export const TEST_HELPER_FILE = /(?:^|\/)(?:tests?|fixtures|helpers|testkit)\/.*\.(?:ts|mts|js|mjs|cjs)$/s
const TESTS_DIR = /(^|\/)tests\//

// 테스트 쪽 파일. tests/ 아래 도우미와 fixtures, 어디에 있든 *.spec.ts 다.
export function isTestSide(file: string) {
  return TESTS_DIR.test(file) || TEST_FILE.test(file)
}

const CODE_FILE = /\.(ts|mts|js|mjs|cjs)$/
// 설치돼 다른 저장소에서 도는 코드가 든 폴더
const SHIPPED_DIRS = /^(?:skills|export-only-skills|extensions|modules)\//
const HAS_EXT = /\.[A-Za-z0-9]+$/
// 모듈을 새로 불러오려고 붙인 쿼리. `./register.js?test=` 는 ./register.js 를 쓴다
const MODULE_QUERY = /(\.(?:ts|mts|js|mjs|cjs))\?.*$/

export type Ref = { text: string; kind: "literal" | "joined" | "prefix" }

export type Changes = { changed: string[]; deleted: string[] }

export type Selection = {
  full: boolean
  reason?: string
  changed: number
  tests: string[]
  directTests?: string[]
  // 실행 설정이 바뀌었을 때만 있다. 영역마다 하나씩 고른 대표 테스트다
  quickTests?: string[]
  tsc: boolean
  plugin: boolean
}

function git(cwd: string, args: string[]) {
  const done = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  if (done.error || done.status !== 0) throw new Error(`git ${args.join(" ")} 실패: ${(done.stderr || done.error?.message || "").trim()}`)
  return done.stdout
}

function lines0(text: string) {
  return text.split("\0").filter(Boolean)
}

// 기준 브랜치와 갈라진 곳부터 작업 트리까지 바뀐 파일. git 이 실패하면 던진다.
export function changedFiles(cwd: string, base: string): Changes {
  const mergeBase = git(cwd, ["merge-base", "HEAD", base]).trim()
  const diff = lines0(git(cwd, ["diff", "--name-only", "--no-renames", "-z", mergeBase]))
  const deleted = lines0(git(cwd, ["diff", "--name-only", "--no-renames", "--diff-filter=D", "-z", mergeBase]))
  const untracked = lines0(git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]))
  return { changed: [...new Set([...diff, ...untracked])].sort(), deleted: deleted.sort() }
}

// git 이 추적하거나 무시하지 않는, 지금 있는 파일.
export function knownFiles(cwd: string): string[] {
  return lines0(git(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]))
    .filter((file) => existsSync(posix.join(cwd, file)))
    .sort()
}

// `/` 앞에 이 글자나 낱말이 오면 나눗셈이 아니라 정규식 리터럴의 시작이다.
const REGEX_AFTER_CHAR = new Set("(,=:[!&|?{};+-*%<>~^")
const REGEX_AFTER_WORD = /\b(return|typeof|case|in|of|void|yield|await|delete|throw|new|else|do)$/

// 소스의 문자열에서 경로 후보를 모은다. 주석과 정규식 리터럴은 건너뛰고, 템플릿의 `${...}` 안은 다시 훑는다.
// 정규식인지는 `/` 앞의 글자로 가린다. 잘못 가려도 따옴표 문자열은 줄에서 끝나 피해가 한 줄에 그친다.
export function extractRefs(source: string): Ref[] {
  return scanRefs(source, 0, false).refs
}

// from 부터 훑는다. inTemplate 이면 `${` 다음에서 시작해 짝이 되는 `}` 에서 멈춘다. end 는 멈춘 다음 위치다.
function scanRefs(source: string, from: number, inTemplate: boolean): { refs: Ref[]; end: number } {
  const refs: Ref[] = []
  let depth = 0
  // 열린 괄호마다 그 호출의 고정 문자열 인자를 모은다.
  const calls: string[][] = []
  const n = source.length
  let i = from
  // 주석과 공백이 아닌 마지막 글자. 문자열 뒤면 따옴표다.
  let prev = ""
  while (i < n) {
    const c = source[i]
    const next = source[i + 1]
    if (c === "/" && next !== "/" && next !== "*") {
      const word = /[A-Za-z_$]/.test(prev) ? REGEX_AFTER_WORD.test(source.slice(Math.max(0, i - 12), i).trimEnd()) : false
      if (prev === "" || REGEX_AFTER_CHAR.has(prev) || word) {
        let j = i + 1
        let inClass = false
        while (j < n && source[j] !== "\n") {
          const d = source[j]
          if (d === "\\") j++
          else if (d === "[") inClass = true
          else if (d === "]") inClass = false
          else if (d === "/" && !inClass) break
          j++
        }
        i = j + 1
        prev = "/"
        continue
      }
    }
    if (c === "/" && next === "/") {
      const end = source.indexOf("\n", i)
      i = end < 0 ? n : end
      continue
    }
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2)
      i = end < 0 ? n : end + 2
      continue
    }
    if (c === "'" || c === '"') {
      let j = i + 1
      let text = ""
      let closed = false
      while (j < n) {
        const d = source[j]
        if (d === "\\") {
          text += source[j + 1] ?? ""
          j += 2
          continue
        }
        if (d === "\n") break
        if (d === c) {
          closed = true
          break
        }
        text += d
        j++
      }
      if (closed) {
        refs.push({ text, kind: "literal" })
        calls.at(-1)?.push(text)
      }
      i = j + 1
      prev = c
      continue
    }
    if (c === "`") {
      let j = i + 1
      let text = ""
      let dynamic = false
      while (j < n && source[j] !== "`") {
        if (source[j] === "\\") {
          if (!dynamic) text += source[j + 1] ?? ""
          j += 2
          continue
        }
        if (source[j] === "$" && source[j + 1] === "{") {
          dynamic = true
          // `${join(here, "fixed-clock.ts")}` 처럼 식 안의 경로도 센다.
          const inner = scanRefs(source, j + 2, true)
          refs.push(...inner.refs)
          j = inner.end
          continue
        }
        if (!dynamic) text += source[j]
        j++
      }
      if (dynamic) {
        const slash = text.lastIndexOf("/")
        if (slash > 0) refs.push({ text: text.slice(0, slash + 1), kind: "prefix" })
      } else {
        refs.push({ text, kind: "literal" })
        calls.at(-1)?.push(text)
      }
      i = j + 1
      prev = "`"
      continue
    }
    if (!/\s/.test(c)) prev = c
    if (c === "{") depth++
    else if (c === "}" && depth-- === 0 && inTemplate) return { refs, end: i + 1 }
    if (c === "(") calls.push([])
    else if (c === ")") {
      const parts = calls.pop()
      if (parts && parts.length >= 2) refs.push({ text: parts.join("/"), kind: "joined" })
    }
    i++
  }
  return { refs, end: n }
}

// skills/<이름>/ 같은 묶음 단위. 끝 맞추기를 이 안으로 좁힌다.
export function packageRoot(file: string): string {
  const parts = file.split("/")
  if (parts.length >= 3 && ["skills", "export-only-skills", "extensions"].includes(parts[0])) return `${parts[0]}/${parts[1]}/`
  return parts.length >= 2 ? `${parts[0]}/` : ""
}

function onlyDots(text: string) {
  return text.split("/").every((part) => part === "" || part === "." || part === "..")
}

export type Graph = {
  // 대상 파일 → 그 파일을 쓰는 파일
  users: Map<string, Set<string>>
  // 폴더(끝에 /) → 그 폴더 아래 파일을 쓰는 파일
  dirUsers: Map<string, Set<string>>
}

function add(map: Map<string, Set<string>>, key: string, value: string) {
  let set = map.get(key)
  if (!set) map.set(key, (set = new Set()))
  set.add(value)
}

// 역방향 그래프를 만든다. known 은 아는 모든 경로(지운 파일 포함), code 는 훑을 코드 파일이다.
export function buildGraph(code: string[], read: (file: string) => string, known: Iterable<string>): Graph {
  const files = new Set(known)
  const dirs = new Set<string>()
  // 끝 조각 → 파일. 「a/b.ts」 는 「b.ts」 를 빼고 「a/b.ts」, 「x/a/b.ts」 ... 로 찾는다.
  const bySuffix = new Map<string, string[]>()
  const dirsBySuffix = new Map<string, string[]>()
  const byName = new Map<string, string[]>()
  for (const file of files) {
    const parts = file.split("/")
    for (let k = 1; k < parts.length; k++) {
      const dir = parts.slice(0, k).join("/") + "/"
      dirs.add(dir)
    }
    for (let k = 1; k < parts.length - 1; k++) {
      const suffix = parts.slice(k).join("/")
      const list = bySuffix.get(suffix) ?? []
      list.push(file)
      bySuffix.set(suffix, list)
    }
    const name = parts.at(-1)!
    byName.set(name, [...(byName.get(name) ?? []), file])
  }
  for (const dir of dirs) {
    const parts = dir.slice(0, -1).split("/")
    for (let k = 1; k < parts.length - 1; k++) {
      const suffix = parts.slice(k).join("/") + "/"
      const list = dirsBySuffix.get(suffix) ?? []
      list.push(dir)
      dirsBySuffix.set(suffix, list)
    }
  }

  // 앞의 `..` 를 뗀 경로에 맞는 파일. 루트 기준으로 있으면 그것 하나다
  const rootless = (text: string) => {
    const bare = text.replace(/^(?:\.\.\/)+/, "")
    return files.has(bare) ? [bare] : (bySuffix.get(bare) ?? [])
  }

  const graph: Graph = { users: new Map(), dirUsers: new Map() }
  for (const file of code) {
    const here = posix.dirname(file)
    const ancestors = (dir: string) => dir === "" || dir === "./" || `${here}/`.startsWith(dir)
    const pkg = packageRoot(file)
    // 끝 맞추기와 폴더 참조는 테스트 쪽 파일(isTestSide)에서만 센다. 명령 표 같은 제품 모듈이 스크립트 이름을 늘어놓으면
    // 그 모듈을 import 하는 모든 테스트가 모든 스크립트에 묶여 거의 전체를 고르게 된다.
    const loose = isTestSide(file)
    // 배포하는 제품 모듈이 루트 기준으로 적은 문서 이름은 그 모듈이 도는 저장소의 파일이다.
    const foreignDocs = !loose && SHIPPED_DIRS.test(file)
    for (const ref of extractRefs(read(file))) {
      const text = ref.text.replace(MODULE_QUERY, "$1")
      if (!text || text.length > 300 || text.startsWith("/") || text.includes("://") || text.includes("\n") || onlyDots(text)) continue
      if (ref.kind === "literal" && !text.includes("/") && !HAS_EXT.test(text)) continue
      const fromHere = posix.normalize(posix.join(here, text))
      const candidates = [fromHere, posix.normalize(text)].filter((p) => !p.startsWith("../") && p !== "..")
      let hit = false
      for (const raw of candidates) {
        const p = raw.replace(/^\.\//, "")
        if (foreignDocs && raw !== fromHere && DOC_FILE.test(p)) continue
        const asDir = p.endsWith("/") ? p : `${p}/`
        if (ref.kind !== "prefix" && files.has(p)) {
          if (p !== file) add(graph.users, p, file)
          hit = true
          break
        }
        if (loose && dirs.has(asDir) && text.includes("/")) {
          if (!ancestors(asDir)) add(graph.dirUsers, asDir, file)
          hit = true
          break
        }
      }
      if (hit || !loose) continue
      const only =
        ref.kind === "literal" && !text.includes("/") ? (byName.get(text) ?? []).filter((target) => target.startsWith(pkg)) : ref.kind === "joined" && text.startsWith("../") ? rootless(text) : []
      if (only.length === 1 && only[0] !== file) add(graph.users, only[0], file)
      if (!text.includes("/") || text.startsWith(".")) continue
      const tail = text.replace(/\/+$/, "")
      if (ref.kind !== "prefix") {
        for (const target of bySuffix.get(tail) ?? []) if (target.startsWith(pkg) && target !== file) add(graph.users, target, file)
      }
      for (const dir of dirsBySuffix.get(`${tail}/`) ?? []) if (dir.startsWith(pkg) && !ancestors(dir)) add(graph.dirUsers, dir, file)
    }
  }
  return graph
}

export function isRuntime(file: string) {
  return RUNTIME_FILES.includes(file) || RUNTIME_PATTERN.test(file)
}

export function isPluginFile(file: string) {
  return file.startsWith(".claude-plugin/") || file === "SKILL.md" || file.endsWith("/SKILL.md") || file.endsWith(".test.ts")
}

const HOOKS_JSON = /(?:^|\/)hooks\/hooks\.json$/

// hooks.json 의 modules 가 가리키는 hooks 모듈 진입점. 저장소 루트 기준 경로다. 읽지 못하거나 modules 가 없는 파일은 건너뛴다
export function hookModules(known: string[], read: (file: string) => string): string[] {
  const out: string[] = []
  for (const file of known.filter((f) => HOOKS_JSON.test(f))) {
    let modules: unknown
    try {
      modules = (JSON.parse(read(file)) as { modules?: unknown }).modules
    } catch {
      continue
    }
    if (!Array.isArray(modules)) continue
    for (const entry of modules) if (typeof entry === "string") out.push(posix.normalize(posix.join(posix.dirname(file), entry)))
  }
  return out.sort()
}

// 실행에 남는 상대 경로 import. import, export from, 동적 import() 를 센다. 타입만 가져오는 문장은 실행 때 지워져 출력에 영향이 없으므로 뺀다.
const RUNTIME_IMPORT = /\b(?:import|export)\s+(type\s+)?(?:[\w$]+\s*,?\s*)?(?:\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})?\s*from\s*["'](\.[^"']+)["']|\bimport\s*\(?\s*["'](\.[^"']+)["']/g

function runtimeImports(file: string, read: (file: string) => string): string[] {
  if (!CODE_FILE.test(file)) return []
  return [...read(file).matchAll(RUNTIME_IMPORT)].filter(([, typeOnly]) => !typeOnly).map(([, , from, bare]) => posix.normalize(posix.join(posix.dirname(file), from ?? bare)))
}

// 시작 파일에서 import 를 따라 닿는 파일. 시작 파일도 넣는다. known 에 없는 경로는 따라가지 않는다.
export function importedFiles(starts: string[], known: Set<string>, read: (file: string) => string, imports = (file: string) => runtimeImports(file, read)): Set<string> {
  const seen = new Set<string>()
  const queue = [...starts]
  while (queue.length) {
    const file = queue.pop()!
    if (seen.has(file) || !known.has(file)) continue
    seen.add(file)
    queue.push(...imports(file))
  }
  return seen
}

const ORCH_SCRIPTS = "skills/orch/scripts/"

// 테스트가 속한 영역. orch 스크립트는 하위 폴더, 스킬과 확장은 packageRoot, 나머지는 맨 위 폴더다. 폴더를 새로 만들면 새 영역이 된다.
export function areaOf(file: string): string {
  const rest = file.startsWith(ORCH_SCRIPTS) ? file.slice(ORCH_SCRIPTS.length).split("/") : []
  return rest.length > 1 ? `${ORCH_SCRIPTS}${rest[0]}/` : packageRoot(file)
}

// 영역마다 대표 테스트 하나. 이름을 적어 두지 않고 저장소에서 계산해 목록이 낡지 않는다.
// CI 시간이 QUICK_TEST_SEC 이하인 것 가운데 제품 코드를 가장 많이 import 하는 것이다. 그런 테스트가 없는 영역은 가장 빠른 것이다.
// 시간 기록이 없는 새 테스트는 얼마나 걸릴지 몰라 기록이 있는 것 뒤에 둔다. 경로로 불러 실행하는 스크립트는 import 수에 들지 않는다.
export function areaTests(tests: string[], known: string[], times: Times, read: (file: string) => string): string[] {
  const files = new Set(known)
  // 테스트마다 같은 모듈을 거듭 읽지 않게 파일별 import 를 기억한다. 기억하지 않으면 이 저장소에서 10초 넘게 걸린다.
  const memo = new Map<string, string[]>()
  const imports = (file: string) => {
    const found = memo.get(file) ?? runtimeImports(file, read)
    memo.set(file, found)
    return found
  }
  const product = (test: string) => [...importedFiles([test], files, read, imports)].filter((file) => !isTestSide(file)).length
  const byArea = new Map<string, string[]>()
  for (const test of tests) byArea.set(areaOf(test), [...(byArea.get(areaOf(test)) ?? []), test])
  const sec = (test: string) => times[test] ?? Infinity
  const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  const bySec = (a: string, b: string) => (sec(a) === sec(b) ? 0 : sec(a) - sec(b))
  return [...byArea.values()]
    .map((list) => {
      const quick = list.filter((test) => sec(test) <= QUICK_TEST_SEC)
      if (!quick.length) return list.toSorted((a, b) => bySec(a, b) || byName(a, b))[0]
      const counts = new Map(quick.map((test) => [test, product(test)]))
      return quick.toSorted((a, b) => counts.get(b)! - counts.get(a)! || bySec(a, b) || byName(a, b))[0]
    })
    .sort()
}

// 바뀐 파일이 출력에 영향을 주는 고정 출력 검사. 지운 파일은 아직 그 경로를 가리키는 import 나 script 칸으로 찾는다.
function recordedChecks(all: string[], known: string[], deleted: string[], available: Set<string>, read: (file: string) => string): string[] {
  const present = new Set(known)
  const paths = new Set([...known, ...deleted])
  // 지운 파일은 내용이 없다
  const source = (file: string) => (present.has(file) ? read(file) : "")
  return RECORDED_CHECKS.filter(({ test, records, scripts }) => {
    if (!available.has(test)) return false
    if (all.some((file) => file.startsWith(records))) return true
    const inputs = known.filter((file) => file.startsWith(records) && file.endsWith("/input.json"))
    const commands = new Set(inputs.map((file) => posix.join(scripts, (JSON.parse(read(file)) as { script: string }).script)))
    const used = importedFiles([test, ...commands], paths, source)
    return all.some((file) => used.has(file))
  }).map(({ test }) => test)
}

type SelectInput = {
  changes: Changes
  // 지금 있는 파일(git 이 추적하거나 무시하지 않는 것)
  known: string[]
  // 전체 실행이면 돌 테스트(run-tests.ts 의 discover)
  tests: string[]
  read: (file: string) => string
  // 테스트별 CI 시간(shard-times.json). 영역 대표를 고를 때만 쓴다
  times?: Times
}

// 바뀐 파일에서 돌 테스트를 고른다. 그래프 계산이 던지면 전체로 바꾸고 까닭을 낸다.
export function select(input: SelectInput): Selection {
  const { changes, known, tests, read, times = {} } = input
  const all = [...new Set([...changes.changed, ...changes.deleted])].sort()
  const tsc = all.some((file) => file.endsWith(".ts"))
  const plugin = all.some(isPluginFile)
  const runtime = all.filter(isRuntime)
  const available = new Set(tests)
  const direct = new Set(all.filter((file) => available.has(file)))
  // 스크립트 옆 테스트는 짝 스크립트가 바뀌면 고른다. 명령 경계 테스트처럼 경로를 조각으로 적어 그래프가 놓치는 경우를 받친다.
  for (const file of all) {
    const pair = file.replace(/\.ts$/, ".spec.ts")
    if (pair !== file && !TEST_FILE.test(file) && available.has(pair)) direct.add(pair)
  }
  for (const check of STRUCTURAL_CHECKS) {
    if (!(check.deletedOnly ? changes.deleted : all).some((file) => check.path.test(file))) continue
    for (const test of check.tests) if (available.has(test)) direct.add(test)
  }
  // 파일을 읽다 실패해 그래프를 만들지 못한 때에도 대표는 고른다
  const readable = (file: string) => {
    try {
      return read(file)
    } catch {
      return ""
    }
  }
  const fallback = (reason: string, pluginTests: boolean): Selection => ({
    full: true,
    reason,
    changed: all.length,
    tests,
    directTests: [...direct].sort(),
    ...(runtime.length ? { quickTests: areaTests(tests, known, times, readable) } : {}),
    tsc: true,
    plugin: pluginTests,
  })
  try {
    const code = known.filter((file) => CODE_FILE.test(file))
    const graph = buildGraph(code, read, [...known, ...changes.deleted])
    const dirs = [...graph.dirUsers]
    for (const test of recordedChecks(all, known, changes.deleted, available, read)) direct.add(test)
    for (const file of all) {
      for (const user of graph.users.get(file) ?? []) if (available.has(user)) direct.add(user)
      for (const [dir, users] of dirs) {
        if (!file.startsWith(dir)) continue
        for (const user of users) if (available.has(user)) direct.add(user)
      }
    }
    const hooks = plugin || all.some((file) => HOOKS_JSON.test(file)) || reach(graph, all, new Set(hookModules(known, read))).length > 0
    if (runtime.length) return fallback(`실행 설정이 바뀌었다(${runtime.join(", ")})`, hooks)
    const picked = new Set([...reach(graph, all, available), ...direct])
    return { full: false, changed: all.length, tests: [...picked].sort(), directTests: [...direct].sort(), tsc, plugin: hooks }
  } catch (error) {
    // hooks 모듈에 닿는지 알지 못하므로 플러그인 테스트도 돈다
    return fallback(`영향 계산이 실패했다(${(error as Error).message})`, true)
  }
}

// 바뀐 파일에서 역방향으로 닿는 테스트. 바뀐 파일 자체가 테스트면 넣는다.
// 문서에서 출발한 길은 테스트 파일을 지나가지 않는다. 문서와 코드가 함께 바뀌어도 코드에서 출발한 길은 줄지 않게 따로 걷는다.
export function reach(graph: Graph, starts: string[], tests: Set<string>): string[] {
  const fromDocs = walk(
    graph,
    starts.filter((file) => DOC_FILE.test(file)),
    (file) => TEST_FILE.test(file),
  )
  const fromCode = walk(
    graph,
    starts.filter((file) => !DOC_FILE.test(file)),
    () => false,
  )
  return [...new Set([...fromDocs, ...fromCode])].filter((file) => tests.has(file)).sort()
}

// 역방향으로 닿는 모든 파일. stop 이 참인 파일은 넣되 그 파일을 쓰는 쪽으로는 더 가지 않는다.
function walk(graph: Graph, starts: string[], stop: (file: string) => boolean): Set<string> {
  const seen = new Set<string>()
  const queue = [...starts]
  const dirEntries = [...graph.dirUsers]
  while (queue.length) {
    const node = queue.shift()!
    if (seen.has(node)) continue
    seen.add(node)
    if (stop(node)) continue
    for (const user of graph.users.get(node) ?? []) if (!seen.has(user)) queue.push(user)
    for (const [dir, users] of dirEntries) {
      if (!node.startsWith(dir)) continue
      for (const user of users) if (!seen.has(user)) queue.push(user)
    }
  }
  return seen
}

// 대기열을 거쳐야 하나. 전체, 플러그인 테스트, 많이 고른 경우다.
export function needsHeavy(selection: Selection) {
  return selection.full || selection.plugin || selection.tests.filter((file) => !file.startsWith(STRUCTURE_DIR)).length >= SELECT_HEAVY_MIN
}

// 출력 첫 줄.
export function headline(selection: Selection) {
  if (selection.full) return `골라 돌리기: ${selection.reason}. 전체를 돈다(바뀐 파일 ${selection.changed}개)`
  if (!selection.tests.length && !selection.tsc && !selection.plugin) return "골라 돌리기: 고른 테스트 0개, CI 에 맡긴다"
  return `골라 돌리기: 바뀐 파일 ${selection.changed}개, 고른 테스트 ${selection.tests.length}개`
}

// 실제 저장소에서 고른다. git 이 실패하면 던진다(기준 REF 가 없는 경우 등).
export function selectInRepo(cwd: string, base: string, tests: string[], times: Times = {}): Selection {
  const changes = changedFiles(cwd, base)
  const known = knownFiles(cwd)
  return select({ changes, known, tests, times, read: (file) => readFileSync(posix.join(cwd, file), "utf8") })
}
