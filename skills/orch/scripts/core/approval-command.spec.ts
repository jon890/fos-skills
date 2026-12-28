// 승인과 명령을 묶는 순수 규칙을 본다. 셸 글에서 명령을 찾는 일은 hooks/block-unapproved.spec.ts 가 본다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { covers, isOptionName, isSecretArgument, isSecretAssignment, literalAt, literalWords, plainAssignment, shapeEnd, shapeWords, skipsRun, splitAssignments } from "./approval-command.ts"

const SEND = ["chat", "send"]
const call = (words: string[], env: string[] | null = [], literal = words.length) => ({ shape: SEND, env, words, literal })

test("꼴은 옵션 없이 공백 하나로 이은 낱말만 받는다", () => {
  assert.deepEqual(shapeWords("cloud deploy run"), ["cloud", "deploy", "run"])
  for (const bad of ["", " chat", "chat ", "chat  send", "chat --x", "chat;ls", "chat $X", 1, null]) assert.equal(shapeWords(bad), null, String(bad))
  assert.ok(isOptionName("--dry-run") && isOptionName("-n"))
  for (const bad of ["dry", "--", "-", "--a=1", 1]) assert.ok(!isOptionName(bad), String(bad))
})

test("꼴의 낱말 사이에 낀 옵션과 그 값은 건너뛰고, 다른 낱말이 끼면 맞지 않는다", () => {
  const end = (...words: string[]) => shapeEnd(SEND, (i) => words[i])
  assert.equal(end("chat", "send", "x"), 2)
  assert.equal(end("/opt/bin/chat", "--profile", "work", "-v", "send"), 5)
  assert.equal(end("chat", "--profile=work", "send"), 3)
  assert.equal(end("chat", "list", "send"), null)
  assert.equal(end("chat"), null)
  assert.equal(end("chats", "send"), null)
})

test("셸이 값을 바꾸지 않는 낱말만 글자 그대로로 본다", () => {
  for (const raw of ["abc", "'a $b'", '"a b"', "a\\$b", '"\\$5"', "a=1"]) assert.ok(literalAt(raw, 0), raw)
  for (const raw of ["$a", '"$a"', '"`ls`"', "`ls`", "a*", "a?", "[ab]", "{a,b}", "~/x", "a=~/x"]) assert.ok(!literalAt(raw, 0), raw)
  assert.deepEqual(literalWords(' A=\'x y\' chat send "a\\"b" c\\ d\n'), ["A=x y", "chat", "send", 'a"b', "c d"])
  for (const bad of ["", "chat send $X", "chat send; ls", "chat | send", "chat > a", "chat\nsend", "# chat"]) assert.equal(literalWords(bad), null, bad)
})

test("쓰지 않는 호출의 옵션은 켜진 것만 보고, -- 뒤의 글은 보지 않는다", () => {
  for (const words of [["--dry-run"], ["--dry-run=client"], ["--dry-run", "--", "--dry-run"]]) assert.ok(skipsRun(words, ["--dry-run"]), words.join(" "))
  for (const words of [
    ["--dry-run=false"],
    ["--dry-run", "false"],
    ["--dry-run=none"],
    ["--", "--dry-run"],
    ["--dry-runs"],
    ["dry-run"],
    ["--dry-run", "--dry-run=false"],
    ["--dry-run", "--room", "1", "--dry-run"],
  ])
    assert.ok(!skipsRun(words, ["--dry-run"]), words.join(" "))
})

test("앞부분의 낱말이 처음부터 모두 같고 대상이 있어야 맞는다", () => {
  const bound = ["chat", "send", "--room", "1"]
  assert.ok(covers(bound, call([...bound, "--text", "x"])))
  assert.ok(covers(bound, call(["/opt/bin/chat", "send", "--room", "1"])))
  for (const words of [
    ["chat", "send", "--room", "12"],
    ["chat", "send"],
    [...bound, "--room", "2"],
    [...bound, "--room=2"],
    ["chat", "send", "--text", "x", "--room", "1"],
  ])
    assert.ok(!covers(bound, call(words)), words.join(" "))
  // 붙여 쓴 짧은 옵션도 같은 옵션이다
  assert.ok(!covers(["chat", "send", "5", "-R", "a"], call(["chat", "send", "5", "-R", "a", "-Rb"])))
  for (const target of [["--room=1"], ["--room", "-100"]]) assert.ok(covers([...SEND, ...target], call([...SEND, ...target, "--text", "x"])), target.join(" "))
  // 대상이 없는 앞부분은 명령 전체가 같을 때만 맞는다
  assert.ok(covers(["chat", "send"], call(["chat", "send"])))
  assert.ok(!covers(["chat", "send"], call(["chat", "send", "1"])))
  assert.ok(!covers(["chat", "send", "--force"], call(["chat", "send", "--force", "1"])))
  // 값을 알 수 없는 낱말까지는 견줄 수 없다
  assert.ok(!covers(bound, call(bound, [], 3)))
})

