// remote.ts 가 스크립트와 입력을 묶어 보내고, 잠금 실패와 접속 실패를 스크립트 실패와 나누는지 본다(스펙 REQ5, REQ7, REQ12).
// 프로세스를 띄우지 않는다. 가짜 tar 는 묶을 폴더의 파일을 JSON 으로 내고, 가짜 ssh 는 그 묶음을 받아 서버 쪽 동작을 흉내 낸다.
//   - 받은 셸 본문을 읽어 remoteScript 로 다시 만든 것과 같은지 확인한다(본문 꼴은 '잠금이 있으면...' 테스트가 따로 본다)
//   - 묶음에 스크립트가 import 를 따라간 파일이 모두 원본과 같은 내용으로 있는지 본다
//   - 묶음을 임시 폴더에 풀고 그 폴더에서 스크립트의 main 을 부른다(모듈은 체크아웃 원본이다). 잠금이 있으면 MACHINE_CLEANUP_LOCK_HELD=1 을 준다
//   - FAKE_SSH_CODE 가 있으면 접속하지 못한 것처럼 그 코드로 끝나고, FAKE_FLOCK_BUSY=1 이면 잠금을 얻지 못해 75 로 끝난다
// mktemp, trap, flock 같은 셸과 운영체제 동작 자체는 확인하지 않는다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { describe, test } from "node:test"
import { tempDir } from "../../../modules/testkit/temp.ts"
import { Sandbox, write } from "./helpers.ts"
import { runMain, SCRIPTS_DIR, withHost, type BuiltinCall, type BuiltinReply } from "./host.ts"
import { okClearance } from "./server-samples.ts"
import { importClosure, remoteScript, sendScript } from "../scripts/remote.ts"
import { type Lock, LOCK_FAILED } from "../scripts/lib/session.ts"

// tar -cf - -C DIR . 의 대신. DIR 아래 파일을 { 상대 경로: 내용 } JSON 으로 낸다
function fakeTar({ args }: BuiltinCall): BuiltinReply {
  const root = args[args.indexOf("-C") + 1]
  const files: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else files[relative(root, path)] = readFileSync(path, "utf8")
    }
  }
  walk(root)
  return { stdout: JSON.stringify(files) }
}

// 셸 작은따옴표 인용과 "$HOME"/'...' 를 푼다
function unquote(word: string): string {
  return word.replace(/^"\$HOME"\//, "~/").replace(/'((?:[^']|'\\'')*)'/g, (_, inner: string) => inner.replace(/'\\''/g, "'"))
}

// 마지막 줄을 낱말로 나눈다. 낱말은 공백으로 나뉘고, 작은따옴표 안의 공백은 낱말을 나누지 않는다
function words(line: string): string[] {
  return (line.match(/(?:"\$HOME"\/)?(?:'(?:[^']|'\\'')*')+|\S+/g) ?? []).map(unquote)
}

