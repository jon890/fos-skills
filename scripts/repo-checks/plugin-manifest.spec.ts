// 스킬 디렉터리와 매니페스트를 대조하고 버전 자리를 본다.
// scripts/repo-checks/test-plugin-install.ts 가 설치 전에 이 파일 하나를 node --test 로 돌린다.
//
// Codex 매니페스트의 훅 목록(skills/orch/hooks/codex-hooks.json)을 Claude 의 목록과 따로 두는 이유:
//     Codex 0.163.0 은 Codex 매니페스트가 없으면 Claude 매니페스트와 그 훅을 읽었다. Claude 전용 훅이 바뀌자
//     Codex worker 가 훅을 믿을지 묻는 화면에서 멈췄다. 그래서 Codex 에는 Codex worker 에 필요한 훅만 등록한다.
//       - PreToolUse: 열린 PR 의 완료 보고를 검사한다. Claude Code 와 Codex 에서 모두 막아야 하는 것은 이 훅이다
//       - Stop: 기다리는 중에 턴을 끝내려는 worker 를 한 번 되돌린다. Codex 에만 둔다(2026-12-21, block-idle-stop.ts)
//     완료 보고 훅의 스크립트를 Codex 에서도 그대로 쓸 수 있는지 Codex 로 확인했다.
//       - Codex 0.177.3 을 임시 CODEX_HOME 에서 실행했다. 훅이 받는 입력(hook_event_name, tool_name, cwd, tool_input.command)과
//         막는 응답(permissionDecision: deny)이 Claude Code 와 같았고, 설치 캐시의 훅이 명령 실행을 막았다.
//         기본 설정에서 hooks 는 켜져 있고 plugin_hooks 는 제거된 기능이었다.
//       - Codex 0.179.0 바이너리는 Stop 이벤트, stop_hook_active, `decision: block` 응답을 지원한다.
//     훅을 믿는다고 기록하는 일은 skills/orch/scripts/lib/accounts/codex-hook-trust.ts 가 맡는다.
//     ADR 작성 훅(skills/plan/hooks/adr-write.ts)은 Codex 에 두지 않는다. Codex 0.180.0 에도 PostToolUse 와 additionalContext 는 있지만,
//     이 목록은 Codex worker 를 막아야 하는 훅만 담고, 안내 훅을 더하면 훅을 믿을지 다시 묻는 일이 는다. 편집 도구의 입력에 파일 경로가 어떻게 오는지도 확인하지 못했다.

import assert from "node:assert/strict"
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, test } from "node:test"
import { tempDir } from "../../modules/testkit/temp.ts"
import { skillDirs } from "../lib/skill_paths.ts"
import { skillName } from "../../modules/kit/skill-name.ts"

const ROOT = join(import.meta.dirname, "..", "..")
const PLUGIN = join(ROOT, ".claude-plugin/plugin.json")
const MARKETPLACE = join(ROOT, ".claude-plugin/marketplace.json")
const CODEX_PLUGIN = join(ROOT, ".codex-plugin/plugin.json")
const ORCH_COMPAT = "./extensions/orch-compat"

function load(path: string) {
  return JSON.parse(readFileSync(path, "utf8"))
}

// 스킬 디렉터리와 array 를 비교해 [빠진 것, 남는 것] 을 돌려준다
function skillDiff(array: string[], root: string): [string[], string[]] {
  const expected = new Set([...skillDirs(root, true).values()].map((path) => `./${relative(root, path).split("\\").join("/")}`))
  const declared = new Set(array)
  return [[...expected].filter((p) => !declared.has(p)).sort(), [...declared].filter((p) => !expected.has(p)).sort()]
}

function fakeRoot(t: { after(fn: () => void): void }, names: string[]): string {
  const root = tempDir("manifest-", t)
  for (const name of names) {
    mkdirSync(join(root, name))
    writeFileSync(join(root, name, "SKILL.md"), "")
  }
  return root
}

