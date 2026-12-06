# QuestBoard Code Map Web UI 품질 검증 인수인계

상태: backend/data contract 검증 완료 / Web UI acceptance가 다음 작업
날짜: 2026-10-04
기준 branch: `main`
기준 HEAD: `0efe7050b22be2d56cfd90771ae7ef3e7e97de96`
QuestBoard project id: `350d266c-a8f6-4235-926f-e403f4c125b3`
Managed MCP: `kalstein27-questboard-6d63c537be`

## Goal

Code Map의 backend/data 품질 검증은 대부분 완료됐다.

다음 QuestBoard 세션의 목표는 새로운 backend 기능을 파는 것이 아니라, 실제 Web UI에서 사람이 사용하는 경로를 브라우저로 밟아 다음을 acceptance 하는 것이다.

- Code → Flow → Task → Code 왕복
- Code inspector / hierarchy / relation navigation
- CodeScope 표시와 stale/relink UX
- Manual relation 표시
- Investigation Sync preview/apply 표시
- desktop / iPad·narrow layout에서 선택·강조·drawer/sheet가 깨지지 않는지

제품 원칙은 `docs/QUESTBOARD-PROJECT-PLAN.ko.md`의 continuity-first, minimal-outside/dense-inside를 유지한다. Code/Flow/Quest 세 topology를 하나로 합치지 않는다.

## Now

### Repository

- branch: `main`
- HEAD: `0efe7050b22be2d56cfd90771ae7ef3e7e97de96`
- upstream: `origin/main`
- ahead/behind: 0/0
- 이 인계서 작성 전 기존 dirty:
  - `docs/QUESTBOARD-AGENT-MCP-PATH-HANDOFF-20260930.ko.md`
- 위 기존 dirty는 다른 작업이다. reset/checkout/clean/delete/revert 하지 않는다.
- commit/push는 하지 않았다.

### Managed QuestBoard

Managed QuestBoard는 이전 `b49b9bb...`에서 최신 `0efe705...`로 업데이트했고 현재 정상이다.

- MCP process: running
- managed service: running
- health: HTTP 200
- current managed commit: `0efe7050b22be2d56cfd90771ae7ef3e7e97de96`

업데이트 전 service가 포트 충돌로 degraded였고 구버전에서 Investigation cleanup 경로가 `NOT_IMPLEMENTED`를 반환한 적이 있다. 업데이트/restart 후 해당 정식 경로는 정상 동작했다. 현재는 이 과거 장애를 다시 디버깅할 이유가 없다.

## Current Code Map live state

마지막 live 재확인 기준:

- enabled: true
- available: true
- indexed: true
- provider: `scip-typescript 0.4.0`
- snapshotSource: `fresh-index`
- freshness: `current`
- health: `healthy`
- degraded: false
- semanticCoverage: `partial`
- nodes: **29,803**
- relations: **80,536**
- architecture projection: **useful**
  - groups: 4
  - relations: 3

언어별 핵심:

- TypeScript: discovered 325 / eligible 141 / indexed 141 / excluded 184 (`provider_project_scope`) / semantic complete
- JavaScript: 12 / 12 / 12 / semantic complete
- C#, PowerShell, Shell, Swift: 파일은 보이지만 trusted semantic provider가 없어 semantic unavailable
- unknown inventory는 유지되며 semantic `not_applicable`

따라서 전체 `semanticCoverage=partial`은 TS/JS indexing 누락 때문이 아니다.

## Backend/data 검증 완료 항목

### 1. Full indexing / coverage

- full refresh 성공
- TS/JS eligible semantic files 전부 indexed
- raw Code Map과 architecture projection을 별도 품질 축으로 확인
- callers / callees / references / neighborhood bounded query 실측
- `registerTools()`, `createHttpServer()` 등 실제 symbol 관계 샘플 확인

### 2. CodeScope round-trip

실제 Task에 raw `code:node:*` binding을 임시 attach/detach했다.

- attach → active
- filtered read 정상
- detach → binding 0건
- 재인덱싱 중에도 stable node identity는 active 유지

### 3. CodeScope stale / relink safety

임시 probe source를 만들고 binding 후 source를 제거해 실제 stale을 만들었다.

- `state=stale`
- `staleReason=target_missing`
- unique relink 후보가 없을 때 `code_scope_relink_unavailable`
- fuzzy guess로 다른 symbol에 붙지 않음
- 임시 binding 제거 후 0건 복구

Positive relink는 regression에서 확인했다.

