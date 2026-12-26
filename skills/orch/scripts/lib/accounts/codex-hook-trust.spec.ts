// Codex hook 신뢰 상태 읽기와 신뢰 유지(lib/accounts/codex-hook-trust.ts)를 본다. 가짜 codex app-server 와 임시 홈을 쓴다.
// launch 가 신뢰 대기 hook 을 보고 claude 로 바꾸는 흐름은 launch-worker.spec.ts 의 「시작 전 모델 한도」 가 본다.

import assert from "node:assert/strict"
import type { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { withRun } from "../proc.ts"
import { runBody } from "../../../tests/fixtures/node-body.ts"
import {
  codexHomes,
  forgetHookTrust,
  hookRequest,
  installedPlugins,
  keepHookTrust,
  parseHookTrust,
  pendingSummary,
  probe,
  serverMessages,
  shortHash,
  trustDecision,
  trustEntry,
  type PendingHook,
} from "./codex-hook-trust.ts"
import { FAKE_CODEX_HOOKS_BODY } from "../../../tests/fixtures/fake-codex-hooks.ts"

const hook = (trustStatus: string, extra: Record<string, unknown> = {}) => ({ command: "c", source: "plugin", pluginId: "p@m", enabled: true, trustStatus, ...extra })
const reply = (hooks: unknown[]) => JSON.stringify({ id: 2, result: { data: [{ cwd: "/", hooks, warnings: [], errors: [] }] } })

test("untrusted 와 modified 만 신뢰 대기로 세고 꺼진 hook 은 뺀다", () => {
  const trust = parseHookTrust(reply([hook("trusted"), hook("managed"), hook("modified"), hook("untrusted", { pluginId: null, source: "user" }), hook("modified", { enabled: false })]))
  assert.equal(trust.failure, null)
  assert.deepEqual(
    trust.pending.map((h) => [h.status, h.plugin]),
    [
      ["modified", "p@m"],
      ["untrusted", null],
    ],
  )
  assert.equal(pendingSummary(trust.pending), "p@m 1개(modified), user hook 1개(untrusted)")
})

test("응답을 읽지 못하면 failure 다", () => {
  assert.match(parseHookTrust("not json").failure ?? "", /JSON 이 아니다/)
  assert.match(parseHookTrust(JSON.stringify({ id: 2, error: { message: "boom" } })).failure ?? "", /boom/)
  assert.match(parseHookTrust(JSON.stringify({ id: 2, result: {} })).failure ?? "", /data 목록이 없다/)
})

test("currentHash 의 명령 해시와 내용 해시를 따로 기록하고, 출력에는 끝 조각의 앞 12자를 쓴다", () => {
  assert.deepEqual(trustEntry("sha256:aaa/sha256:bbb"), { trusted_hash: "sha256:aaa", trusted_content_hash: "sha256:bbb" })
  assert.deepEqual(trustEntry("sha256:aaa"), { trusted_hash: "sha256:aaa" })
  assert.equal(shortHash("sha256:0123456789abcdef/sha256:fedcba9876543210"), "fedcba987654")
  assert.equal(shortHash("sha256:0123456789abcdef"), "0123456789ab")
})

test("설치 기록은 plugins 표 머리에서 읽고 하위 표도 같은 id 로 본다", () => {
  const ids = installedPlugins('[plugins."a@m"]\nenabled = true\n[plugins."b@m".mcp_servers.x]\n[plugins.c]\n[pluginsx."d@m"]\n# [plugins."e@m"]\n')
  assert.deepEqual([...ids].sort(), ["a@m", "b@m", "c"])
})

// Node 의 spawn 은 파일을 더 열 수 없으면(EMFILE) 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤, 다음 틱에 error 와 close 를 낸다
const starved = (() => {
  const child = Object.assign(new EventEmitter(), { kill: () => false })
  process.nextTick(() => {
    child.emit("error", Object.assign(new Error("spawn codex EMFILE"), { code: "EMFILE" }))
    child.emit("close", -24, null)
  })
  return child
}) as unknown as typeof spawn

test("파일을 더 열 수 없어 app-server 를 띄우지 못하면(EMFILE) 이유 한 줄과 종료 코드 1 이다", async (t) => {
  const write = t.mock.method(process.stderr, "write", () => true)
  const code = await probe(hookRequest(["--list", "/repo"]), starved)
  write.mock.restore()
  assert.equal(code, 1)
  assert.deepEqual(
    write.mock.calls.map((call) => call.arguments[0]),
    ["codex app-server 를 띄우지 못했다: spawn codex EMFILE\n"],
  )
})

describe("자동 신뢰 출처", () => {
  const pending = (extra: Partial<PendingHook>): PendingHook => ({
    status: "modified",
    source: "plugin",
    plugin: "p@m",
    command: "c",
    key: "p@m:hooks/hooks.json:stop:0:0",
    hash: "sha256:a/sha256:b",
    sourcePath: "/x",
    ...extra,
  })
  const installed = new Set(["p@m"])
  test("설치된 플러그인과 그 홈의 hooks.json 만 신뢰한다", () => {
    assert.deepEqual(trustDecision(pending({}), "/h", installed), { trust: true })
    assert.deepEqual(trustDecision(pending({ source: "user", plugin: null, sourcePath: "/h/hooks.json" }), "/h", installed), { trust: true })
  })
  test("설치 기록에 없는 플러그인, 저장소 hooks.json, key 없는 응답은 남긴다", () => {
    const reason = (hook: PendingHook) => {
      const d = trustDecision(hook, "/h", installed)
      return d.trust ? "" : d.reason
    }
    assert.match(reason(pending({ plugin: "q@m" })), /설치 기록에 없는 플러그인이다\(q@m\)/)
    assert.match(reason(pending({ source: "project", plugin: null, sourcePath: "/repo/.codex/hooks.json" })), /자동 신뢰하지 않는 출처다\(\/repo\/\.codex\/hooks\.json\)/)
    assert.match(reason(pending({ key: null })), /key 나 currentHash 를 주지 않았다/)
  })
})

describe("신뢰 유지", () => {
  let tmp: string
  let home: string
  let hooksFile: string
  let log: string
  const saved = { ...process.env }
  const plugin = {
    key: "p@m:hooks/hooks.json:pre_tool_use:0:0",
    source: "plugin",
    pluginId: "p@m",
    command: "p",
    enabled: true,
    trustStatus: "modified",
    currentHash: "sha256:cmd1/sha256:content1",
    sourcePath: "/cache/p/hooks/hooks.json",
  }
  const stranger = { ...plugin, key: "q@m:hooks/hooks.json:stop:0:0", pluginId: "q@m", trustStatus: "untrusted", currentHash: "sha256:cmd2/sha256:content2" }
  const repoHook = {
    key: "/repo/.codex/hooks.json:stop:0:0",
    source: "project",
    pluginId: null,
    command: "r",
    enabled: true,
    trustStatus: "untrusted",
    currentHash: "sha256:cmd3",
    sourcePath: "/repo/.codex/hooks.json",
  }
  const lines = (text: string) => text.split("\n").filter(Boolean)

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "hook-trust-"))
    home = join(tmp, "home")
    mkdirSync(home)
    writeFileSync(join(home, "config.toml"), '# 내 설정\nmodel = "x"\n\n[plugins."p@m"]\nenabled = true\n')
    hooksFile = join(tmp, "hooks.json")
    log = join(tmp, "codex.log")
    process.env.FAKE_CODEX_HOOKS = hooksFile
    process.env.FAKE_CODEX_LOG = log
    forgetHookTrust()
  })
  afterEach(() => {
    process.env = { ...saved }
    forgetHookTrust()
    rmSync(tmp, { recursive: true, force: true })
  })

  function keep(...args: Parameters<typeof keepHookTrust>) {
    return withRun(
      (argv, opts) => {
        assert.equal(argv[0], process.execPath)
        assert.match(argv[2], /codex-hook-trust\.ts$/)
        const request = hookRequest(argv.slice(3))
        const input = serverMessages(request)
          .map((message) => JSON.stringify(message) + "\n")
          .join("")
        return runBody(FAKE_CODEX_HOOKS_BODY, ["codex", "app-server"], { ...opts, input })
      },
      () => keepHookTrust(...args),
    )
  }

  test("믿을 출처만 신뢰로 기록하고 백업을 남기며, 다시 읽은 상태에는 남긴 hook 만 있다", () => {
    const own = { ...repoHook, key: `${home}/hooks.json:stop:0:0`, source: "user", currentHash: "sha256:cmd4", sourcePath: join(home, "hooks.json") }
    writeFileSync(hooksFile, JSON.stringify([plugin, stranger, repoHook, own]))
    const result = keep({ home, failure: null }, "/repo", { now: new Date(2026, 11, 3, 9, 8, 7) })
    assert.deepEqual(result.lines, [
      `HOOK-TRUSTED ${home} ${plugin.key} content1`,
      `HOOK-TRUSTED ${home} ${own.key} cmd4`,
      `HOOK-KEPT ${home} ${stranger.key} 설치 기록에 없는 플러그인이다(q@m)`,
      `HOOK-KEPT ${home} ${repoHook.key} 자동 신뢰하지 않는 출처다(/repo/.codex/hooks.json). 사람이 CODEX_HOME="${home}" codex 를 열어 검토한다`,
    ])
    const sent = lines(readFileSync(log, "utf8")).map((line) => JSON.parse(line))
    assert.deepEqual(sent, [
      {
        edits: [
          {
            keyPath: "hooks.state",
            mergeStrategy: "upsert",
            value: {
              [plugin.key]: { trusted_hash: "sha256:cmd1", trusted_content_hash: "sha256:content1" },
              [own.key]: { trusted_hash: "sha256:cmd4" },
            },
          },
        ],
      },
    ])
    assert.deepEqual(
      readdirSync(home).filter((name) => name.includes(".bak-hook-trust-")),
      ["config.toml.bak-hook-trust-20261203090807"],
    )
    assert.ok(!existsSync(join(home, "config.toml.orch-hook-trust.lock")))
    assert.deepEqual(
      result.after.pending.map((hook) => hook.key),
      [stranger.key, repoHook.key],
    )
  })

  test("--dry-run 은 기록하지 않고 HOOK-WOULD-TRUST 만 낸다", () => {
    writeFileSync(hooksFile, JSON.stringify([plugin]))
    const before = readFileSync(join(home, "config.toml"), "utf8")
    const result = keep({ home, failure: null }, "/repo", { dryRun: true })
    assert.deepEqual(result.lines, [`HOOK-WOULD-TRUST ${home} ${plugin.key} content1`])
    assert.equal(readFileSync(join(home, "config.toml"), "utf8"), before)
    assert.ok(!existsSync(log))
    assert.equal(readdirSync(home).filter((name) => name.includes(".bak-")).length, 0)
  })

  test("모두 신뢰됐으면 아무 줄도 내지 않고, 쓰기가 실패하면 HOOK-TRUST-FAIL 이다", () => {
    writeFileSync(hooksFile, JSON.stringify([{ ...plugin, trustStatus: "trusted" }]))
    assert.deepEqual(keep({ home, failure: null }, "/repo").lines, [])
    forgetHookTrust()
    writeFileSync(hooksFile, JSON.stringify([plugin]))
    process.env.FAKE_CODEX_WRITE_ERROR = "locked"
    const result = keep({ home, failure: null }, "/repo")
    assert.deepEqual(result.lines, [`HOOK-TRUST-FAIL ${home} config/batchWrite 오류: locked`])
    assert.equal(result.after.pending.length, 1)
  })

  test("홈 목록은 Orca 계정 홈, 런타임 홈, 기본 홈 가운데 config.toml 이 있는 것이다", () => {
    const orca = join(tmp, "orca")
    for (const dir of ["codex-accounts/b/home", "codex-accounts/a/home", "codex-accounts/c/home", "codex-runtime-home/home"]) mkdirSync(join(orca, dir), { recursive: true })
    for (const dir of ["codex-accounts/b/home", "codex-accounts/a/home", "codex-runtime-home/home"]) writeFileSync(join(orca, dir, "config.toml"), "")
    const env = { ORCA_USER_DATA_PATH: orca, ORCH_SYSTEM_CODEX_HOME: home }
    assert.deepEqual(codexHomes(env), [join(orca, "codex-accounts/a/home"), join(orca, "codex-accounts/b/home"), join(orca, "codex-runtime-home/home"), home])
  })
})
