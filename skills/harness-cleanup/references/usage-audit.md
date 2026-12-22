# 사용 기록 읽기

대화 기록에서 스킬이 실제로 어떻게 쓰였는지 보고 판정의 근거로 쓴다. `$SCRATCH` 는 세션 임시 폴더다.

```bash
node "$SKILL_DIR/scripts/extract_skill_usage.ts" --skill "$SKILL" --since "$SINCE" --out "$SCRATCH/usage" --samples 20
node "$SKILL_DIR/scripts/render_session.ts" "$SID" --from "$TS" --out "$SCRATCH/$SID.txt"
```

- 호출 수는 이 스크립트로 센다. `rg` 는 숨은 폴더를 건너뛰어 0건을 내고, 단순 검색은 같은 메시지를 여러 번 센다.
- 마찰 점수는 읽을 세션을 고르는 데만 쓴다. 평범한 말도 정정으로 세므로 판정의 근거가 되지 않는다. 점수가 낮은 세션도 섞어 읽는다.
- 마찰의 원인을 찾으면 그 세션 뒤의 커밋이 이미 고쳤는지 본다.
- 대화 기록에는 비밀값이 섞인다. 보고에는 발췌 대신 세션 id 앞 8자와 시각만 적는다.
- 다른 저장소의 지침이 원인이면 고치지 않고 보고에 그 저장소를 적는다.
- 스킬 없이 되풀이된 작업은 새 스킬 후보로 알리기만 한다.