function fakeSsh({ args, env, input }: BuiltinCall): BuiltinReply {
  if (env.FAKE_SSH_CODE) return { code: Number(env.FAKE_SSH_CODE), stderr: "ssh: connect to host example-host port 22: Connection refused\n" }
  const body = args.at(-1)!.replace(/^sh -c /, "")
  const sentBody = unquote(body)
  // 어느 서버인지 보는 줄은 셸이 있어야 돌아, 꼴만 확인하고 뺀다
  const stamp = / = '([^']+)' \] \|\| exit 78\n/.exec(sentBody)?.[1]
  if (stamp && env.FAKE_WRONG_SERVER) return { code: 78 }
  const shell = stamp ? sentBody.slice(sentBody.indexOf("\n") + 1) : sentBody
  const last = words(shell.split("\n").at(-1)!)
  let lock: Lock | undefined
  if (last[0] === "flock") {
    lock = {}
    last.splice(0, 6)
  }
  if (last[0] === "sh") lock = { path: last.splice(0, 5)[4] }
  if (lock) assert.deepEqual(last.splice(0, 2), ["env", "MACHINE_CLEANUP_LOCK_HELD=1"])
  assert.equal(last[0], "node")
  const script = last[1].replace(/^scripts\//, "")
  assert.equal(sentBody, remoteScript(script, last.slice(2), lock, stamp), "받은 셸 본문이 remoteScript 의 꼴이다")
  if (lock && env.FAKE_FLOCK_BUSY === "1") return { code: LOCK_FAILED }
  const dir = tempDir("hsr-remote-")
  try {
    for (const [rel, text] of Object.entries(JSON.parse(String(input)) as Record<string, string>)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeFileSync(join(dir, rel), text)
    }
    // 스크립트는 체크아웃 원본으로 부르므로, 서버에서 풀린 사본이 상대 import 를 모두 묶음 안에서 찾는지 여기서 본다
    const skillDir = join(SCRIPTS_DIR, "..")
    for (const rel of importClosure(join(SCRIPTS_DIR, script))) {
      assert.ok(existsSync(join(dir, rel)), `보낸 묶음에 ${rel} 이 있다`)
      assert.equal(readFileSync(join(dir, rel), "utf8"), readFileSync(join(skillDir, rel), "utf8"), `보낸 ${rel} 이 원본과 같다`)
    }
    assert.equal(readFileSync(join(dir, "package.json"), "utf8"), '{ "type": "module" }\n', "묶음이 ES module 로 읽힌다")
    const done = runMain(script.replace(/\.ts$/, ""), last.slice(2), { cwd: dir, env: { ...env, ...(lock ? { MACHINE_CLEANUP_LOCK_HELD: "1" } : {}) } })
    return { code: done.code ?? 1, stdout: done.stdout, stderr: done.stderr }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function box(): Sandbox {
  const b = new Sandbox("hsr-")
  b.builtin("tar", fakeTar)
  b.builtin("ssh", fakeSsh)
  return b
}

describe("remote 내부 함수", () => {
  test("import 를 따라가 서버에 보낼 파일을 모은다", () => {
    const files = importClosure(join(import.meta.dirname, "..", "scripts", "remote_survey.ts"))
    for (const f of ["scripts/remote_survey.ts", "scripts/io.ts", "scripts/lib/git_survey.ts", "scripts/lib/session_survey.ts", "scripts/kit/py.ts"]) assert.ok(files.includes(f), f)
    assert.ok(!files.some((f) => f.includes("container_runtimes")), files.join(","))
  })

  test("잠금이 있으면 실행 전체를 flock 으로 감싸고 홈 경로는 서버에서 푼다", () => {
    const body = remoteScript("remote_delete.ts", ["backup", "a'b"], { path: "~/ops.lock" })
    assert.match(body, /flock -E 76 -w 300 '\/' sh -c .* flock -E 75 .* mc "\$HOME"\/'ops\.lock' env MACHINE_CLEANUP_LOCK_HELD=1 node 'scripts\/remote_delete\.ts' 'backup' 'a'\\''b'/)
    assert.match(body, /trap 'rm -rf "\$d"' EXIT/)
  })
})

// 표가 없는 백업 폴더 하나(old)를 지우는 요청
function deletion(b: Sandbox, lock?: Lock) {
  const file = write(join(b.root, "srv/backup/old/x"), "x")
  const cfg = write(join(b.root, "cfg.json"), JSON.stringify({ host: "h", backup: { root: join(b.root, "srv/backup") } }))
  const clear = okClearance(b.root, ["old"])
  return { file, sent: { where: { host: "example-host" }, lock, inputs: [cfg, clear], script: "remote_delete.ts", args: ["backup", "--config", cfg, "--clearance", clear, "--apply", "old"] } }
}

// sendScript 를 가짜 tar 와 ssh 로 부르고 출력을 모은다
function send(b: Sandbox, sent: Parameters<typeof sendScript>[0], env: Record<string, string> = {}) {
  return withHost(() => sendScript(sent), { env: b.env(env) })
}

describe("remote 명령", () => {
  const target = (b: Sandbox, host: string | null = "example-host") =>
    write(join(b.root, "target.json"), JSON.stringify({ host, label: "h", identity: "i", stamp: "s", state: "none", config: null, problems: [], config_path: null }))

  test("입력 파일을 사본 경로로 바꿔 보내고 표준 출력을 파일로 받는다", () => {
    const b = box()
    const cfg = write(join(b.root, "cfg.json"), JSON.stringify({ host: "h" }))
    const out = join(b.root, "out.json")
    const r = b.run("remote", ["--target", target(b), "--input", cfg, "--json-out", out, "remote_survey.ts", "--config", cfg])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, "")
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(out, "utf8"))), ["sessions"])
  })

  test("이 컴퓨터가 대상이면 ssh 없이 sh 로 돌린다(REQ4)", () => {
    const b = box()
    b.builtin("ssh", () => assert.fail("ssh 를 불렀다"))
    b.builtin("sh", ({ args }) => ({ stdout: args[0] === "-c" && args[1].includes("node 'scripts/remote_survey.ts'") ? "돌았다" : "" }))
    assert.equal(b.run("remote", ["--target", target(b, null), "remote_survey.ts"]).stdout, "돌았다")
  })

  test("잠금을 얻지 못하면 75 로 끝나고 스크립트는 돌지 않는다", () => {
    const b = box()
    const { file, sent } = deletion(b, { path: join(b.root, "ops.lock") })
    const r = send(b, sent, { FAKE_FLOCK_BUSY: "1" })
    assert.equal(r.value.code, 75)
    assert.match(r.stderr, /설정의 잠금을 300초 안에 얻지 못했다/)
    assert.ok(existsSync(file))
  })

  test("잠금 아래에서는 지우고, 잠금 없이 --apply 하면 지우지 않는다", () => {
    const b = box()
    const bare = deletion(b)
    assert.equal(send(b, bare.sent).value.code, 4)
    assert.ok(existsSync(bare.file))
    for (const lock of [{}, { path: join(b.root, "ops.lock") }]) {
      const locked = deletion(b, lock)
      const r = send(b, locked.sent)
      assert.equal(r.value.code, 0, r.stderr)
      assert.ok(!existsSync(locked.file))
    }
  })

  test("접속에 실패하면 255 와 원인 줄을 내고 아무것도 돌지 않는다", () => {
    const b = box()
    const { file, sent } = deletion(b, {})
    const r = send(b, sent, { FAKE_SSH_CODE: "255" })
    assert.equal(r.value.code, 255)
    assert.match(r.stderr, /접속하지 못했거나 도중에 끊겼다\(ssh example-host.*모른다/)
    assert.ok(existsSync(file))
  })

  test("보낸 스크립트는 조사한 서버인지 같은 연결에서 먼저 보고, 다르면 돌지 않는다", () => {
    assert.match(remoteScript("remote_survey.ts", [], undefined, "1 2"), /^\[ "\$\(\{ uname -n; id -u; .*\| cksum\)" = '1 2' \] \|\| exit 78\nd=/)
    const b = box()
    const r = b.run("remote", ["--target", target(b), "remote_survey.ts"], { env: b.env({ FAKE_WRONG_SERVER: "1" }) })
    assert.equal(r.code, 78)
    assert.match(r.stderr, /조사한 서버나 사용자가 아닌 곳에 접속했다/)
  })

  test("스크립트 이름이 아니거나 지우는 스크립트면 사용법 오류다", () => {
    const b = box()
    for (const script of ["../x.ts", "remote_delete.ts", "delete_sessions.ts"]) assert.equal(b.run("remote", ["--target", target(b), script]).code, 2, script)
    assert.equal(b.run("remote", ["remote_survey.ts"]).code, 2)
  })
})
