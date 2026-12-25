// fnmatchRegExp 가 Python fnmatch.fnmatchcase 와 같게 맞는지 본다. 기대값은 모두 Python 의 답이다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { fnmatchRegExp } from "./fnmatch.ts"

const matches = (name: string, glob: string) => fnmatchRegExp(glob).test(name)

test("물음표와 대괄호는 fnmatch 처럼 한 글자에 맞는다", () => {
  for (const [glob, name, other] of [
    ["v?.txt", "v1.txt", "v12.txt"],
    ["[ab].txt", "a.txt", "c.txt"],
    ["[!ab].txt", "c.txt", "a.txt"],
    // ^ 는 부정이 아니라 고를 글자다
    ["[^a].txt", "^.txt", "b.txt"],
    ["[\\d].txt", "d.txt", "1.txt"],
    // 닫히지 않은 [ 는 글자 그대로다
    ["a[b.txt", "a[b.txt", "ab.txt"],
  ]) {
    assert.equal(matches(name, glob), true, `${glob} ${name}`)
    assert.equal(matches(other, glob), false, `${glob} ${other}`)
  }
})

test("이어진 별표는 별표 하나와 같고, 대괄호 안의 별표는 글자다", () => {
  for (const [glob, name, other] of [
    ["docs/**", "docs/a/b.txt", "src/docs/a.ts"],
    ["**/*.md", "a/b/c.md", "c.md"],
    ["[*]*.txt", "*ab.txt", "ab.txt"],
  ]) {
    assert.equal(matches(name, glob), true, `${glob} ${name}`)
    assert.equal(matches(other, glob), false, `${glob} ${other}`)
  }
  assert.equal(fnmatchRegExp("a***b").source, fnmatchRegExp("a*b").source)
})

test("대괄호가 ] 로 시작하면 그 ] 는 묶음에 든 글자다", () => {
  for (const [glob, name, other] of [
    ["[]a].txt", "].txt", "b.txt"],
    ["[!]a].txt", "b.txt", "].txt"],
    // [^] 로 읽으면 모든 글자와 맞는다
    ["[!]a].txt", "b.txt", "xa].txt"],
    ["[]].txt", "].txt", "a.txt"],
    ["[!]].txt", "a.txt", "].txt"],
    ["[]-a].txt", "_.txt", "-.txt"],
  ]) {
    assert.equal(matches(name, glob), true, `${glob} ${name}`)
    assert.equal(matches(other, glob), false, `${glob} ${other}`)
  }
})

test("거꾸로 된 범위는 오류가 아니라 그 범위만 빈 묶음이다", () => {
  for (const name of ["z.txt", "a.txt", "-.txt", ".txt"]) assert.equal(matches(name, "[z-a].txt"), false, name)
  for (const name of ["z.txt", "b.txt"]) assert.equal(matches(name, "[!z-a].txt"), true, name)
  for (const [glob, name, other] of [
    ["[z-ab].txt", "b.txt", "z.txt"],
    ["[bz-a].txt", "b.txt", "a.txt"],
    ["[!z-ab].txt", "z.txt", "b.txt"],
  ]) {
    assert.equal(matches(name, glob), true, `${glob} ${name}`)
    assert.equal(matches(other, glob), false, `${glob} ${other}`)
  }
})

test("맨 앞과 맨 끝, 범위 바로 뒤의 하이픈은 글자다", () => {
  for (const [glob, name, other] of [
    ["[a-].txt", "-.txt", "b.txt"],
    ["[-a].txt", "-.txt", "b.txt"],
    ["[!-a].txt", "b.txt", "-.txt"],
    ["[a-c-e].txt", "-.txt", "d.txt"],
    // 범위의 시작이 하이픈이다
    ["[--0].txt", "..txt", "1.txt"],
  ]) {
    assert.equal(matches(name, glob), true, `${glob} ${name}`)
    assert.equal(matches(other, glob), false, `${glob} ${other}`)
  }
})

test("대괄호 안의 [ 와 ^ 와 역슬래시는 글자다", () => {
  for (const [glob, name, other] of [
    ["[[].txt", "[.txt", "a.txt"],
    ["[a[].txt", "[.txt", "b.txt"],
    ["[a^].txt", "^.txt", "b.txt"],
    ["[\\^[].txt", "[.txt", "a.txt"],
    ["[!^].txt", "a.txt", "^.txt"],
    ["[\\].txt", "\\.txt", "a.txt"],
    ["[]\\].txt", "\\.txt", "a.txt"],
    // 역슬래시부터 a 까지의 범위다
    ["[\\-a].txt", "_.txt", "-.txt"],
  ]) {
    assert.equal(matches(name, glob), true, `${glob} ${name}`)
    assert.equal(matches(other, glob), false, `${glob} ${other}`)
  }
})

test("서로게이트 쌍으로 적는 글자도 한 글자다", () => {
  for (const [glob, name, other] of [
    ["?.txt", "😀.txt", "😀😀.txt"],
    ["[😀a].txt", "😀.txt", "😁.txt"],
    ["[!a].txt", "😀.txt", "a.txt"],
    ["[😀-😂].txt", "😁.txt", "😃.txt"],
    // 코드 유닛으로 비교하면 거꾸로 된 범위로 보인다
    ["[～-😀].txt", "😀.txt", "a.txt"],
  ]) {
    assert.equal(matches(name, glob), true, `${glob} ${name}`)
    assert.equal(matches(other, glob), false, `${glob} ${other}`)
  }
})
