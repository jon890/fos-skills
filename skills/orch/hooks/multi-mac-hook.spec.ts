// 두 맥 경계의 PreToolUse 훅(hooks/block-cross-mac.ts)을 같은 프로세스에서 부른다. 훅 입력 JSON 을 넘기고 stdout 에 낼 글을 받는다.
// 합성 머신 정책과 임시 저장소 폴더를 쓰고, 원격 Orca 에는 닿지 않는다. 외부 명령은 tests/fixtures/multi-mac.ts 의 가짜가 답한다.

import assert from "node:assert/strict"
import { readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { hookOutput } from "./block-cross-mac.ts"
import { BASH_RULES } from "./lib/bash-rules.ts"
import { inFixture, makeFixture, type Fixture } from "../tests/fixtures/multi-mac.ts"

const HOOKS_JSON = fileURLToPath(new URL("./hooks.json", import.meta.url))

describe("block-cross-mac 훅", () => {
  let fx: Fixture
  before(() => {
    fx = makeFixture()
  })
  after(() => rmSync(fx.root, { recursive: true, force: true }))

  function decide(command: string, cwd = fx.repo, env: NodeJS.ProcessEnv = {}): { decision: string; reason: string } {
    const stdout = inFixture(fx, env, () => hookOutput(JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd })))
    if (!stdout.trim()) return { decision: "pass", reason: "" }
    const out = JSON.parse(stdout).hookSpecificOutput
    return { decision: out.permissionDecision, reason: out.permissionDecisionReason }
  }

  test("허용한 저장소의 세션에서 등록한 상대로 보내는 send 는 통과한다", () => {
    assert.equal(decide("orca orchestration send --on peer-mac --to term_peer --subject s --body b").decision, "pass")
  })

  test("상대 맥의 조회, 원격 셸, 미등록 수신처는 막는다", () => {
    for (const command of [
      "orca terminal list --environment peer-mac --json",
      "orca terminal read --terminal term_x --on peer-mac",
      "orca search foo --on peer-mac",
      "ssh me@100.64.0.9 ls",
      "orca orchestration send --on peer-mac --to term_other --body b",
    ]) {
      assert.equal(decide(command).decision, "deny", command)
    }
  })

  test("허용 목록 밖 저장소의 세션에서 보내는 교차 맥 send 는 막는다", () => {
    const r = decide("orca orchestration send --on peer-mac --to term_peer --body b", fx.outside)
    assert.equal(r.decision, "deny")
    assert.match(r.reason, /acme-corp\/internal/)
  })

  test("머신 정책이 없으면 교차 맥 호출은 모두 막고 로컬 호출은 통과한다", () => {
    const env = { ORCH_MULTI_MAC_POLICY: join(fx.root, "none.json") }
    assert.equal(decide("orca orchestration send --on peer-mac --to term_peer --body b", fx.repo, env).decision, "deny")
    assert.equal(decide("orca terminal list --environment anything", fx.repo, env).decision, "deny")
    assert.equal(decide("orca terminal list --json", fx.repo, env).decision, "pass")
  })

  test("원격 지정 없는 reply 는 받은편지함의 보낸 쪽이 다른 맥이면 막고 같은 맥이면 통과한다", () => {
    fx.inbox = [
      { id: "msg_local", from: "term_worker" },
      { id: "msg_remote", from: "term_far on peer-device" },
    ]
    try {
      assert.equal(decide("orca orchestration reply --id msg_local --body 그렇게 한다").decision, "pass")
      assert.equal(decide("orca orchestration reply --help").decision, "pass")
      const blocked = decide("orca orchestration reply --id msg_remote --body 회사자료")
      assert.equal(blocked.decision, "deny")
      assert.match(blocked.reason, /orca orchestration send --on peer-mac --to term_peer/)
      const noPolicy = { ORCH_MULTI_MAC_POLICY: join(fx.root, "none.json") }
      assert.equal(decide("orca orchestration reply --id msg_remote --body b", fx.repo, noPolicy).decision, "pass")
    } finally {
      fx.inbox = null
    }
  })

  test("리다이렉트 대상의 변수는 원격 지정이 아니라 통과한다", () => {
    assert.equal(decide("orca terminal list --json > $W/terms.json").decision, "pass")
    assert.equal(decide("orca terminal list --json > /tmp/terms.json").decision, "pass")
    assert.equal(decide("orca terminal list --json &> $W/terms.json").decision, "pass")
  })

  test("옵션 값의 변수로 적은 원격 지정은 막는다", () => {
    const blocked = decide("orca terminal list --environment $X")
    assert.equal(blocked.decision, "deny")
    assert.equal(decide("orca terminal list --environment $X > $W/terms.json").decision, "deny")
  })

  test("경로 중간의 따옴표 안 공백 뒤 원격 옵션은 막는다", () => {
    assert.equal(decide('orca terminal list &>/tmp/"my log" --on peer-mac').decision, "deny")
    assert.equal(decide('orca terminal list --json &>/tmp/"my log"').decision, "pass")
    assert.equal(decide("orca terminal list &>$W$'a\\' b' --on peer-mac").decision, "deny")
  })

  test("상대 이름이 든 문서 쓰기는 막지 않는다", () => {
    const command = "cat > docs/note.md <<'EOF'\n`orca terminal list --on peer-mac` 와 `ssh 100.64.0.9` 는 막힌다\nEOF"
    assert.equal(decide(command).decision, "pass")
  })

  test("구분자의 꼴과 수에 관계없이 셸이 펼치는 heredoc 본문의 원격 호출은 막는다", () => {
    const remote = "$(orca terminal list --on peer-mac)"
    for (const command of [
      `cat <<EOF\n${remote}\nEOF`,
      `cat <<끝\n${remote}\n끝`,
      `cat <<'A' <<B\nx\nA\n${remote}\nB`,
      `cat <<EOF\n  EOF\n${remote}\nEOF`,
      `cat <<1\nEOF\n${remote}\n1`,
      "cat <<끝\n$(ssh 100.64.0.9 ls)\n끝",
      `cat <<EOF\nit"s\n$(cat <<끝\n${remote}\n끝\n)\nEOF`,
    ])
      assert.equal(decide(command).decision, "deny", command)
    assert.equal(decide(`cat <<'끝'\n${remote}\n끝`).decision, "pass")
    assert.equal(decide("cat <<끝\n$(date)\n끝").decision, "pass")
  })

  test("Bash 가 아닌 도구와 읽지 못한 입력은 통과한다", () => {
    assert.equal(
      inFixture(fx, {}, () => hookOutput("not json")),
      "",
    )
    assert.equal(
      inFixture(fx, {}, () => hookOutput(JSON.stringify({ tool_name: "Write", tool_input: { file_path: "x" }, cwd: fx.repo }))),
      "",
    )
  })

  test("Bash 규칙 목록과 hooks.json 의 SessionStart 에 있다", () => {
    const data = JSON.parse(readFileSync(HOOKS_JSON, "utf8"))
    assert.ok(BASH_RULES.some((rule) => rule.file === "block-cross-mac.ts"))
    assert.ok(
      data.hooks.SessionStart.some(
        (g: { matcher?: string; hooks: Array<{ command: string }> }) => g.matcher === undefined && g.hooks.some((h) => h.command.includes("skills/orch/hooks/multi-mac-env.ts")),
      ),
    )
  })
})
