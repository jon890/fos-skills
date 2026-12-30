// 띄우기가 공통 규칙, 저장소 값, 고유 규칙을 합친 문서를 worker 에게 넘기는지 본다. orca, git, make-worktree 는 가짜다(tests/helpers/launch-worker-world.ts).
// 스펙: docs/features/orch/common-rules-from-skill/spec.md 의 REQ1, REQ2, REQ4, REQ8.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { both, CLAUDE, CODEX, env, launch, lines, shown, spec, state, stateFile, tmp, useLaunchWorld, worktree } from "../../tests/helpers/launch-worker-world.ts"
import { ownMark } from "../lib/spec/common-document.ts"

const GROK = ["--agent", "grok", "--model", "m"]
const own = () => join(tmp, "spec-common.md")
const merged = (place = worktree) => join(place, ".orch", "worker-specs", "spec-common.md")
const started = () => lines("orca orchestration worker-start")
const ready = (...ids: string[]) => state({ next_ids: ids, dispatches: Object.fromEntries(ids.map((id) => [id, shown("input_accepted")])) })

describe("합친 공통 지시서", () => {
  useLaunchWorld()

  for (const [name, agent] of [
    ["Claude", CLAUDE],
    ["Codex", CODEX],
    ["Grok", GROK],
  ] as const)
    test(`${name} worker 의 지시문과 지시서가 워크트리의 합친 문서를 가리킨다`, async () => {
      writeFileSync(join(tmp, "template.md"), "- 공통 규칙이다. <!-- orch-rule: status-only -->\n- 검증은 `{{VERIFY_CMD}}` 로 한다. <!-- orch-rule: verify -->\n")
      // 이 테스트 환경의 워크트리는 독립 저장소라 설정도 워크트리에 있다
      mkdirSync(join(worktree, ".orch"), { recursive: true })
      writeFileSync(join(worktree, ".orch", "config.json"), JSON.stringify({ worker: { common: { verify_command: "npm run check" } } }))
      writeFileSync(spec, `${readFileSync(spec, "utf8")}\n공통 지시서: ${own()}\n`)
      ready("ctx_1")
      const r = await launch(["--worktree", worktree, "--", ...agent])
      assert.equal(r.code, 0, both(r))
      const line = started()[0]
      assert.ok(line.includes(`공통 지시서는 ${merged()} 이다`), line)
      const text = readFileSync(merged(), "utf8")
      for (const part of ["공통 규칙이다.", "검증은 `npm run check` 로 한다.", "- 저장소 고유 규칙"]) assert.ok(text.includes(part), part)
      assert.doesNotMatch(text, /\{\{/)
      const copied = /지시서 (\S+\/\.orch\/worker-specs\/\S+\.md) 를 끝까지 읽고/.exec(line)?.[1]
      assert.ok(copied, line)
      assert.ok(readFileSync(copied, "utf8").includes(`공통 지시서: ${merged()}`))
      assert.ok(line.includes(`원본 지시서 경로(정리용): ${JSON.stringify(spec)}`), line)
    })

  test("틀을 바꾸면 다음 worker 의 문서만 바뀌고 이미 띄운 worker 의 문서와 저장소 파일은 그대로다", async () => {
    ready("ctx_1", "ctx_2")
    const before = readFileSync(own(), "utf8")
    assert.equal((await launch(["--worktree", worktree, "--", ...CLAUDE])).code, 0)
    const first = readFileSync(merged(), "utf8")
    writeFileSync(join(tmp, "template.md"), "- 바뀐 규칙이다. <!-- orch-rule: verify -->\n")
    const r = await launch(["--repo", tmp, "--name", "new", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.ok(readFileSync(merged(join(tmp, "new")), "utf8").includes("바뀐 규칙이다."))
    assert.equal(readFileSync(merged(), "utf8"), first)
    assert.ok(!first.includes("바뀐 규칙이다."))
    assert.equal(readFileSync(own(), "utf8"), before)
  })

  // 막힐 때 바뀐 것이 없는지 본다. 설정 폴더와 워크트리, Orca 호출을 함께 본다
  const untouched = () => ({
    orch: existsSync(join(tmp, ".orch")) ? (readdirSync(join(tmp, ".orch"), { recursive: true }) as string[]).sort() : [],
    worktree: existsSync(join(worktree, ".orch")),
    made: existsSync(join(tmp, "new")),
    common: existsSync(own()) ? readFileSync(own(), "utf8") : null,
  })

  for (const [label, place] of [
    ["새 워크트리에", () => ["--repo", tmp, "--name", "new"]],
    ["있는 워크트리에", () => ["--worktree", worktree]],
  ] as const)
    test(`정리하지 않은 사본이 있으면 ${label} 띄우지 않고 아무것도 바꾸지 않으며 정리 명령을 알린다`, async () => {
      writeFileSync(own(), "## 공통 규칙 (모든 worker)\n")
      ready("ctx_1")
      const before = untouched()
      const r = await launch([...place(), "--", ...CLAUDE])
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /거부: 공통 지시서: 정리하지 않은 공통 지시서 사본이다.*orch spec common-migrate --repo/)
      assert.deepEqual(untouched(), before)
      assert.deepEqual([started(), lines("make ")], [[], []])
    })

  test("지시서의 common 이 없는 경로를 가리키면 띄우지 않고 고칠 경로를 알린다", async () => {
    rmSync(own())
    ready("ctx_1")
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /지시서의 common 이 가리키는 파일이 없다: .*\.orch\/specs\/spec-common\.md 로 고친다/)
    assert.equal(started().length, 0)
  })

  test("처음 쓰는 저장소는 값이 모두 있으면 띄우고 정리 표시만 든 파일을 만든다", async () => {
    const specs = join(worktree, ".orch", "specs")
    mkdirSync(specs, { recursive: true })
    const first = join(specs, "spec-first.md")
    writeFileSync(first, "# 일\n\n허락: push 는 사용자가 허락했다.\nworker 선택: `claude` `m` effort `기본`. 행: impl-planned. 이유: 테스트. 후보 밖: 가짜 모델.\n")
    ready("ctx_1")
    // 뒤의 --spec 이 도우미가 준 값을 덮는다
    const r = await launch(["--spec", first, "--worktree", worktree, "--", ...CLAUDE], false)
    assert.equal(r.code, 0, both(r))
    assert.equal(readFileSync(join(specs, "spec-common.md"), "utf8"), `${ownMark()}\n`)
    assert.ok(readFileSync(merged(), "utf8").includes("공통 규칙이다."))
  })

  test("정리한 저장소에서 값이 빠지면 그 줄만 빼고 이름과 채우는 방법을 경고하며 띄운다", async () => {
    writeFileSync(join(tmp, "template.md"), "- 공통 규칙이다. <!-- orch-rule: status-only -->\n- 검증은 `{{VERIFY_CMD}}` 로 한다. <!-- orch-rule: verify -->\n")
    ready("ctx_1")
    const r = await launch(["--worktree", worktree, "--", ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /경고: 공통 지시서: 빠진 값 verify_command: orch config set worker\.common\.verify_command/)
    const text = readFileSync(merged(), "utf8")
    assert.ok(text.includes("공통 규칙이다.") && !text.includes("검증은"))
  })

  test("합친 문서를 워크트리에 쓰지 못하면 원본으로 돌리지 않고 멈춘다", async () => {
    mkdirSync(join(worktree, ".orch"), { recursive: true })
    writeFileSync(join(worktree, ".orch", "worker-specs"), "폴더가 아니라 파일이다")
    ready("ctx_1")
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /거부: 공통 지시서와 지시서를 워크트리에 쓰지 못했다/)
    assert.equal(started().length, 0)
  })

  test("터미널을 이어 쓰는 worker 는 저장소가 정리되지 않았어도 처음 받은 문서를 계속 쓴다", async () => {
    mkdirSync(join(worktree, ".orch", "worker-specs"), { recursive: true })
    writeFileSync(merged(), "처음 받은 문서\n")
    writeFileSync(own(), "## 공통 규칙 (모든 worker)\n")
    state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_old", worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--terminal", "term_old"])
    assert.equal(r.code, 0, both(r))
    assert.equal(readFileSync(merged(), "utf8"), "처음 받은 문서\n")
    assert.ok(started()[0].includes(merged()))
  })

  const SCREEN = ["__ORCH_PROBE__ orch=/r/orch node=/r/node"]
  for (const agent of [CLAUDE, CODEX])
    for (const [label, extra, code] of [
      ["같으면 띄운다", {}, 0],
      ["다르면 띄우지 않는다", { remote_hash: "0000000000000000,1111111111111111" }, 1],
      ["없으면 띄우지 않는다", { remote_hash: "," }, 1],
      ["확인하지 못하면 띄우지 않는다", { create_fails: true }, 1],
    ] as const)
      test(`원격 환경의 ${agent[1]} 는 같은 경로의 문서가 이 컴퓨터의 것과 ${label}`, async () => {
        ready("ctx_1")
        state({ ...JSON.parse(readFileSync(stateFile, "utf8")), screen: SCREEN, ...extra })
        const r = await launch(["--worktree", worktree, "--", ...agent, "--on", "macbook"])
        assert.equal(r.code, code, both(r))
        assert.equal(started().length, code === 0 ? 1 : 0)
        if (code === 1) assert.match(r.stderr, /거부: 원격 환경\(--on macbook\)에 이 컴퓨터와 같은 공통 지시서.*\n.*orch board handoff/)
      })

  test("환경 변수로 고른 원격도 같은 문서가 있는지 확인한다", async () => {
    env.ORCA_ENVIRONMENT = "macbook"
    ready("ctx_1")
    state({ ...JSON.parse(readFileSync(stateFile, "utf8")), screen: SCREEN, remote_hash: "," })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.equal(started().length, 0)
  })
})