test("앞에 붙은 환경 변수도 같아야 하고, 이름이 비밀값인 변수는 견주지 않는다", () => {
  const bound = ["HOST=a", "chat", "send", "1"]
  const words = ["chat", "send", "1"]
  assert.ok(covers(bound, call(words, ["HOST=a"])))
  assert.ok(!covers(bound, call(words, ["HOST=b"])))
  assert.ok(!covers(bound, call(words)))
  assert.ok(!covers(words, call(words, ["HOST=a"])))
  assert.ok(!covers(words, call(words, null)))
  assert.deepEqual(splitAssignments(["HOST=a", "API_KEY=x", "DB_URL=pg://u:p@w@h/d", "GH_PAT=x", "MONKEY=1", "chat", "B=2"]), {
    env: ["HOST=a", "DB_URL=pg://u:***@h/d", "MONKEY=1"],
    words: ["chat", "B=2"],
  })
})

test("비밀값이 든 인자를 옵션의 이름과 주소의 비밀번호로 가려낸다", () => {
  for (const word of [
    "--token",
    "--api-key=x",
    "--db-password",
    "https://me:pw@host/a",
    "https://fake@host/a",
    "https://fake:x@host",
    "redis://fake@host",
    "API_KEY=x",
    "--env=A=1,DB_PASS=x",
    "Authorization: Basic x",
    "X-Auth-Token: x",
    "https://h/a?token=x",
    '{"token":"x"}',
  ])
    assert.ok(isSecretArgument(word), word)
  for (const word of [
    "--room",
    "--author",
    "--key",
    "--keyword",
    "--env=A=1",
    "인증 헤더",
    "token",
    "https://host:80/a@b",
    "https://host/a?page=1",
    "ssh://git@host/a",
    "git@host:a/b",
    "https://git@host/a",
    "-k",
  ])
    assert.ok(!isSecretArgument(word), word)
})

test("환경 변수의 값에서 인증 정보만 가리고 서버와 경로는 남긴다", () => {
  for (const [value, plain] of [
    ["https://fake@host/a", "https://***@host/a"],
    ["https://fake:x-oauth@host/a", "https://***:***@host/a"],
    ["https://host/a?token=fake&page=1", "https://host/a?token=***&page=1"],
    ["https://host/a?page=1&api-key=fake#top", "https://host/a?page=1&api-key=***#top"],
    ["https://host/a#access_token=fake", "https://host/a#access_token=***"],
    ["pg://app:fa@ke@host/db", "pg://app:***@host/db"],
    ["redis://fake@host", "redis://***@host"],
    ["pg://u:fake@a/x,pg://u:fake@b/x", "pg://u:***@a/x,pg://u:***@b/x"],
    ["jdbc:x://host/db;user=app;password=fake,1;ssl=true", "jdbc:x://host/db;user=app;password=***;ssl=true"],
    ["host=a password=fake port=1", "host=a password=*** port=1"],
    ["A=1,DB_PASS=fake,B=2", "A=1,DB_PASS=***,B=2"],
    // 비밀값이 아니면 그대로 둔다
    ["ssh://git@host/a", "ssh://git@host/a"],
    ["ssh://deploy@host/a", "ssh://deploy@host/a"],
    ["https://git@host/a", "https://git@host/a"],
    ["https://host:80/a@b", "https://host:80/a@b"],
    ["auth:8080", "auth:8080"],
    ["https://host/a?page=1", "https://host/a?page=1"],
    ["", ""],
  ]) {
    assert.equal(plainAssignment(`URL=${value}`), `URL=${plain}`)
    // 승인 파일에 적은 글을 다시 넣어도 같다
    assert.equal(plainAssignment(`URL=${plain}`), `URL=${plain}`)
  }
})

test("어디까지가 비밀값인지 알 수 없는 환경 변수가 있으면 서버가 같아도 달라도 맞지 않는다", () => {
  const words = ["chat", "send", "1"]
  for (const value of [
    "pg://u:fa/ke@host/db",
    "password='fa ke' host=a",
    "A=1,DB_PASS=fa,ke",
    "Authorization: Bearer fake",
    '{"token":"fake","host":"a"}',
    "password: fake",
    "--room 1 --token fake",
  ]) {
    const one = `CONFIG=${value}`
    assert.equal(plainAssignment(one), null, value)
    assert.equal(splitAssignments(["HOST=a", one, ...words]).env, null)
    for (const given of [
      [one, ...words],
      ["env", one, ...words],
    ])
      for (const env of [[], [one], ["CONFIG=***"], null]) assert.ok(!covers(given, call(words, env)), value)
  }
  // 이름이 비밀값인 변수는 빼고 견준다
  assert.ok(isSecretAssignment('API_KEY={"token":"fake"}') && !isSecretAssignment("CONFIG=API_KEY=x"))
  assert.ok(covers(['API_KEY={"token":"fake"}', ...words], call(words)))
})

test("아주 긴 값에서도 비밀값을 가리는 시간이 제곱으로 늘지 않는다", () => {
  const started = performance.now()
  for (const unit of ["a", "a://", "://a:b/", "a=", "?a=", "token=x&", "'", ' "a', "x:y@"]) plainAssignment(`A=${unit.repeat(Math.floor(190_000 / unit.length))}`)
  assert.ok(performance.now() - started < 3_000)
})
