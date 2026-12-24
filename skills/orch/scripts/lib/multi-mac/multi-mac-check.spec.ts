// 두 맥 경계의 설치 점검(multi-mac-check.ts)을 같은 프로세스에서 부른다. 명령이 낼 줄과 종료 코드(checkReport)를 본다.
// PATH 의 orca 자리에는 실행 권한만 준 빈 파일을 둔다. 외부 명령은 tests/fixtures/multi-mac.ts 의 가짜가 답한다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { checkReport, hooksRegistered } from "./multi-mac-check.ts"
import { inFixture, makeFixture, otherBundle, type Fixture } from "../../../tests/fixtures/multi-mac.ts"

const GUARD = import.meta.dirname

describe("두 맥 경계 설치 점검", () => {
  let fx: Fixture
  let pathValue: string
  before(() => {
    fx = makeFixture()
    const bin = join(fx.root, "bin")
    mkdirSync(bin)
    writeFileSync(join(bin, "orca"), "", { mode: 0o755 })
    pathValue = `${GUARD}:${bin}:/usr/bin`
  })
  after(() => rmSync(fx.root, { recursive: true, force: true }))

  const check = (pathOverride = pathValue) => inFixture(fx, { PATH: pathOverride, CLAUDECODE: "1" }, () => checkReport(fx.repo))

  test("설치 점검은 래퍼가 맨 앞이고 정책과 저장소 설정이 맞으면 모두 OK 다", () => {
    const done = check()
    // 테스트는 ORCH_MULTI_MAC_POLICY 로 합성 정책을 읽으므로 정책 경로 줄만 FAIL 이다
    assert.equal(done.code, 1, done.text)
    assert.deepEqual(
      done.text
        .split("\n")
        .filter((l) => l.startsWith("FAIL"))
        .map((l) => l.split(":")[0]),
      ["FAIL 정책 경로"],
    )
    assert.match(done.text, /^OK 허용 판정/m)
    assert.match(done.text, /^OK 차단 판정/m)
  })

  test("설치 점검은 저장소 설정이 옛 이름 multi-mac.json 뿐이면 그 파일을 읽고 새 이름으로 옮기라고 FAIL 로 알린다", () => {
    const fresh = join(fx.repo, ".orch", "peer-boundary.json")
    const old = join(fx.repo, ".orch", "multi-mac.json")
    renameSync(fresh, old)
    try {
      const done = check()
      assert.equal(done.code, 1, done.text)
      assert.match(done.text, /^FAIL 저장소 설정 이름: 옛 이름 .*multi-mac\.json 을 읽었다\. peer-boundary\.json 로 이름을 옮긴다/m)
      assert.match(done.text, /^OK 저장소 설정/m, "옛 이름이라도 내용은 읽어 판정을 이어 간다")
      assert.match(done.text, /^OK 허용 판정/m)
    } finally {
      renameSync(old, fresh)
    }
  })

  test("설치 점검은 저장소 설정의 새 이름과 옛 이름이 함께 있으면 새 이름만 읽고 옛 파일을 지우라고 FAIL 로 알린다", () => {
    const old = join(fx.repo, ".orch", "multi-mac.json")
    // 옛 파일은 깨진 내용으로 두어, 새 이름만 읽는다는 것을 판정 결과로 확인한다
    writeFileSync(old, "{broken")
    try {
      const done = check()
      assert.equal(done.code, 1, done.text)
      assert.match(done.text, /^FAIL 저장소 설정 이름: 새 이름과 옛 이름이 함께 있어 새 이름만 읽는다\. 옛 파일 .*multi-mac\.json 를 지운다/m)
      assert.match(done.text, /^OK 저장소 설정/m)
    } finally {
      rmSync(old, { force: true })
    }
  })

  test("저장소 설정의 새 이름이 깨졌으면 정상인 옛 이름으로 넘어가지 않고 저장소 설정을 FAIL 로 막는다", () => {
    const fresh = join(fx.repo, ".orch", "peer-boundary.json")
    const old = join(fx.repo, ".orch", "multi-mac.json")
    const saved = readFileSync(fresh, "utf8")
    writeFileSync(old, saved)
    writeFileSync(fresh, "{broken")
    try {
      const done = check()
      assert.match(done.text, /^FAIL 저장소 설정: .*peer-boundary\.json/m, done.text)
      assert.doesNotMatch(done.text, /^OK 저장소 설정/m)
      assert.doesNotMatch(done.text, /^OK 허용 판정/m)
    } finally {
      writeFileSync(fresh, saved)
      rmSync(old, { force: true })
    }
  })

  test("훅 등록 점검은 진입점과 규칙 목록에 두 맥 훅이 모두 있거나 옛 버전처럼 직접 등록했을 때만 통과한다", () => {
    const file = join(fx.root, "hooks.json")
    const registered = (script: string, rules?: { file: string }[]) => {
      const entry = (name: string) => [{ matcher: "Bash", hooks: [{ command: `node "/p/skills/orch/hooks/${name}"` }] }]
      writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: entry(script), SessionStart: entry("multi-mac-env.ts") } }))
      return hooksRegistered(file, rules)
    }
    assert.equal(registered("bash-gate.ts"), null)
    assert.equal(registered("block-cross-mac.ts", []), null)
    assert.match(registered("bash-gate.ts", [{ file: "block-direct-merge.ts" }]) ?? "", /block-cross-mac\.ts 가 없다/)
    assert.match(registered("block-direct-merge.ts") ?? "", /block-cross-mac\.ts 가 없다/)
  })

  test("hooks.json 이 비었거나 깨졌으면 점검을 멈추지 않고 읽지 못했다고 알린다", () => {
    const file = join(fx.root, "broken-hooks.json")
    for (const text of ["", '{"hooks": {', "null", '{"hooks": {"PreToolUse": {}}}', '{"hooks": {"PreToolUse": [null]}}']) {
      writeFileSync(file, text)
      assert.match(hooksRegistered(file) ?? "", /^hooks\.json 을 읽지 못했다: /)
    }
  })

  test("설치 점검은 PATH 앞쪽에 이름이 orca 인 폴더나 실행할 수 없는 파일이 있어도 그 뒤의 래퍼를 본다", () => {
    const [folder, plain] = [join(fx.root, "folder"), join(fx.root, "plain")]
    mkdirSync(join(folder, "orca"), { recursive: true })
    mkdirSync(plain)
    writeFileSync(join(plain, "orca"), "", { mode: 0o644 })
    assert.match(check(`${folder}:${plain}:${pathValue}`).text, /^OK PATH 의 orca/m)
  })

  test("설치 점검은 래퍼가 PATH 에 없으면 FAIL 이다", () => {
    const done = check(`${join(fx.root, "bin")}:/usr/bin`)
    assert.equal(done.code, 1)
    assert.match(done.text, /^FAIL PATH 의 orca/m)
  })

  test("설치 점검은 맨 앞 래퍼가 지금 설치본과 다른 버전이면 PATH 의 orca 를 FAIL 로 알린다", () => {
    const old = otherBundle(fx.root, "0.0.1")
    const done = check(`${old}:${pathValue}`)
    assert.equal(done.code, 1, done.text)
    assert.match(done.text, /^FAIL PATH 의 orca: 맨 앞 래퍼의 버전 0\.0\.1 가 지금 설치본 .* 와 다르다/m)
  })
})
