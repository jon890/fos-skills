// find_axis_candidates 가 설정 키, 훅, 스킬 파일을 근거로 후보를 내는지 본다.
// 설정 값과 훅 명령의 전체 경로는 출력에 남기면 안 된다. 그 머신에만 있는 경로이거나 비밀일 수 있다.

import assert from "node:assert/strict"
import { chmodSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { Repo, SCRIPTS_DIR } from "./helpers.ts"

function lineOf(text: string, needle: string): number {
  const index = text.split("\n").findIndex((line) => line.includes(needle))
  assert.ok(index >= 0, needle)
  return index + 1
}

function run(files: Record<string, string>, args: string[]) {
  const repo = new Repo("hc-axis-")
  for (const [rel, text] of Object.entries(files)) repo.file(rel, text)
  return { repo, done: repo.run("find_axis_candidates", args) }
}

const EMPTY = "{\n}\n"

describe("설정 키", () => {
  test("자동 메모리를 끄는 키가 있으면 그 줄을 근거로 문장을 지우라고 한다", () => {
    const settings = '{\n  "autoMemoryEnabled": false\n}\n'
    const { done } = run({ "rules.md": "자동 메모리를 쓰지 않는다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1, done.stderr)
    assert.equal(
      done.stdout,
      [
        "설정 키:",
        `settings.json:${lineOf(settings, "autoMemoryEnabled")} autoMemoryEnabled=false`,
        "settings.json language 없음",
        "settings.json env 없음",
        "settings.json permissions 없음",
        "훅:",
        "없음",
        "git 훅:",
        "디렉터리를 주지 않음",
        "후보:",
        "대상: rules.md:1",
        "축: 도구 대체",
        "판정: 제거",
        "안: 문장을 지운다. 설정이 이미 끈다",
        `근거: settings.json:${lineOf(settings, "autoMemoryEnabled")} 키 autoMemoryEnabled`,
        "등급: 도구 대체",
        "",
      ].join("\n"),
    )
  })

  test("자동 메모리 키가 없으면 그 키를 만들라고 한다", () => {
    const { done } = run({ "rules.md": "자동 메모리를 쓰지 않는다.\n", "settings.json": EMPTY }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1)
    assert.match(done.stdout, /판정: 추가\n안: autoMemoryEnabled 를 false 로 만든다\n근거: settings.json 키 autoMemoryEnabled 없음/)
  })

  test("자동 메모리 키가 켜져 있으면 false 로 두라고 한다", () => {
    const settings = '{\n  "autoMemoryEnabled": true\n}\n'
    const { done } = run({ "rules.md": "자동 메모리를 쓰지 않는다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1)
    assert.match(done.stdout, /판정: 추가\n안: autoMemoryEnabled 를 false 로 둔다\n근거: settings.json:2 키 autoMemoryEnabled/)
  })

  test("자동 메모리를 쓰라는 문장은 꺼진 키를 true 로 두라고 한다", () => {
    const settings = '{\n  "autoMemoryEnabled": false\n}\n'
    const { done } = run({ "rules.md": "자동 메모리를 사용해 프로젝트 학습 내용을 저장한다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout.includes("false 로"), false)
    assert.match(done.stdout, /판정: 추가\n안: autoMemoryEnabled 를 true 로 둔다\n근거: settings.json:2 키 autoMemoryEnabled/)
  })

  test("자동 메모리를 쓰라는 문장은 이미 켜진 키면 문장을 지우라고 한다", () => {
    const settings = '{\n  "autoMemoryEnabled": true\n}\n'
    const { done } = run({ "rules.md": "자동 메모리를 사용해 프로젝트 학습 내용을 저장한다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1)
    assert.match(done.stdout, /판정: 제거\n안: 문장을 지운다\. 설정이 이미 켠다\n근거: settings.json:2 키 autoMemoryEnabled/)
  })

  test("자동 메모리를 쓰라는 문장이고 키가 없으면 true 로 만들라고 한다", () => {
    const { done } = run({ "rules.md": "자동 메모리를 사용해 프로젝트 학습 내용을 저장한다.\n", "settings.json": EMPTY }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1)
    assert.match(done.stdout, /판정: 추가\n안: autoMemoryEnabled 를 true 로 만든다\n근거: settings.json 키 autoMemoryEnabled 없음/)
  })

  test("자동 메모리만 언급하면 끄거나 켜라는 문장인지 보류한다", () => {
    const { done } = run({ "rules.md": "자동 메모리에 학습 내용을 남긴다.\n", "settings.json": EMPTY }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1)
    assert.match(done.stdout, /판정: 보류\n안: 끄거나 켜라는 문장인지 확인한다\n근거: settings.json 키 autoMemoryEnabled 없음\n등급: 추정/)
  })

  test("자동 메모리를 쓰지 말라는 말은 켜라는 말로 보지 않는다", () => {
    const settings = '{\n  "autoMemoryEnabled": false\n}\n'
    const { done } = run({ "rules.md": "자동 메모리를 사용하지 않는다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1)
    assert.match(done.stdout, /판정: 제거\n안: 문장을 지운다\. 설정이 이미 끈다/)
  })

  test("자동 메모리를 비활성화하라는 말은 켜라는 말로 보지 않는다", () => {
    const settings = '{\n  "autoMemoryEnabled": false\n}\n'
    const { done } = run({ "rules.md": "자동 메모리를 비활성화한다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1)
    assert.match(done.stdout, /판정: 제거\n안: 문장을 지운다\. 설정이 이미 끈다/)
  })

  test("끄라는 말과 켜라는 말이 같이 있으면 보류한다", () => {
    const { done } = run({ "rules.md": "자동 메모리를 사용한다. 쓰지 않는다.\n", "settings.json": EMPTY }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1)
    assert.match(done.stdout, /판정: 보류\n안: 끄거나 켜라는 문장인지 확인한다/)
    assert.equal(done.stdout.includes("false 로"), false)
    assert.equal(done.stdout.includes("true 로"), false)
  })

  test("응답 언어 키가 한국어이면 문장을 지우고 값은 출력하지 않는다", () => {
    const settings = '{\n  "language": "ko-KR"\n}\n'
    const { done } = run({ "rules.md": "응답은 한국어로 쓴다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1)
    assert.match(done.stdout, /판정: 제거\n안: 문장을 지운다\. language 가 응답 언어를 정한다\n근거: settings.json:2 키 language/)
    assert.equal(done.stdout.includes("ko-KR"), false)
  })

  test("응답 언어 키가 한국어가 아니면 문장을 지우지 않고 값도 출력하지 않는다", () => {
    const settings = '{\n  "language": "English"\n}\n'
    const { done } = run({ "rules.md": "응답은 한국어로 쓴다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout.includes("문장을 지운다. language 가 응답 언어를 정한다"), false)
    assert.equal(done.stdout.includes("English"), false)
    assert.match(done.stdout, /판정: 추가\n안: language 키를 한국어로 둔다\n근거: settings.json:2 키 language/)
  })

  test("응답 언어 키가 없으면 키를 만들라고 한다", () => {
    const { done } = run({ "rules.md": "응답은 한국어로 쓴다.\n", "settings.json": EMPTY }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.match(done.stdout, /판정: 추가\n안: language 키를 만든다\n근거: settings.json 키 language 없음/)
  })

  test("환경 변수 키가 있으면 그 줄을 근거로 하고 값은 출력하지 않는다", () => {
    const settings = '{\n  "env": {\n    "FOO": "super-secret-value"\n  }\n}\n'
    const { done } = run({ "rules.md": "환경 변수 `FOO` 를 셸에 넣는다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1)
    assert.match(done.stdout, new RegExp(`근거: settings.json:${lineOf(settings, '"FOO"')} 키 env\\.FOO`))
    assert.match(done.stdout, /판정: 제거\n안: 문장을 지운다\. env\.FOO 키가 있다/)
    assert.equal(done.stdout.includes("super-secret-value"), false)
  })

  test("환경 변수 키가 없으면 만들라고 한다", () => {
    const { done } = run({ "rules.md": "환경 변수 `FOO` 를 셸에 넣는다.\n", "settings.json": EMPTY }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.match(done.stdout, /판정: 추가\n안: env\.FOO 키를 만든다\n근거: settings.json 키 env\.FOO 없음/)
  })

  test("환경 변수 출력 금지는 키가 있어도 문장을 지우라고 하지 않는다", () => {
    const settings = '{\n  "env": {\n    "API_TOKEN": "super-secret-value"\n  }\n}\n'
    const { done } = run({ "rules.md": "환경 변수 API_TOKEN 을 출력하지 않는다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1, done.stdout)
    assert.equal(done.stdout.includes("문장을 지운다. env.API_TOKEN 키가 있다"), false)
    assert.equal(done.stdout.includes("super-secret-value"), false)
    assert.match(done.stdout, /판정: 보류\n안: env 키는 이 문장을 대신하지 않는다/)
    assert.match(done.stdout, new RegExp(`근거: settings.json:${lineOf(settings, '"API_TOKEN"')} 키 env\\.API_TOKEN`))
  })

  test("환경 변수를 넣지 말라는 문장은 키가 없어도 만들라고 하지 않는다", () => {
    const { done } = run({ "rules.md": "환경 변수 `FOO` 를 셸에 넣지 않는다.\n", "settings.json": EMPTY }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout.includes("env.FOO 키를 만든다"), false)
    assert.match(done.stdout, /판정: 보류\n안: env 키는 이 문장을 대신하지 않는다\n근거: settings.json 키 env\.FOO 없음/)
  })

  test("권한 목록에 있는 경로를 금지하면 그 항목을 근거로 한다", () => {
    const settings = '{\n  "permissions": {\n    "deny": ["Read(.secrets/**)"]\n  }\n}\n'
    const { done } = run({ "rules.md": ".secrets 경로는 읽지 않는다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1)
    assert.match(done.stdout, /판정: 제거\n안: 문장을 지운다\. permissions 항목이 있다/)
    assert.match(done.stdout, new RegExp(`근거: settings.json:${lineOf(settings, '"deny"')} 키 permissions\\.deny Read\\(\\.secrets/\\*\\*\\)`))
  })

  test("권한 허용 항목은 금지 문장을 지우는 근거가 아니다", () => {
    const settings = '{\n  "permissions": {\n    "allow": ["Read(.secrets/**)"]\n  }\n}\n'
    const { done } = run({ "rules.md": ".secrets 경로는 읽지 않는다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1, done.stdout)
    assert.equal(done.stdout.includes("문장을 지운다. permissions 항목이 있다"), false)
    assert.match(done.stdout, /판정: 보류\n안: allow 항목은 금지를 대신하지 않는다/)
    assert.match(done.stdout, new RegExp(`근거: settings.json:${lineOf(settings, '"allow"')} 키 permissions\\.allow Read\\(\\.secrets/\\*\\*\\)`))
  })

  test("다른 동작의 금지 항목은 읽기 금지를 지우는 근거가 아니다", () => {
    const settings = '{\n  "permissions": {\n    "deny": ["Edit(.secrets/**)"]\n  }\n}\n'
    const { done } = run({ "rules.md": ".secrets 경로는 읽지 않는다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1, done.stdout)
    assert.equal(done.stdout.includes("문장을 지운다. permissions 항목이 있다"), false)
    assert.match(done.stdout, /판정: 보류\n안: deny 항목의 동작이 그 금지와 같은지 확인한다/)
    assert.match(done.stdout, new RegExp(`근거: settings.json:${lineOf(settings, '"deny"')} 키 permissions\\.deny Edit\\(\\.secrets/\\*\\*\\)`))
  })

  test("같은 동작의 금지 항목은 그 문장을 지우는 근거로 쓴다", () => {
    const settings = '{\n  "permissions": {\n    "deny": ["Edit(.secrets/**)"]\n  }\n}\n'
    const { done } = run({ "rules.md": ".secrets 경로는 쓰지 않는다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1, done.stdout)
    assert.match(done.stdout, /판정: 제거\n안: 문장을 지운다\. permissions 항목이 있다/)
    assert.match(done.stdout, new RegExp(`근거: settings.json:${lineOf(settings, '"deny"')} 키 permissions\\.deny Edit\\(\\.secrets/\\*\\*\\)`))
  })

  test("허용과 금지가 같이 겹치면 금지 항목만 지우는 근거로 쓴다", () => {
    const settings = '{\n  "permissions": {\n    "allow": ["Read(.secrets/**)"],\n    "deny": ["Read(.secrets/**)"]\n  }\n}\n'
    const { done } = run({ "rules.md": ".secrets 경로는 읽지 않는다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1, done.stdout)
    assert.equal(done.stdout.includes("allow 항목은 금지를 대신하지 않는다"), false)
    assert.match(done.stdout, /판정: 제거\n안: 문장을 지운다\. permissions 항목이 있다/)
    assert.match(done.stdout, new RegExp(`근거: settings.json:${lineOf(settings, '"deny"')} 키 permissions\\.deny Read\\(\\.secrets/\\*\\*\\)`))
  })

  test("금지 문장과 겹치는 권한 항목이 없으면 권한 후보는 없다", () => {
    const settings = '{\n  "permissions": {\n    "deny": ["Read(.secrets/**)"]\n  }\n}\n'
    const { done } = run({ "rules.md": "오늘 할 일은 코드 리뷰다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 0, done.stdout)
    assert.match(done.stdout, /후보:\n없음/)
    assert.match(done.stdout, /permissions\.deny 1건/)
  })

  test("두 번째 설정 파일에만 있는 키를 근거로 쓴다", () => {
    const local = '{\n  "autoMemoryEnabled": false\n}\n'
    const { done } = run({ "rules.md": "자동 메모리를 쓰지 않는다.\n", "main.json": EMPTY, "local.json": local }, ["--rules", "rules.md", "--settings", "main.json", "--settings", "local.json"])
    assert.match(done.stdout, /근거: local\.json:2 키 autoMemoryEnabled/)
    assert.match(done.stdout, /local\.json:2 autoMemoryEnabled=false/)
  })
})

describe("훅", () => {
  test("비밀값 훅이 있으면 문장을 지우고 명령의 파일 이름만 보여 준다", () => {
    const settings =
      '{\n  "hooks": {\n    "PreToolUse": [\n      {\n        "matcher": "Bash",\n        "hooks": [\n          { "type": "command", "command": "node /tmp/hidden/secret-guard.ts" }\n        ]\n      }\n    ]\n  }\n}\n'
    const line = lineOf(settings, "secret-guard.ts")
    const { done } = run({ "rules.md": "비밀값이 든 파일은 출력하지 않는다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.code, 1, done.stdout)
    assert.match(done.stdout, new RegExp(`근거: settings.json:${line} 훅 PreToolUse Bash secret-guard.ts`))
    assert.match(done.stdout, /판정: 제거\n안: 문장을 지운다\. PreToolUse 훅이 있다/)
    assert.equal(done.stdout.includes("/tmp/hidden"), false)
  })

  test("비밀값 훅이 없으면 PreToolUse 훅을 만들라고 한다", () => {
    const { done } = run({ "rules.md": "비밀값이 든 파일은 출력하지 않는다.\n", "settings.json": EMPTY }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.match(done.stdout, /판정: 추가\n안: PreToolUse 훅을 만든다\n근거: settings.json 훅 PreToolUse 없음/)
  })

  test("sync 스크립트 훅이 있으면 문장을 지우라고 한다", () => {
    const settings = '{\n  "hooks": {\n    "PreToolUse": [\n      { "hooks": [{ "type": "command", "command": "node run-sync.ts" }] }\n    ]\n  }\n}\n'
    const { done } = run({ "rules.md": "sync 스크립트 실행은 훅이 맡는다.\n", "settings.json": settings }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.match(done.stdout, /판정: 제거\n안: 문장을 지운다\. PreToolUse 훅이 있다/)
    assert.match(done.stdout, new RegExp(`근거: settings.json:${lineOf(settings, "run-sync.ts")} 훅 PreToolUse run-sync.ts`))
  })

  test("commit-msg 훅이 있으면 그 파일을 근거로 문장을 지우라고 한다", () => {
    const repo = new Repo("hc-axis-")
    repo.file("rules.md", "커밋 메시지의 금지어는 검사로 막는다.\n")
    repo.file("settings.json", EMPTY)
    chmodSync(repo.file("githooks/commit-msg", "#!/bin/sh\n"), 0o755)
    const done = repo.run("find_axis_candidates", ["--rules", "rules.md", "--settings", "settings.json", "--git-hooks", "githooks"])
    assert.match(done.stdout, /판정: 제거\n안: 문장을 지운다\. git 훅이 있다\n근거: githooks\/commit-msg:1 훅 commit-msg/)
  })

  test("commit-msg 훅이 없으면 만들라고 한다", () => {
    const { done } = run({ "rules.md": "커밋 메시지의 금지어는 검사로 막는다.\n", "settings.json": EMPTY, "githooks/pre-push": "" }, [
      "--rules",
      "rules.md",
      "--settings",
      "settings.json",
      "--git-hooks",
      "githooks",
    ])
    assert.match(done.stdout, /판정: 추가\n안: git 훅을 만든다\. 이름은 commit-msg 다\n근거: git 훅 commit-msg 없음/)
  })

  test("git 훅 디렉터리를 주지 않으면 보류하고 추정으로 적는다", () => {
    const { done } = run({ "rules.md": "커밋 메시지의 금지어는 검사로 막는다.\n", "settings.json": EMPTY }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.match(done.stdout, /판정: 보류\n안: git 훅 디렉터리를 주지 않았다\n근거: git 훅 commit-msg 목록 없음\n등급: 추정/)
  })

  test("코드 블록 안의 말은 후보로 내지 않는다", () => {
    const rules = "자동 메모리를 쓰지 않는다.\n\n```\n자동 메모리를 쓰지 않는다.\n```\n"
    const { done } = run({ "rules.md": rules, "settings.json": EMPTY }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(done.stdout.match(/대상: /g)?.length, 1)
    assert.match(done.stdout, /대상: rules.md:1/)
  })
})

describe("스킬 소유", () => {
  const paragraphs = [
    "브라우저 로그인은 저장된 세션을 쓴다.",
    "보고서 형식은 HTML 한 파일이다.",
    "orch 요청 호칭은 업무 번호를 앞에 둔다.",
    "두레이 본문 수정은 양식을 유지한다.",
    "인스턴스 분배는 설정 값으로만 한다.",
    "승인 카드에 답장 초안을 남긴다.",
  ]
  const skills = {
    "skills/browser/SKILL.md": "# browser\n\n탭을 닫는다.\n",
    "skills/report/SKILL.md": "# report\n\n탭을 연다.\n",
    "skills/orch/SKILL.md": "# orch\n\n작업을 나눈다.\n",
    "skills/dooray-task/SKILL.md": "# dooray\n\n댓글을 남긴다.\n",
    "skills/dooray-inbox/SKILL.md": "# inbox\n\n알림을 본다.\n",
  }

  test("같은 구가 없는 스킬은 옮기는 요청을 내고 스킬 파일을 근거로 적는다", () => {
    const { done } = run({ "rules.md": `${paragraphs.join("\n\n")}\n`, "settings.json": EMPTY, ...skills }, ["--rules", "rules.md", "--settings", "settings.json", "--skills", "skills"])
    assert.equal(done.code, 1, done.stdout)
    for (const evidence of [
      "skills/browser/SKILL.md:1 같은 규칙 없음",
      "skills/report/SKILL.md:1 같은 규칙 없음",
      "skills/orch/SKILL.md:1 같은 규칙 없음",
      "skills/dooray-task/SKILL.md:1 같은 규칙 없음",
      "skills/dooray-inbox/SKILL.md:1 같은 규칙 없음",
    ]) {
      assert.ok(done.stdout.includes(evidence), evidence)
    }
    assert.equal(done.stdout.match(/안: 스킬로 옮기는 요청을 낸다/g)?.length, paragraphs.length)
    assert.match(done.stdout, /축: 스킬 소유/)
    assert.match(done.stdout, /등급: 실측/)
  })

  test("스킬에 같은 구가 있으면 그 줄을 근거로 개인 지침에서 지울지 묻는다", () => {
    const skill = "# browser\n\n브라우저 로그인은 세션을 다시 쓴다.\n"
    const { done } = run({ "rules.md": "브라우저 로그인은 저장된 세션을 쓴다.\n", "settings.json": EMPTY, "skills/browser/SKILL.md": skill }, [
      "--rules",
      "rules.md",
      "--settings",
      "settings.json",
      "--skills",
      "skills",
    ])
    assert.match(done.stdout, new RegExp(`판정: 제거\n안: 그 줄이 같은 규칙이면 개인 지침에서 지운다\n근거: skills/browser/SKILL.md:${lineOf(skill, "로그인")}`))
  })

  test("스킬 폴더가 없으면 그 경로를 근거로 옮기라고 한다", () => {
    const { done } = run({ "rules.md": "브라우저 로그인은 저장된 세션을 쓴다.\n", "settings.json": EMPTY, "skills/readme.md": "" }, [
      "--rules",
      "rules.md",
      "--settings",
      "settings.json",
      "--skills",
      "skills",
    ])
    assert.match(done.stdout, /판정: 추가\n안: 스킬로 옮기는 요청을 낸다\n근거: skills\/browser\/SKILL.md 없음/)
  })

  test("스킬 디렉터리를 주지 않으면 보류하고 추정으로 적는다", () => {
    const { done } = run({ "rules.md": "브라우저 로그인은 저장된 세션을 쓴다.\n", "settings.json": EMPTY }, ["--rules", "rules.md", "--settings", "settings.json"])
    assert.match(done.stdout, /판정: 보류\n안: 스킬 디렉터리를 주지 않았다\n근거: 스킬 browser 대조 없음\n등급: 추정/)
  })
})

describe("사용법", () => {
  test("인자가 없으면 사용법 오류 2", () => {
    const repo = new Repo("hc-axis-")
    const done = repo.run("find_axis_candidates", [])
    assert.equal(done.code, 2)
    assert.match(done.stderr, /find_axis_candidates.ts: error:/)
    assert.equal(done.stdout, "")
  })

  test("도움말은 0 이고 사용법을 보여 준다", () => {
    const repo = new Repo("hc-axis-")
    const done = repo.run("find_axis_candidates", ["--help"])
    assert.equal(done.code, 0)
    assert.match(done.stdout, /사용법:/)
    assert.equal(done.stderr, "")
  })

  test("없는 파일과 깨진 JSON 은 2", () => {
    const repo = new Repo("hc-axis-")
    const missing = repo.run("find_axis_candidates", ["--rules", "nope.md", "--settings", "settings.json"])
    assert.equal(missing.code, 2)
    assert.match(missing.stderr, /파일이 없다: nope.md/)
    repo.file("rules.md", "본문\n")
    repo.file("settings.json", "{")
    const bad = repo.run("find_axis_candidates", ["--rules", "rules.md", "--settings", "settings.json"])
    assert.equal(bad.code, 2)
    assert.match(bad.stderr, /JSON 이 아니다: settings.json/)
  })

  test("스크립트 소스에 사용자 홈 경로를 적지 않는다", () => {
    const source = readFileSync(join(SCRIPTS_DIR, "find_axis_candidates.ts"), "utf8")
    assert.equal(source.includes("/Users/"), false)
    assert.equal(source.includes("process.env"), false)
    assert.equal(source.includes("homedir"), false)
  })
})
