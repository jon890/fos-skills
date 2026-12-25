// 서버 설정의 항목이 선택이고, 오타와 틀린 값은 모두 오류인지 본다(스펙 REQ3, REQ5).

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { BACKUP, CONFIGURED_IMAGES, CONTENT_TAG, HERMES, isHostName, OWNED_IMAGE, OWNED_PATH, REPO, TOP, validate, type Json } from "../scripts/lib/server_config.ts"
import { backupRules } from "../scripts/remote_survey.ts"
import { jsonBlock } from "../scripts/server_target.ts"
import { sampleConfig } from "./server-samples.ts"

const errorOf = (cfg: unknown): string => {
  try {
    validate(cfg)
    return ""
  } catch (error) {
    return (error as Error).message
  }
}

describe("서버 설정 검사", () => {
  test("host 만 적거나 필요한 항목만 적어도 맞다", () => {
    assert.equal(errorOf({ host: "h" }), "")
    assert.equal(errorOf({ host: "h", backup: { root: "/srv/backup" } }), "")
    assert.equal(errorOf({ host: "h", hermes: { data: "~/data", delete: ["x", "{session}"], linked: ["y"] } }), "")
  })

  test("전부터 쓰던 전체 설정은 고치지 않아도 맞다(REQ5)", () => {
    assert.equal(errorOf(sampleConfig("/r")), "")
  })

  test("모르는 항목 이름은 어느 깊이에서나 오류이고 쓸 수 있는 이름을 알린다", () => {
    assert.match(errorOf({ host: "h", backups: {} }), /backups: 모르는 항목이다\. 쓸 수 있는 이름은 host, .*backup/)
    assert.match(errorOf({ host: "h", backup: { root: "/b", rule: "x" } }), /backup\.rule: 모르는 항목이다/)
    assert.match(errorOf({ host: "h", owned_images: [{ pattern: "a", owner: "b", kep: 1 }] }), /owned_images\[0\]\.kep: 모르는 항목이다/)
    assert.match(errorOf({ host: "h", checkout: "/c", configured_images: { composes: [] } }), /configured_images\.composes: 모르는 항목이다/)
  })

  test("틀린 값을 한 번에 모두 알린다", () => {
    const text = errorOf({
      host: "-oProxyCommand=x",
      lock: "ops.lock",
      daily_prune: "3시",
      repos: [],
      hermes: { data: "/d", delete: ["x"], linked: [] },
      owned_paths: [{ path: "/a/../b", owner: "x" }],
    })
    for (const key of ["host", "lock", "daily_prune", "repos", "hermes.delete", "hermes.linked", "owned_paths[0].path"]) assert.ok(text.includes(`${key}: `), `${key}: ${text}`)
  })

  test("함께 있어야 하는 항목이 빠지면 오류다", () => {
    const cases: [Json, RegExp][] = [
      [{ backup: { root: "/b", rules: "/r.md" } }, /rules 와 section 은 함께/],
      [{ backup: { root: "/b", rules: "docs/r.md", section: "s" } }, /checkout 도 적어야/],
      [{ configured_images: { compose: ["*.yaml"] } }, /configured_images: checkout 아래에서/],
    ]
    for (const [extra, reason] of cases) assert.match(errorOf({ host: "h", ...extra }), reason)
  })

  test("시스템 폴더와 홈 폴더 자체는 백업 루트로 받지 않는다", () => {
    for (const root of ["/", "~/", "~", "/home", "/etc/", "/var/lib", "/var/lib/docker", "/srv", "/root", "//srv", "/var//lib", "/./etc", "/home/me", "/var/lib/docker/volumes"])
      assert.match(errorOf({ host: "h", backup: { root } }), /backup\.root/, root)
    for (const root of ["/srv/backup", "~/backup", "/home/me/backup"]) assert.equal(errorOf({ host: "h", backup: { root } }), "", root)
  })

  test("ssh 옵션이나 공백이 든 접속 이름은 받지 않는다", () => {
    for (const name of ["web", "me@10.0.0.1", "ssh://me@web:22"]) assert.ok(isHostName(name), name)
    for (const name of ["-oX=y", "a b", "a;b", ""]) assert.ok(!isHostName(name), name)
  })
})

describe("references/server-config.md 안내(REQ6)", () => {
  const doc = readFileSync(join(import.meta.dirname, "..", "references", "server-config.md"), "utf8")

  test("안내대로 복사한 최소 설정 파일과 모두 적은 예가 검사를 통과한다", () => {
    const sample = /^ *````markdown\n([^]*?)^ *````$/m.exec(doc)![1].replace(/^ {3}/gm, "")
    assert.deepEqual(validate(jsonBlock(sample)).host, "web-1")
    const full = validate(jsonBlock(doc.slice(doc.indexOf("## 모두 적은 예"))))
    assert.deepEqual(Object.keys(full).sort(), Object.keys(TOP).sort(), "모든 항목의 예가 있다")
  })

  test("설정 항목마다 안내에 이름이 있다", () => {
    const text = doc.slice(doc.indexOf("## 항목"), doc.indexOf("## 모두 적은 예"))
    for (const fields of [TOP, OWNED_IMAGE, OWNED_PATH, REPO, BACKUP, CONFIGURED_IMAGES, CONTENT_TAG, HERMES]) for (const key of Object.keys(fields)) assert.ok(text.includes(`\`${key}\``), key)
  })

  test("보관 규칙 표의 예를 규칙으로 읽는다", () => {
    const table = /^```markdown\n(## 백업\n[^]*?)^```$/m.exec(doc)![1]
    assert.deepEqual(
      backupRules(table, "백업").map((r) => r.key),
      ["db", "release", "upgrade-{서비스}"],
    )
  })
})