- canonical identity relink
- path + signature fallback
- conservative / unique-candidate-only contract

### 4. Manual Code Map relation lifecycle

임시 endpoint와 manual relation으로 실제 CRUD/persistence/stale을 검증했다.

- Create → active
- Read → `provenance=manual`
- Update → revision 1 → 2
- 재인덱싱 → 같은 relation id / revision / manual provenance 유지
- endpoint 삭제 후 재인덱싱 → `state=stale`, `staleReason=to_missing`
- fuzzy relink 없음
- Delete 후 `manualRelations=[]`

현재 manual relation은 **0건**이다.

### 5. Investigation Sync

실제 architecture projection을 Investigation graph에 apply했다.

생성/유지 대상:

- HTTP API
- Agent / MCP
- Application Service
- Repository Contract

관계:

- HTTP API → Application Service: `invokes`
- Agent / MCP → Application Service: `invokes`
- Application Service → Repository Contract: `depends_on_contract`

apply 직후에는 4 nodes / 3 relations 모두 unchanged까지 확인했다.

generated node 삭제 시 binding을 없애는 것이 아니라 `detached`로 보존하는 계약도 실제 확인했고, `recreateDetached=true`로 정상 복구했다.

중요: sync binding 자체를 완전히 forget/delete하는 public API는 현재 없다. DB를 직접 지우지 말 것.

## 현재 Investigation Sync preview 주의사항

이 인계서 작성 직전 최신 preview는 이전 apply 이후 source evidence가 바뀌어 다음 상태다.

Nodes:
- unchanged: 2
- evidence_changed: 2
- stale: 0
- detached: 0

Relations:
- unchanged: 1
- evidence_changed: 2
- stale: 0
- detached: 0
- blocked: 0

현재 projection fingerprint:

`4d9372e4b5424864bdaddd96b8572c7f59306a1eef6f471fb53bc92a9de5fbbb`

이는 graph topology가 깨진 것이 아니라 최신 index의 evidence fingerprint가 기존 synced Investigation evidence보다 새로워진 상태다.

**UI acceptance 첫 항목으로 이 preview를 실제 Web에서 확인하는 것이 좋다.**

Apply할 경우 반드시 Web이 방금 보여준 fresh preview의 exact fingerprint를 사용해야 한다. 오래된 fingerprint를 복사해 적용하지 않는다.

## Regression evidence

마지막 QuestBoard 전체 test:

- `npm test`
- **204 tests / 204 pass / 0 fail**

포함된 주요 regression:

- actual SCIP E2E
- HTTP/MCP Code Map parity
- Investigation sync transaction/idempotency/rollback
- CodeScope persistence
- conservative relink
- Manual relation stale/fail-closed
- Code ↔ Flow 관련 Web contract
- managed service / daemon identity

Backend 로직이 의심되지 않는 한 이 전체 suite를 매 UI 클릭마다 반복할 필요는 없다.

## Next: Web UI acceptance

### A. Code surface 기본 탐색

실브라우저에서 Code 화면을 연다.

확인:

1. loading → indexed 상태가 자연스럽게 전환되는지
2. source tree가 directory/file hierarchy로 보이는지
3. 검색에서 exact symbol이 enclosing match보다 우선되는지
4. `registerTools` 같은 symbol 선택 시 inspector가 정확한 path/location을 보여주는지
5. callers / callees / references 이동 시 선택 symbol이 어긋나지 않는지
6. provider provenance와 manual provenance를 혼동하지 않는지
7. architecture lens가 raw `code:node:*`와 derived `code-map:node:*`를 UI에서도 뒤섞지 않는지

### B. Code → Flow round-trip

현재 Investigation Sync preview에 evidence_changed가 있으므로 좋은 acceptance fixture다.

확인:

1. Code 화면에서 Sync preview 진입
2. 4 architecture nodes / 3 relations 표시
3. 현재 evidence_changed가 사용자에게 오류처럼 과장되지 않고 “업데이트 가능한 evidence”로 이해되는지
4. Apply 전에 변경 범위를 사용자가 알 수 있는지
5. Apply 후 Flow에서 기존 architecture node가 중복 생성되지 않는지
6. 동일 node가 focus/highlight 되는지
7. Code로 돌아왔을 때 선택 문맥이 자연스럽게 이어지는지

Apply를 실제 수행했다면 다시 preview하여 모두 unchanged인지 확인한다.

### C. Flow → Code

Flow의 synced architecture node에서 Code lens/navigation을 사용한다.

확인:

