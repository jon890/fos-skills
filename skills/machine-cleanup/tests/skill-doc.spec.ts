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

  test("절차는 운영체제로 고르고, 다른 맥은 그 맥에서 실행하게 한다", () => {
    assert.match(body, /\| 리눅스\(SSH 로 접속하는 서버, 이 컴퓨터\) \| `references\/homeserver\.md`/)
    assert.match(body, /\| 다른 맥 \| 조사도 삭제도 하지 않고/)
    assert.ok(body.includes("서버 설정 파일은 없어도 된다"))
  })

  test("여럿이면 컴퓨터마다 승인 질문과 전후 표를 따로 둔다", () => {
    assert.ok(body.includes("승인 질문과 정리 전후 표는 컴퓨터 이름을 붙여 따로 둔다"))
  })

  test("조사하지 못한 컴퓨터는 지우지 않고 나머지는 끝까지 정리한다", () => {
    assert.ok(body.includes("**접속하지 못했거나, 조사가 실패했거나, 서버 설정에 문제가 있으면 그 컴퓨터에서는 아무것도 지우지 않는다.**"))
    assert.ok(body.includes("나머지 컴퓨터는 끝까지 정리하고"))
  })
})

describe("리눅스 절차(REQ3, REQ6, REQ7, REQ12)", () => {
  const doc = readFileSync(join(import.meta.dirname, "..", "references", "homeserver.md"), "utf8")
  const targets = readFileSync(join(import.meta.dirname, "..", "references", "homeserver-targets.md"), "utf8")

  test("스킬 설명에 서버 정리 낱말이 있다", () => {
    const head = skill.slice(0, skill.indexOf("---", 4))
    for (const word of ["서버 정리", "백업 정리", "journal 정리", "Hermes 세션 정리"]) assert.ok(head.includes(word), word)
  })

  test("승인 질문은 컴퓨터마다 따로 두고, 표에 없는 용도는 지울지와 표에 올릴지를 함께 묻는다", () => {
    assert.ok(doc.includes("승인 질문은 다른 컴퓨터와 따로 둔다"))
    assert.ok(doc.includes("**표에 없는 백업 용도는 용도마다 지울지와 보관 규칙 표에 올릴지를 함께 묻는다.**"))
    assert.ok(targets.includes("**표에 없는 용도는 3단계 승인에서 용도마다 두 가지를 함께 묻는다.**"))
  })

  test("접속 이름을 추측하지 않고, 승인 질문에 대상 이름을 적는다", () => {
    assert.ok(doc.includes("**사용자가 접속 이름을 말하지 않았으면 추측해서 접속하지 않는다.**"))
    assert.ok(doc.includes("질문과 묶음 이름에 보고의 「대상」 이름을 붙인다"))
  })

  test("삭제는 server_delete.ts 로만 하고, prune -a 와 관리자 권한 명령은 스킬이 돌리지 않는다", () => {
    assert.ok(doc.includes("**서버의 삭제는 `server_delete.ts` 로만 한다.**"))
    assert.ok(doc.includes("**관리자 권한이 필요한 명령은 직접 돌리지 않는다.** root 로 접속했어도 같다."))
    assert.ok(targets.includes("**`docker image prune -a` 와 `docker system prune -a` 는 쓰지 않는다.**"))
    const commands = [...doc.matchAll(/^```bash\n([^]*?)^```/gm)].flatMap((m) => m[1].split("\n"))
    for (const c of commands) assert.doesNotMatch(c, /^ssh |\brm -|docker |hs_delete/, c)
  })

  test("다시 받을 수 없는 이미지는 하나씩 고르게 한다", () => {
    assert.ok(doc.includes("**고르기 칸이 「하나씩」 인 이미지는 묶음으로 묻지 않는다.**"))
  })

  test("실패 처리가 설정 오류, 설정 없음, 접속 실패, 조사 실패를 모두 다룬다", () => {
    const fail = doc.slice(doc.indexOf("## 실패 처리"))
    for (const w of ["설정 형식 오류", "어느 서버의 설정인지 모름", "설정 파일 없음", "접속 실패", "조사 실패", "**그 서버는 아무것도 지우지 않는다.**"]) assert.ok(fail.includes(w), w)
  })
})
