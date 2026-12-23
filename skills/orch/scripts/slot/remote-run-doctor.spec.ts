// orch doctor 의 원격 실행 점검(remoteLines)을 본다. 스펙 docs/features/orch/machine-load/spec.md REQ14, REQ17.
// 별칭 풀이(ssh -G)는 대역 함수로 바꾼다. 접속하지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { remoteLines as doctorLines } from "../doctor/orch-doctor.ts"

let repo: string

// 하위 폴더의 gradlew 를 찾는 git 조회도 대역으로 바꾼다. 기본은 없음이다
const remoteLines = (dir: string, config: Parameters<typeof doctorLines>[1], hostnameOf: (alias: string) => string | null, wrappers: string[] = []) =>
  doctorLines(dir, config, hostnameOf, () => wrappers)

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "remote-doctor-"))
})

afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
})

test("remote 절이 없거나 틀렸으면 아무것도 내지 않는다", () => {
  assert.deepEqual(
    remoteLines(repo, {}, () => "x"),
    [],
  )
  assert.deepEqual(
    remoteLines(repo, { remote: { host: "-bad", commands: ["x"] } }, () => "x"),
    [],
  )
})

test("별칭이 ssh 설정에 없으면(hostname 이 별칭 그대로) REMOTE-ALIAS-MISSING 을 낸다", () => {
  const lines = remoteLines(repo, { remote: { host: "homeserver", commands: ["run-tests"] } }, (alias) => alias)
  assert.match(lines[0], /^REMOTE-ALIAS-MISSING homeserver: /)
  assert.ok(lines.some((line) => line.startsWith("REMOTE-READY homeserver(homeserver)")))
})

test("별칭이 풀리면 준비 목록만 내고, node 버전, lockfile 설치, 비밀값 이름, 대상 명령을 담는다", () => {
  writeFileSync(join(repo, "package-lock.json"), "{}")
  const config = { remote: { host: "homeserver", commands: ["run-tests\\.ts"], node: "22", secrets: ["GH_TOKEN"], slots: 3 } }
  const lines = remoteLines(repo, config, () => "192.168.0.10")
  assert.equal(
    lines.some((line) => line.startsWith("REMOTE-ALIAS-MISSING")),
    false,
  )
  assert.equal(lines[0].startsWith("REMOTE-READY homeserver(192.168.0.10)"), true)
  const text = lines.join("\n")
  assert.match(text, /node: 22 로 시작하는 버전/)
  assert.match(text, /npm ci --ignore-scripts/)
  assert.match(text, /GH_TOKEN 가 원격 환경에 있다/)
  assert.match(text, /대상 명령: run-tests\\\.ts \(when always, 자리 3\)/)
})

// docs/features/orch/instance-distribution/spec.md REQ10
test("remote.jdk 와 remote.browsers 를 두면 준비 목록에 JDK 주 버전과 브라우저 이름을 낸다", () => {
  const config = { remote: { host: "homeserver", commands: ["gradlew"], jdk: "21", browsers: ["chromium", "firefox"] } }
  const text = remoteLines(repo, config, () => "192.168.0.10").join("\n")
  assert.match(text, /\n {2}JDK: 주 버전 21 의 java 가 JAVA_HOME 이나 PATH 에 있다/)
  assert.match(text, /\n {2}브라우저: chromium, firefox 가 의존성의 Playwright 리비전대로/)
  assert.match(text, /npx playwright install --with-deps chromium firefox/)
})

test("remote.jdk 와 remote.browsers 가 없으면 보지 않는다고 내고, gradlew 가 없으면 Gradle 줄을 내지 않는다", () => {
  const text = remoteLines(repo, { remote: { host: "homeserver", commands: ["x"] } }, () => "192.168.0.10").join("\n")
  assert.match(text, /JDK: remote\.jdk 가 없어 JDK 버전을 보지 않는다/)
  assert.match(text, /브라우저: remote\.browsers 가 없어 브라우저를 보지 않는다/)
  assert.doesNotMatch(text, /Gradle:/)
})

test("remote.deps 를 두면 준비 목록에 폴더마다 필요한 pnpm 버전을 내고, 설치할 수 없는 폴더는 이유를 낸다", () => {
  mkdirSync(join(repo, "web"))
  writeFileSync(join(repo, "web", "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
  writeFileSync(join(repo, "web", "package.json"), '{"packageManager":"pnpm@12.25.1"}')
  const config = { remote: { host: "homeserver", commands: ["test:browser"], deps: ["web", "docs"] } }
  const text = remoteLines(repo, config, () => "192.168.0.10").join("\n")
  assert.match(text, /\n {2}의존성\(web\): pnpm 12\.25\.1 이\(packageManager 와 같은 버전\) 원격 PATH 에 있다/)
  assert.match(text, /\n {2}의존성\(docs\): 준비할 수 없어 맥에서 돈다\. lock 파일\(package-lock\.json 이나 pnpm-lock\.yaml\)이 없다/)
  assert.doesNotMatch(text, /npm ci/)
})

test("저장소 루트나 하위 폴더에 gradlew 가 있으면 Gradle 캐시와 사설 저장소 자격 증명 줄을 낸다", () => {
  const config = { remote: { host: "homeserver", commands: ["gradlew"], jdk: "17" } }
  writeFileSync(join(repo, "gradlew"), "#!/bin/sh\n")
  const root = doctorLines(repo, config, () => "192.168.0.10").join("\n")
  for (const text of [root, remoteLines(repo, config, () => "192.168.0.10", ["backend/gradlew"]).join("\n")]) {
    assert.match(text, /Gradle: 원격 ~\/\.cache\/orch-remote\/gradle\/ 에 빌드 설정별 캐시가 남는다/)
    assert.match(text, /~\/\.gradle\/gradle\.properties/)
  }
})

test("remote.jdk 나 remote.browsers 가 틀리면 준비 목록을 내지 않는다(INVALID-CONFIG 가 알린다)", () => {
  for (const bad of [{ jdk: 21 }, { jdk: "1.8" }, { jdk: "abc" }, { browsers: "chromium" }, { browsers: ["Chromium"] }, { browsers: ["chromium;rm"] }]) {
    assert.deepEqual(
      remoteLines(repo, { remote: { host: "homeserver", commands: ["x"], ...bad } }, () => "h"),
      [],
      JSON.stringify(bad),
    )
  }
})