- HTTP API
- Agent / MCP
- Application Service
- Repository Contract

각 항목에서 관련 raw code로 이동할 때 무관한 symbol로 점프하지 않는지 확인한다.

특히 derived architecture ID와 raw code node ID를 동일 ID처럼 취급하지 않아야 한다.

### D. Task ↔ CodeScope UI

현재 persistent CodeScope binding은 **0건**이다.

UI acceptance용 binding이 필요하면 임시로 정확한 raw Code Map node에 attach하고 테스트 후 반드시 detach한다.

확인:

1. Task drawer에서 binding 표시
2. Code symbol/title/path가 사람이 이해할 수 있게 보이는지
3. binding 클릭 → Code 정확한 symbol
4. Code → 관련 Task 역방향 표시
5. active / stale / relinkable badge가 서로 구분되는지
6. stale에서는 자동 navigation/fuzzy navigation을 하지 않는지
7. unique candidate일 때만 Relink 버튼이 활성화되는지
8. relink 후 active 상태로 UI가 즉시 갱신되는지

stale/relink fixture를 만들기 위해 production source를 임의 rename하지 말고, 필요하면 명확한 임시 probe 파일을 만들고 끝나면 제거한다.

### E. Manual relation UI

현재 manual relation은 **0건**이다.

UI acceptance가 필요하면 임시 relation을 하나 만들고 끝나면 삭제한다.

확인:

1. manual relation이 provider-derived edge와 시각적으로/텍스트로 구분되는지
2. label/rationale 편집
3. revision update 후 UI 즉시 반영
4. endpoint missing 시 stale 표시
5. stale relation을 provider fact처럼 자동 복구하지 않는지
6. delete 후 UI에서 사라지는지

### F. 반응형 UI

최소 다음 두 viewport에서 확인:

- desktop
- iPad/narrow viewport

특히:

- Code inspector side panel ↔ mobile bottom sheet
- Flow pan/zoom과 drawer 겹침
- 긴 symbol/path overflow
- selected/highlight state
- stale/relink controls의 tap target
- scroll trapping
- drawer/sheet를 닫고 다시 열었을 때 context 유지

## Acceptance 완료 기준

다음 조건을 만족하면 Code Map 제품 품질 검증을 완료로 볼 수 있다.

- Code → Flow → Task → Code 왕복에서 잘못된 entity로 이동하지 않음
- raw Code와 architecture projection ID space가 UI에서도 혼동되지 않음
- provider relation과 manual relation provenance가 구분됨
- stale 상태가 fail-closed로 보이며 자동 fuzzy navigation 없음
- relink는 unique candidate일 때만 제공됨
- sync preview/apply가 중복 graph를 만들지 않음
- evidence_changed가 정상 update 상태로 표현됨
- desktop/mobile에서 inspector/drawer/sheet가 사용 가능
- 브라우저 console의 관련 uncaught error 없음
- 테스트 중 만든 Task/CodeScope/manual relation/probe file은 정리됨
- 기존 unrelated dirty file은 보존됨

## Guardrails

- 기존 dirty `docs/QUESTBOARD-AGENT-MCP-PATH-HANDOFF-20260930.ko.md`를 건드리지 않는다.
- unrelated working tree를 reset/checkout/clean/revert/delete 하지 않는다.
- Investigation Sync binding을 DB에서 직접 삭제하지 않는다.
- Code Map 전체 graph를 무제한 preload하지 않는다. bounded query surface를 사용한다.
- raw `code:node:*`와 architecture `code-map:node:*`를 서로 대체하지 않는다.
- stale binding/relation을 비슷한 이름의 symbol에 fuzzy relink하지 않는다.
- provider install은 별도 host approval 없이 수행하지 않는다.
- commit/push/deploy는 사용자 승인 없이 하지 않는다.
- UI 문제를 발견하면 바로 큰 리팩터링하지 말고 재현 → 최소 원인 → targeted fix → relevant regression 순서로 진행한다.

## Recommended first action

1. Web UI를 실제 브라우저로 연다.
2. Code 화면의 현재 indexed 상태와 29,803 / 80,536 snapshot을 확인한다.
3. Investigation Sync preview를 UI에서 열어 현재 2 node + 2 relation `evidence_changed`가 제대로 표현되는지 본다.
4. 그 상태에서 Code → Flow → Code 왕복부터 시작한다.

Backend 재검증부터 다시 시작하지 말고, **사용자가 실제로 밟는 UI 경로를 acceptance 하는 것**이 다음 작업이다.
