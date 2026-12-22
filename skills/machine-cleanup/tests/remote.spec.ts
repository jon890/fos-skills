// remote.ts 가 스크립트와 입력을 묶어 보내고, 잠금 실패와 접속 실패를 스크립트 실패와 나누는지 본다(스펙 REQ5, REQ7, REQ12).
// 프로세스를 띄우지 않는다. 가짜 tar 는 묶을 폴더의 파일을 JSON 으로 내고, 가짜 ssh 는 그 묶음을 받아 홈서버 쪽 동작을 흉내 낸다.
//   - 받은 셸 본문을 읽어 remoteScript 로 다시 만든 것과 같은지 확인한다(본문 꼴은 '잠금이 있으면...' 테스트가 따로 본다)
//   - 묶음에 스크립트가 import 를 따라간 파일이 모두 원본과 같은 내용으로 있는지 본다
//   - 묶음을 임시 폴더에 풀고 그 폴더에서 스크립트의 main 을 부른다(모듈은 체크아웃 원본이다). 잠금이 있으면 FOS_INFRA_LOCK_HELD=1 을 준다
//   - FAKE_SSH_CODE 가 있으면 접속하지 못한 것처럼 그 코드로 끝나고, FAKE_FLOCK_BUSY=1 이면 잠금을 얻지 못해 75 로 끝난다
// mktemp, trap, flock 같은 셸과 운영체제 동작 자체는 확인하지 않는다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { describe, test } from "node:test"
import { tempDir } from "../../../modules/testkit/temp.ts"
import { Sandbox, write } from "./helpers.ts"
import { runMain, SCRIPTS_DIR, type BuiltinCall, type BuiltinReply } from "./host.ts"
import { okClearance } from "./hs-helpers.ts"
import { importClosure, LOCK_FAILED, remoteScript } from "../scripts/remote.ts"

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
  const shell = unquote(body)
  const last = words(shell.split("\n").at(-1)!)
  let lock: string | undefined
  if (last[0] === "flock") {
    lock = last[5]
    assert.deepEqual(last.slice(6, 8), ["env", "FOS_INFRA_LOCK_HELD=1"])
    last.splice(0, 8)
  }
  assert.equal(last[0], "node")
  const script = last[1].replace(/^scripts\//, "")
  assert.equal(shell, remoteScript(script, last.slice(2), lock), "받은 셸 본문이 remoteScript 의 꼴이다")
  if (lock && env.FAKE_FLOCK_BUSY === "1") return { code: LOCK_FAILED }
  const dir = tempDir("hsr-remote-")
  try {
    for (const [rel, text] of Object.entries(JSON.parse(String(input)) as Record<string, string>)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeFileSync(join(dir, rel), text)
    }
    // 스크립트는 체크아웃 원본으로 부르므로, 홈서버에서 풀린 사본이 상대 import 를 모두 묶음 안에서 찾는지 여기서 본다
    const skillDir = join(SCRIPTS_DIR, "..")
    for (const rel of importClosure(join(SCRIPTS_DIR, script))) {
      assert.ok(existsSync(join(dir, rel)), `보낸 묶음에 ${rel} 이 있다`)
      assert.equal(readFileSync(join(dir, rel), "utf8"), readFileSync(join(skillDir, rel), "utf8"), `보낸 ${rel} 이 원본과 같다`)
    }
    assert.equal(readFileSync(join(dir, "package.json"), "utf8"), '{ "type": "module" }\n', "묶음이 ES module 로 읽힌다")
    const done = runMain(script.replace(/\.ts$/, ""), last.slice(2), { cwd: dir, env: { ...env, ...(lock ? { FOS_INFRA_LOCK_HELD: "1" } : {}) } })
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
  test("import 를 따라가 홈서버에 보낼 파일을 모은다", () => {
    const files = importClosure(join(import.meta.dirname, "..", "scripts", "hs_survey.ts"))
    for (const f of ["scripts/hs_survey.ts", "scripts/io.ts", "scripts/lib/git_survey.ts", "scripts/lib/session_survey.ts", "scripts/kit/py.ts"]) assert.ok(files.includes(f), f)
    assert.ok(!files.some((f) => f.includes("container_runtimes")), files.join(","))
  })

  test("잠금이 있으면 실행 전체를 flock 으로 감싸고 홈 경로는 홈서버에서 푼다", () => {
    const body = remoteScript("hs_delete.ts", ["images", "a'b"], "~/ops.lock")
    assert.match(body, /flock -E 75 -w 300 "\$HOME"\/'ops\.lock' env FOS_INFRA_LOCK_HELD=1 node 'scripts\/hs_delete\.ts' 'images' 'a'\\''b'/)
    assert.match(body, /trap 'rm -rf "\$d"' EXIT/)
  })
})

// 보관 규칙 표가 있는 가상 백업 설정. 표에 없는 용도(old)는 폴더째 지울 수 있다
function backupConfig(root: string): string {
  write(join(root, "checkout/docs/rules.md"), "## 백업\n\n| 용도 | 무엇 | 누가 | 보관 |\n| --- | --- | --- | --- |\n| `db/` | 덤프 | s | 최신 1개 |\n")
  return JSON.stringify({ checkout: join(root, "checkout"), backup: { root: join(root, "srv/backup"), rules: "docs/rules.md", section: "백업" } })
}

describe("remote 명령", () => {
  test("입력 파일을 사본 경로로 바꿔 보내고 표준 출력을 파일로 받는다", () => {
    const b = box()
    const cfg = write(join(b.root, "cfg.json"), backupConfig(b.root))
    const out = join(b.root, "out.txt")
    // hs_delete 의 사용법 오류는 입력 없이 2 로 끝난다. 보낸 스크립트가 실제로 도는지만 본다
    const r = b.run("remote", ["--host", "example-host", "--input", cfg, "--json-out", out, "hs_delete.ts", "backup", "--config", cfg, "nope!"])
    assert.equal(r.code, 1, r.stderr)
    assert.match(r.stderr, /거부 nope!/)
    assert.equal(readFileSync(out, "utf8"), "")
  })

  test("잠금을 얻지 못하면 75 로 끝나고 스크립트는 돌지 않는다", () => {
    const b = box()
    const target = write(join(b.root, "srv/backup/old/x"), "x")
    const cfg = write(join(b.root, "cfg.json"), backupConfig(b.root))
    const r = b.run(
      "remote",
      [
        "--host",
        "example-host",
        "--lock",
        join(b.root, "ops.lock"),
        "--input",
        cfg,
        "--input",
        okClearance(b.root),
        "hs_delete.ts",
        "backup",
        "--config",
        cfg,
        "--clearance",
        okClearance(b.root),
        "--apply",
        "old",
      ],
      { env: b.env({ FAKE_FLOCK_BUSY: "1" }) },
    )
    assert.equal(r.code, 75)
    assert.match(r.stderr, /잠금을 300초 안에 얻지 못함/)
    assert.ok(existsSync(target))
  })

  test("잠금 아래에서는 지우고, 잠금 없이 --apply 하면 지우지 않는다", () => {
    const b = box()
    const target = write(join(b.root, "srv/backup/old/x"), "x")
    const cfg = write(join(b.root, "cfg.json"), backupConfig(b.root))
    const bare = b.run("remote", [
      "--host",
      "example-host",
      "--input",
      cfg,
      "--input",
      okClearance(b.root),
      "hs_delete.ts",
      "backup",
      "--config",
      cfg,
      "--clearance",
      okClearance(b.root),
      "--apply",
      "old",
    ])
    assert.equal(bare.code, 4)
    assert.ok(existsSync(target))
    const locked = b.run("remote", [
      "--host",
      "example-host",
      "--lock",
      join(b.root, "ops.lock"),
      "--input",
      cfg,
      "--input",
      okClearance(b.root),
      "hs_delete.ts",
      "backup",
      "--config",
      cfg,
      "--clearance",
      okClearance(b.root),
      "--apply",
      "old",
    ])
    assert.equal(locked.code, 0, locked.stderr)
    assert.ok(!existsSync(target))
  })

  test("접속에 실패하면 255 와 원인 줄을 내고 아무것도 돌지 않는다", () => {
    const b = box()
    const target = write(join(b.root, "srv/backup/old/x"), "x")
    const cfg = write(join(b.root, "cfg.json"), backupConfig(b.root))
    const r = b.run(
      "remote",
      [
        "--host",
        "example-host",
        "--lock",
        join(b.root, "ops.lock"),
        "--input",
        cfg,
        "--input",
        okClearance(b.root),
        "hs_delete.ts",
        "backup",
        "--config",
        cfg,
        "--clearance",
        okClearance(b.root),
        "--apply",
        "old",
      ],
      { env: b.env({ FAKE_SSH_CODE: "255" }) },
    )
    assert.equal(r.code, 255)
    assert.match(r.stderr, /홈서버에 접속하지 못함/)
    assert.ok(existsSync(target))
  })

  test("스크립트 이름이 아니면 사용법 오류다", () => {
    const b = box()
    assert.equal(b.run("remote", ["--host", "h", "../x.ts"]).code, 2)
    assert.equal(b.run("remote", ["hs_survey.ts"]).code, 2)
  })
})
