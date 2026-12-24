// check --wait 를 셸의 & 나 nohup 으로 띄우는 Bash 호출을 hook 이 거부하는지 본다.
// hook 의 main 을 이 프로세스에서 부르고 stdin 대신 입력 글을 넘긴다(tests/helpers/in-process.ts). 프로세스를 띄우지 않는다.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { inProcess } from "../tests/helpers/in-process.ts"
import { main } from "./block-background-wait.ts"
import { BASH_RULES } from "./lib/bash-rules.ts"

const PLUGIN = fileURLToPath(new URL("../../../.claude-plugin/plugin.json", import.meta.url))

async function runHook(input: string) {
  const r = await inProcess(() => main(() => input))
  assert.deepEqual(r.spawned, [])
  return r
}

async function decide(command: string, tool = "Bash"): Promise<string> {
  const r = await runHook(JSON.stringify({ tool_name: tool, tool_input: { command } }))
  assert.equal(r.code, 0, r.stderr)
  if (!r.stdout.trim()) return "pass"
  return JSON.parse(r.stdout).hookSpecificOutput.permissionDecision
}

describe("block-background-wait", () => {
  test("셸의 & 나 nohup 으로 띄운 대기는 거부한다", async () => {
    for (const command of [
      'orca orchestration check --run "$RUN_ID" --wait --timeout-ms 7000000 --json 2>&1 | grep -v _keepalive &',
      "nohup orca orchestration check --wait --json > /tmp/w.log 2>&1",
      "(orca orchestration check --wait --json > out.json) &",
      "orca orchestration check \\\n  --wait --json &",
      "orca orchestration check --wait --json & disown",
      'python3 "$SKILL_DIR/scripts/wait-important.py" --run "$RUN_ID" > /tmp/w.out 2>&1 &',
      'nohup python3 "$SKILL_DIR/scripts/wait-important.py" --run "$RUN_ID"',
      'node --disable-warning=ExperimentalWarning "$SKILL_DIR/scripts/wait-important.ts" --run r &',
      '"$SKILL_DIR/bin/orch.ts" wait-important --run "$RUN_ID" --loop-repo "$REPO" > /tmp/w.out 2>&1 &',
      'nohup "$SKILL_DIR/bin/orch.ts" wait-important --run "$RUN_ID"',
      'orch wait --ack "$D" > /tmp/w.out 2>&1 &',
      "orch wait &",
      "nohup orch wait --loop-repo /r",
      "'/p/skills/orch/bin/orch.ts' wait --ack d1 &",
      '"$PLUGIN/bin/orch" wait --ack d1 &',
      'node "$ORCH_BIN" wait --ack d1 &',
      '"$ORCH" wait &',
    ]) {
      assert.equal(await decide(command), "deny", command)
    }
  })

  test("주석에 적은 대기와 & 는 실행되지 않아 통과하고, 주석 뒤의 실제 명령은 거부한다", async () => {
    assert.equal(await decide("ls # orca orchestration check --wait & 는 쓰지 않는다"), "pass")
    assert.equal(await decide("# don't: orch wait &\norch status"), "pass")
    assert.equal(await decide("# don't\norca orchestration check --wait &"), "deny")
  })

  test("작은따옴표 안의 역슬래시 줄바꿈으로 줄을 나누지 않는다", async () => {
    assert.equal(await decide("orca orchestration check --filter 'a \\\nb' --wait &"), "deny")
  })

  test("거부 이유는 확장자 없는 명령 이름을 쓴다", async () => {
    const r = await runHook(JSON.stringify({ tool_name: "Bash", tool_input: { command: "wait-important --run r &" } }))
    const reason: string = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason
    assert.match(reason, /`wait-important`/)
    assert.match(reason, /`orch wait`/)
    assert.doesNotMatch(reason, /wait-important\.py/)
  })

  test("앞에서 기다리거나 하네스 백그라운드로 도는 대기는 통과한다", async () => {
    for (const command of [
      'orca orchestration check --run "$RUN_ID" --ack "$D" --wait --types "worker_done" --timeout-ms 7000000 --json 2>&1 | grep -v _keepalive',
      "orca orchestration check --wait --json >/tmp/x 2>&1 && echo done",
      "orca orchestration check --terminal T --json &",
      'echo "orchestration check --wait &"',
      "sleep 5 &",
      'python3 "$SKILL_DIR/scripts/wait-important.py" --run "$RUN_ID" --ack "$DELIVERY_ID"',
      'python3 "$SKILL_DIR/scripts/wait-important.py" --run "$RUN_ID" 2>/dev/null && echo woke',
      '"$SKILL_DIR/bin/orch.ts" wait-important --run "$RUN_ID" --ack "$DELIVERY_ID" --loop-repo "$REPO"',
      'orch wait --ack "$D" --loop-repo /r',
      // 대기가 아닌 wait 묶음의 동작
      "orch wait triage /tmp/w.out &",
      "orch wait ack-lost ctx_1 &",
      "orch wait user-active &",
      "orch wait questions --once &",
      // orch 가 아닌 낱말 뒤의 wait
      "porch wait &",
      // heredoc 본문은 명령이 아니다. 문서를 고치는 스크립트에 이 문구가 든 일이 있었다
      "python3 - <<'EOF'\ntext = 'check --wait 를 셸의 & 나 nohup 으로 띄우는 호출'\norchestration check --wait &\nEOF",
    ]) {
      assert.equal(await decide(command), "pass", command)
    }
  })

  test("명령 치환 heredoc 본문의 큰따옴표와 대기·git 문구는 통과한다", async () => {
    const command = 'git commit -m "$(cat <<\'EOF\'\n제목\n\n"인용" 후\norca orchestration check --wait &\ncd x; git push\nEOF\n)"'
    assert.equal(await decide(command), "pass")
  })

  test("다른 도구와 읽지 못한 입력은 통과한다", async () => {
    assert.equal(await decide("orca orchestration check --wait &", "Write"), "pass")
    for (const input of ["not json", ""]) {
      const r = await runHook(input)
      assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: "" }, `입력 ${JSON.stringify(input)}`)
    }
  })

  test("플러그인 매니페스트가 hooks.json 을 싣고 Bash 규칙 목록에 이 hook 이 있다", async () => {
    const manifest = JSON.parse(readFileSync(PLUGIN, "utf8"))
    assert.ok(manifest.hooks.includes("./skills/orch/hooks/hooks.json"), JSON.stringify(manifest.hooks))
    assert.ok(BASH_RULES.some((rule) => rule.file === "block-background-wait.ts"))
  })
})
