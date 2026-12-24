// 이름으로 프로세스를 찾아 끄는 명령만 막고, 같은 낱말이 든 글과 검색은 통과시키는지 본다.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { inProcess } from "../tests/helpers/in-process.ts"
import { main } from "./block-kill-by-name.ts"

const inputOf = (command: string, tool = "Bash") => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: { command }, cwd: "/" })
const run = (input: string) => inProcess(() => main(() => input))

describe("이름으로 프로세스를 끄는 명령", () => {
  for (const command of [
    "pkill -f vitest",
    "pkill -f vitest -n",
    "killall node",
    "/usr/bin/pkill node",
    "\\pkill node",
    "'pkill' node",
    "npm test; pkill node",
    "npm test || killall -9 node",
    "ps aux | grep node && pkill node",
    "sleep 1 & pkill node",
    "FOO=1 pkill node",
    "sudo -n pkill node",
    "timeout 5 pkill node",
    "nohup pkill node &",
    "command pkill node",
    "if true; then pkill node; fi",
    "for n in a b; do pkill $n; done",
    "stop() { pkill node; }; stop",
    "(pkill node)",
    'echo "$(pkill node)"',
    "echo `killall node`",
    "sh -c 'pkill node'",
    'bash -lc "cd /x && pkill -f vitest"',
    "bash -c \"sh -c 'killall node'\"",
    "npm test # 정리\npkill node",
    "cat <<EOF\n본문\nEOF\npkill node",
  ]) {
    test(`막는다: ${command}`, async () => {
      const { code, stdout } = await run(inputOf(command))
      assert.equal(code, 0)
      const { permissionDecision, permissionDecisionReason } = JSON.parse(stdout).hookSpecificOutput
      assert.equal(permissionDecision, "deny")
      assert.match(permissionDecisionReason, /`kill <PID>`/)
    })
  }

  for (const command of [
    "rg pkill",
    "grep -rn 'pkill|killall' skills",
    "git commit -m 'fix: pkill 을 막는다'",
    'git commit -m "pkill 과 killall 을 막는다"',
    "echo pkill node",
    'echo "a; pkill node"',
    "npm test # pkill node",
    "# pkill node",
    "cat <<'EOF'\npkill node\nEOF",
    "cat > pkill.md",
    "pgrep -fl vitest",
    "command -v pkill",
    "which killall",
    "man pkill",
    "kill 1234",
    "kill -TERM $PID",
    "./pkill-check.sh",
    "sh -c 'rg pkill'",
    "echo 'pkill node",
  ]) {
    test(`막지 않는다: ${command}`, async () => {
      const { code, stdout } = await run(inputOf(command))
      assert.deepEqual({ code, stdout }, { code: 0, stdout: "" })
    })
  }

  test("Bash 가 아닌 도구와 읽지 못한 입력은 막지 않는다", async () => {
    for (const input of [inputOf("pkill node", "Read"), "not json", "null", ""]) {
      const { code, stdout } = await run(input)
      assert.deepEqual({ code, stdout }, { code: 0, stdout: "" })
    }
  })
})