describe("플러그인 매니페스트", () => {
  test("호환 항목 외에 Claude 매니페스트와 스킬 디렉터리가 일치한다", () => {
    const skills: string[] = load(PLUGIN).skills
    assert.deepEqual(
      skillDiff(
        skills.filter((dir) => dir !== ORCH_COMPAT),
        ROOT,
      ),
      [[], []],
    )
  })

  test("예전 이름을 직접 부르면 인자를 받아 같은 작업반장 문서를 읽는다", () => {
    const skills: string[] = load(PLUGIN).skills
    assert.ok(skills.includes(ORCH_COMPAT))
    const workflow = readFileSync(join(ROOT, "skills/orch/SKILL.md"), "utf8")
    const compat = readFileSync(join(ROOT, ORCH_COMPAT, "SKILL.md"), "utf8")
    assert.equal(skillName(workflow), "foreman")
    assert.equal(skillName(compat), "orch")
    assert.match(compat, /^disable-model-invocation: true$/m)
    assert.ok(compat.includes("${CLAUDE_PLUGIN_ROOT}/skills/orch/SKILL.md"))
    assert.ok(compat.includes("$ARGUMENTS"))
  })

  test("배열이 정렬돼 있다", () => {
    const skills: string[] = load(PLUGIN).skills
    assert.deepEqual([...skills].sort(), skills)
  })

  // content-preview 는 export-only-skills/ 아래 원본이지만 플러그인 스킬로도 등록한다
  test("내보내기 원본 폴더의 content-preview 도 스킬로 등록돼 있다", () => {
    accessSync(join(ROOT, "export-only-skills/content-preview/SKILL.md"))
    assert.ok((load(PLUGIN).skills as string[]).includes("./export-only-skills/content-preview"))
  })

  test("korean-check 는 스킬로 등록하지 않고 편집 훅만 등록한다", () => {
    const manifest = load(PLUGIN)
    assert.ok(!(manifest.skills as string[]).some((skill) => skill.endsWith("/korean-check")), "korean-check 가 스킬 목록에 있다")
    assert.ok((manifest.hooks as string[]).includes("./export-only-skills/korean-check/hooks/hooks.json"), "편집 훅 등록이 없다")
    assert.ok(!existsSync(join(ROOT, "export-only-skills/korean-check/SKILL.md")), "korean-check 에 SKILL.md 가 있다")
  })

  test("빠진 스킬과 없는 항목을 낸다", (t) => {
    const root = fakeRoot(t, ["a", "b"])
    assert.deepEqual(skillDiff(["./a"], root), [["./b"], []])
    assert.deepEqual(skillDiff(["./a", "./b", "./c"], root), [[], ["./c"]])
  })

  test("훅 파일이 있다", () => {
    const hooks: string[] = load(PLUGIN).hooks
    assert.ok(hooks.includes("./extensions/work-board/hooks/hooks.json"))
    for (const path of hooks) accessSync(join(ROOT, path))
  })

  // ADR 작성 훅은 Codex 에 두지 않는다. 이유는 머리 주석에 있다
  test("ADR 작성 훅은 편집 뒤에 돌고 Codex 에는 등록하지 않는다", () => {
    assert.ok((load(PLUGIN).hooks as string[]).includes("./skills/plan/hooks/hooks.json"))
    const { hooks } = load(join(ROOT, "skills/plan/hooks/hooks.json"))
    assert.deepEqual(Object.keys(hooks), ["PostToolUse"])
    assert.equal(hooks.PostToolUse[0].matcher, "Edit|Write|MultiEdit")
    accessSync(join(ROOT, "skills/plan/hooks/adr-write.ts"))
    assert.ok(!readFileSync(join(ROOT, load(CODEX_PLUGIN).hooks), "utf8").includes("adr-write"))
  })

  // Bash 명령마다 도는 훅은 하나당 node 하나다. 새 규칙은 skills/orch/hooks/lib/bash-rules.ts 의 목록에 더한다
  test("Bash 호출 전에 도는 훅은 진입점 하나만 등록한다", () => {
    type Group = { matcher?: string; hooks: { command?: string }[] }
    const matchesBash = (matcher = "") => matcher === "" || matcher === "*" || new RegExp(`^(?:${matcher})$`).test("Bash")
    const commands = (load(PLUGIN).hooks as string[]).flatMap((path) => {
      const groups: Group[] = load(join(ROOT, path)).hooks?.PreToolUse ?? []
      return groups.filter((group) => matchesBash(group.matcher)).flatMap((group) => group.hooks.map((hook) => hook.command))
    })
    assert.deepEqual(commands, ['node --disable-warning=ExperimentalWarning "${CLAUDE_PLUGIN_ROOT}/skills/orch/hooks/bash-gate.ts"'])
  })

  test("보드가 플러그인 루트로 부르는 스크립트가 있다", () => {
    const source = readFileSync(join(ROOT, "extensions/work-board/hooks/register.js"), "utf8")
    const paths = [...source.matchAll(/\$\.plugin\.root \+ ['"](\/[^'"]+\.(?:ts|js))['"]/g)].map((m) => m[1])
    assert.ok(paths.length >= 5)
    for (const path of paths) accessSync(join(ROOT, path.slice(1)))
  })

  test("Codex 는 작업반장 본체를 싣고 Claude 호출용 호환 항목과 버전은 두지 않는다", () => {
    const codex = load(CODEX_PLUGIN)
    assert.equal(codex.name, load(PLUGIN).name)
    assert.deepEqual(
      codex.skills,
      load(PLUGIN).skills.filter((dir: string) => dir !== ORCH_COMPAT),
    )
    assert.ok(!("version" in codex))
  })

  test("Codex 매니페스트에는 셸의 완료 보고 검사와 기다리는 중 턴 종료 검사 훅만 등록한다", () => {
    const codex = load(CODEX_PLUGIN)
    assert.equal(codex.hooks, "./skills/orch/hooks/codex-hooks.json")
    assert.deepEqual(load(join(ROOT, codex.hooks)), {
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              {
                type: "command",
                command: 'node --disable-warning=ExperimentalWarning "${PLUGIN_ROOT}/skills/orch/hooks/block-worker-done.ts"',
                timeout: 10,
              },
            ],
          },
        ],
        Stop: [
          {
            hooks: [
              {
                type: "command",
                command: 'node --disable-warning=ExperimentalWarning "${PLUGIN_ROOT}/skills/orch/hooks/block-idle-stop.ts"',
                timeout: 30,
              },
            ],
          },
        ],
      },
    })
    accessSync(join(ROOT, "skills/orch/hooks/block-worker-done.ts"))
    accessSync(join(ROOT, "skills/orch/hooks/block-idle-stop.ts"))
  })

  test("Codex 가 기본으로 읽는 루트 hooks/hooks.json 이 없다", () => {
    assert.throws(() => accessSync(join(ROOT, "hooks/hooks.json")))
  })

  // version 은 plugin.json 하나에 X.Y.Z 로 둔다. workflow 가 올리는 곳이 하나여야 한다(ADR-019)
  test("version 은 plugin.json 에만 있고 플러그인 CHANGELOG 는 두지 않는다", () => {
    const version = load(PLUGIN).version
    assert.match(version, /^\d+\.\d+\.\d+$/)
    const marketplace = load(MARKETPLACE)
    assert.ok(!("version" in marketplace))
    assert.ok(!("version" in marketplace.plugins[0]))
    assert.ok(!existsSync(join(ROOT, ".claude-plugin/CHANGELOG.md")))
  })

  test("이름과 소스", () => {
    const marketplace = load(MARKETPLACE)
    assert.equal(marketplace.name, "fos-skills")
    assert.equal(marketplace.plugins[0].name, "fos-skills")
    assert.equal(load(PLUGIN).name, "fos-skills")
    assert.equal(marketplace.plugins[0].source, "./")
  })

  test("author 이름이 있다", () => assert.ok(load(PLUGIN).author.name))

  // 루트 bin/ 에는 orch 실행기 하나만 둔다. 공용 도구의 PATH 명령은 nhn-dev 가 소유한다. 근거는 docs/contributing.md 의 「공용 도구」
  // package.json 은 실행기가 아니다. 루트의 "type": "module" 아래에서 CommonJS 인 orch 가 돌게 {"type": "commonjs"} 만 담는다(docs/adr/030-plugin-npm-dependencies.md)
  test("루트 bin/ 에는 orch 실행기 하나만 있다", () => {
    assert.deepEqual(readdirSync(join(ROOT, "bin")).sort(), ["orch", "package.json"])
    assert.deepEqual(JSON.parse(readFileSync(join(ROOT, "bin/package.json"), "utf8")), { type: "commonjs" })
    accessSync(join(ROOT, "bin/orch"), constants.X_OK)
  })
})
