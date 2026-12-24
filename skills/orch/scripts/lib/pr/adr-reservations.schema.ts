// store/merge/adr-reservations.json 의 형식. 읽고 쓰는 곳은 lib/pr/reservations.ts 다.
// 모양, 읽기 함수와 잠금은 마이그레이션 예약과 같다(migration-reservations.schema.ts). 다른 점은 아래뿐이다.
//   label  `ADR-084` 처럼 접두사가 붙은 번호다. 날짜 꼴은 `ADR-YYYYMMDD` 이고 version 은 그 날짜를 숫자로 바꾼 값 하나다
//   겹침   날짜 꼴은 같은 날의 다른 설명을 허용해 (module, version) 이 겹칠 수 있다. 그때는 (module, version, name) 이 한 항목이다
// 자동 머지는 마이그레이션 예약만 읽는다. ADR 번호를 마이그레이션 번호로 세지 않게 하려고 파일을 나눴다

export const STORED = {
  path: "store/merge/adr-reservations.json",
  summary: "브랜치마다 예약한 ADR 번호를 적어 두 worker 가 같은 번호로 문서를 만들지 않게 한다.",
  cleanup: "마이그레이션 예약과 같은 때에 같은 조건으로 지운다.",
}
