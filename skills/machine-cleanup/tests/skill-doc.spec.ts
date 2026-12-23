// SKILL.md 의 「개인 오버레이」 와 「대상 컴퓨터」 절이 스펙의 절차를 갖는지 본다(스펙 REQ2, REQ3).

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"

const skill = readFileSync(join(import.meta.dirname, "..", "SKILL.md"), "utf8")

// 문서의 `## 제목` 절 본문
const section = (heading: string): string => {
  const lines = skill.split("\n")
  const start = lines.indexOf(`## ${heading}`)
  assert.ok(start >= 0, `${heading} 절이 없다`)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((l) => l.startsWith("## "))
  return rest.slice(0, end < 0 ? undefined : end).join("\n")
}

describe("REQ2 개인 오버레이", () => {
  test("오버레이 절이 overlay_path.ts 를 불러 고른 파일을 먼저 읽는다", () => {
    const body = section("개인 오버레이")
    assert.ok(body.includes('node "$SKILL_DIR/scripts/overlay_path.ts"'))
    assert.ok(body.includes("**먼저 읽는다**"))
    assert.ok(body.includes("~/.claude/overlays/machine-cleanup.md"))
    assert.ok(!body.includes("다음 major 에서 읽기를 끝낸다"))
    assert.ok(body.includes("**종료 코드 3 이면 정리 후보를 만들기 전에 멈춘다.**"))
  })
})

describe("REQ3 대상 컴퓨터", () => {
  const body = section("대상 컴퓨터")

  test("실행 절차보다 앞에 있다", () => {
    assert.ok(skill.indexOf("## 대상 컴퓨터") < skill.indexOf("## 실행 절차"))
  })

  test("지정한 컴퓨터를 정리하고 지정하지 않으면 이 컴퓨터이며, 정리할 대상으로 컴퓨터를 추측하지 않는다", () => {
    assert.ok(body.includes("**사용자가 지정한 컴퓨터를 정리한다.** 지정하지 않았으면 지금 이 컴퓨터다."))
    assert.ok(body.includes("다른 컴퓨터를 추측하지 않는다"))
  })

  test("절차는 운영체제로 고르고, 맞는 절차가 없으면 조사도 삭제도 하지 않는다", () => {
    assert.ok(body.includes("`references/homeserver.md`"))
    assert.match(body, /그 밖.*조사도 삭제도 하지 않고 이유를 알린다/)
  })

  test("여럿이면 컴퓨터마다 승인 질문과 전후 표를 따로 둔다", () => {
    assert.ok(body.includes("승인 질문과 정리 전후 표는 컴퓨터 이름을 붙여 따로 둔다"))
  })

  test("조사하지 못한 컴퓨터는 지우지 않고 나머지는 끝까지 정리한다", () => {
    assert.ok(body.includes("**접속하지 못했거나, 조사가 실패했거나, 리눅스 컴퓨터의 오버레이를 찾지 못했으면 그 컴퓨터에서는 아무것도 지우지 않는다.**"))
    assert.ok(body.includes("나머지 컴퓨터는 끝까지 정리하고"))
  })
})

describe("홈서버 절차(REQ3, REQ6, REQ7, REQ12)", () => {
  const doc = readFileSync(join(import.meta.dirname, "..", "references", "homeserver.md"), "utf8")
  const targets = readFileSync(join(import.meta.dirname, "..", "references", "homeserver-targets.md"), "utf8")

  test("스킬 설명에 홈서버 낱말이 있다", () => {
    const head = skill.slice(0, skill.indexOf("---", 4))
    for (const word of ["홈서버 정리", "백업 정리", "journal 정리", "Hermes 세션 정리"]) assert.ok(head.includes(word), word)
  })

  test("승인 질문은 컴퓨터마다 따로 두고, 표에 없는 용도는 지울지와 표에 올릴지를 함께 묻는다", () => {
    assert.ok(doc.includes("승인 질문은 다른 컴퓨터와 따로 둔다"))
    assert.ok(doc.includes("**표에 없는 백업 용도는 용도마다 지울지와 보관 규칙 표에 올릴지를 함께 묻는다.**"))
    assert.ok(targets.includes("**표에 없는 용도는 3단계 승인에서 용도마다 두 가지를 함께 묻는다.**"))
  })

  test("ssh 로 접속하기 전에 지정한 컴퓨터가 오버레이의 host 와 같은지 확인하고, 승인 질문에 host 를 적는다", () => {
    const check = doc.indexOf("**접속하기 전에 `$HOST` 가 사용자가 지정한 컴퓨터인지 확인한다.**")
    assert.ok(check > 0 && check < doc.indexOf('ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" true'))
    assert.ok(doc.includes("질문과 묶음 이름에 「홈서버」 와 `$HOST` 를 붙인다"))
  })

  test("이미지, 백업, 운영 checkout 은 잠금 아래에서 지우고 prune -a 와 sudo 는 스킬이 돌리지 않는다", () => {
    assert.ok(doc.includes('**Docker 이미지, 백업, 운영 checkout 의 브랜치와 워크트리는 `--lock "$LOCK"` 으로 돌린다.**'))
    assert.ok(doc.includes("**sudo 가 필요한 명령은 직접 돌리지 않는다.**"))
    assert.ok(targets.includes("**`docker image prune -a` 와 `docker system prune -a` 는 쓰지 않는다.**"))
  })

  test("실패 처리가 오버레이 없음, 접속 실패, 조사 실패를 모두 다룬다", () => {
    const fail = doc.slice(doc.indexOf("## 실패 처리"))
    for (const w of ["오버레이 없음", "접속 실패", "조사 실패", "**홈서버는 아무것도 지우지 않는다.**"]) assert.ok(fail.includes(w), w)
  })
})
