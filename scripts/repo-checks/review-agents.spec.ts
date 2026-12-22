// 읽기 전용 검토 에이전트가 매니페스트에 등록되고, 검토를 맡기는 스킬이 그 타입을 적는지 본다.

import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"

const ROOT = join(import.meta.dirname, "..", "..")
const PLUGIN = join(ROOT, ".claude-plugin/plugin.json")
const CODEX = join(ROOT, ".codex-plugin/plugin.json")

const AGENTS = ["./agents/code-reviewer.md", "./agents/critic.md", "./agents/verifier.md"]
const ROLE_FILES = ["role-critic.md", "role-code-reviewer.md", "role-docs-verifier.md"]

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf8")
}

describe("읽기 전용 검토 에이전트", () => {
  test("Claude 매니페스트만 에이전트 목록을 이름순으로 가리킨다", () => {
    const claude = JSON.parse(readFileSync(PLUGIN, "utf8"))
    assert.deepEqual(claude.agents, AGENTS)
    assert.deepEqual(claude.agents, [...claude.agents].sort())
    assert.equal(JSON.parse(readFileSync(CODEX, "utf8")).agents, undefined)
  })

  test("에이전트는 읽기와 Bash 조회만 허용하고 Write 와 Edit 를 막는다", () => {
    for (const rel of AGENTS) {
      const text = read(rel)
      const name = rel.slice("./agents/".length, -".md".length)
      assert.match(text, new RegExp(`^name: ${name}$`, "m"), rel)
      assert.match(text, /^tools: Read, Grep, Glob, Bash$/m, rel)
      assert.match(text, /^disallowedTools: Write, Edit$/m, rel)
      assert.equal(text.includes("## 회신 형식"), true, rel)
      for (const roleFile of ROLE_FILES) assert.equal(text.includes(roleFile), false, `${rel} ${roleFile}`)
    }
  })

  test("검토 역할 본문은 에이전트 파일에만 있고 executor 계약은 남는다", () => {
    assert.equal(existsSync(join(ROOT, "skills/implementation/references/role-executor.md")), true)
    for (const name of ROLE_FILES) {
      assert.equal(existsSync(join(ROOT, "skills/implementation/references", name)), false, name)
    }
  })

  test("검토를 맡기는 스킬이 제공 플러그인의 에이전트 이름을 적고 저장소 이름은 적지 않는다", () => {
    const critic = /플러그인 이름에 `:critic` 을 붙인/
    const files = [
      "skills/plan/SKILL.md",
      "skills/technical-design/SKILL.md",
      "skills/technical-design/references/ownership-boundaries.md",
      "skills/spec/SKILL.md",
      "skills/spec/references/interview.md",
      "skills/implementation/references/no-spec-workflow.md",
    ]
    for (const rel of files) {
      const text = read(rel)
      assert.match(text, critic, rel)
      assert.equal(text.includes("fos-skills"), false, rel)
    }
    const boundaries = read("skills/technical-design/references/ownership-boundaries.md")
    assert.equal(boundaries.includes("architect 관점"), false)
    const verify = read("skills/verify/SKILL.md")
    assert.match(verify, /`:code-reviewer`/)
    assert.match(verify, /`:verifier`/)
    assert.equal(verify.includes("fos-skills"), false)
    const spawn = read("skills/implementation/references/team-spawn.md")
    for (const name of ["`critic`", "`code-reviewer`", "`verifier`"]) assert.ok(spawn.includes(name), name)
    assert.match(spawn, /oh-my-claudecode/)
    assert.match(spawn, /그 에이전트가 플러그인에 없으면 호출 이름을 만들지 않는다/)
    assert.match(spawn, /일반 하위 에이전트에 넘기/)
    assert.equal(spawn.includes("fos-skills"), false)
    for (const rel of [...files, "skills/verify/SKILL.md", "skills/implementation/references/no-spec-workflow.md"]) {
      assert.match(read(rel), /대체 경로/, rel)
    }
    const workflow = read("skills/implementation/references/no-spec-workflow.md")
    assert.match(workflow, /`:code-reviewer`/)
    assert.match(workflow, /`:verifier`/)
    assert.equal(workflow.includes("역할에 맞는 것"), false)
    assert.match(read("skills/implementation/SKILL.md"), /oh-my-claudecode:executor/)
    const refs = [...files, "skills/verify/SKILL.md", "skills/plan/references/monorepo.md", "skills/implementation/references/team-spawn.md"]
    for (const rel of refs) {
      const text = read(rel)
      for (const name of ROLE_FILES) assert.equal(text.includes(name), false, `${rel} ${name}`)
    }
  })
})
