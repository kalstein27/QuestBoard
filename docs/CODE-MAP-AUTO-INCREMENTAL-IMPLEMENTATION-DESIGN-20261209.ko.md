# QuestBoard Code Map 무개입 자동 갱신 · 구현 직행 상세 설계 v1

- 날짜: 2026-12-09
- 상태: **구현 완료 (역사적 설계 문서 — 최신 동작은 `docs/AGENT-ONBOARDING.md` 참고; Windows/macOS/Linux 공통 manifest 기반 증분·PHP `indexOnly`·TS SHA-256 단축·Swift 증분·0-write cache-hit·mid-index catch-up 반영됨)**
- 상위 계획: `docs/CODE-MAP-AUTO-INCREMENTAL-INDEXING-PLAN-20261209.ko.md`
- QuestBoard 상위 Task: `<TASK_ID>`
- 기준: 현재 개발 working tree(HEAD `4c415e4`, 기존 dirty 변경 보존), `AGENTS.md`, `PERFORMANCE.md`, `docs/architecture/FOUNDATION.md`

## 0. 완료 정의와 확정된 결정

**제품 완료:** Code Map이 활성화된 프로젝트를 등록하면 사용자의 색인 버튼 조작 없이 최초 인덱싱을 시작하고, 이후 소스 저장·삭제·이름 변경·브랜치 전환·데몬 재시작에도 자동으로 최신 스냅샷에 수렴한다. 평상시 소량 수정은 실제로 수정 파일과 영향 범위만 분석한다. 수동 refresh는 고급 복구 기능으로 유지.

**두 가지 서로 다른 완료를 구분한다.**

- **중간 목표(01~02):** 사용자 조작 없이 자동으로 전체 인덱싱 가능. 이는 *자동 갱신*이지 *증분 인덱싱*이 아니다. UI/영수증에 incremental이라고 적지 않는다.
- **최종 목표(03~05):** 변경된 provider 문서와 영향을 받은 관계만 재분석하는 실제 delta를 적어도 지원되는 실사용 언어/변경 유형에서 검증. 불확실한 변화는 자동 full fallback. 언어별 미지원 부분은 대체 경로를 명시한다.

**고정 설계 결정:**
1. **수명주기 소유자 1개:** 데몬에서 `CodeMapAutoRefreshCoordinator` 하나가 프로젝트 감시/스케줄을 소유한다. MCP/HTTP/CLI에 별도 인덱싱 루프를 만들지 않는다.
2. **기존 실행기 재사용:** `CodeMapService.startRefresh`, 진행 중 동일 프로젝트 영수증, 격리 child의 단일 전역 실행열, staged→atomic publish를 재사용한다. 새 범용 큐나 DB 작업 테이블은 만들지 않는다.
3. **Manifest가 진실:** watcher 이벤트는 깨우기 신호다. 변경 목록은 저장된 baseline Manifest와 현재 Manifest의 **전체 diff**로 결정한다. 현행 상태 응답용 `changedPaths` 최대 64개는 절대 delta 입력으로 재사용하지 않는다.
4. **정확성 실패 → full:** 범위 증명 불가·Provider 미지원·설정/의존성 변경·Manifest 누락/잘림·이벤트 overflow에서 전체 인덱싱으로 전환한다. 실패한 최신 결과가 last-good을 덮어쓰지 않는다.
5. **캐시와 Flow 구분:** 자동 Code Map 갱신이 사용자 Flow/Investigation/Source Structure binding을 자동으로 apply·이동·복구할 권한은 아니다.
6. **플래그 출시:** 초기 개발/회귀 환경은 명시적 opt-in, 실사용 검증을 통과한 관리형 환경에서 기본 활성화. `QUESTBOARD_CODE_MAP_AUTO_INDEX=0`은 항상 기존 수동 경로로 복귀 가능. Code Map 자체가 disabled이면 watcher와 worker를 만들지 않는다.

## 1. 현재 코드의 실제 경계 (구현할 때 반드시 확인)

| 현재 구성 | 파일·함수 | 확인 사실 / 바꿀 경계 |
|---|---|---|
| 등록·변경 | `src/application/quest-board-service.ts`: `createProject`, `updateProject`, `editCodeMapExcludedPaths` | 프로젝트 변경은 여기서 canonical commit됨. 성공 후 알림이 필요하며 작업/DB 트랜잭션 안에서 색인하면 안 됨 |
| 실행·영수증 | `src/application/code-map-service.ts`: `startRefresh`, `#runRefreshJob`, `refreshJob`, `#refreshFence` | 프로젝트 중복 시작을 방지하지만, 작업 중 들어온 변경을 다음 실행으로 예약하는 큐는 없음 |
| source freshness | `src/application/code-map-service.ts`: `#refreshFreshness`, `changedManifestPaths` | 상태용 변경 경로 64개 상한; delta 계획에는 별도 전체 diff 필요 |
| Manifest | `src/adapters/code-intelligence/code-map-persistence.ts`: `sourceManifest`; `src/adapters/code-intelligence/file-inventory.ts`: `gitCodeMapPaths`, `safeCodeMapPath` | 파일 경로·크기·mtimeNs 기반, Git 무시·Composer vendor·symlink/보안 제외. 메인 이벤트 루프에서 반복 동기 순회 금지 |
| 격리 실행 | `src/server/code-map-isolated-refresh.ts`: `runOne`, 전역 `tail`; `src/server/code-map-index-child.ts`: `Start` | parent는 full 요청만 보내고 child도 changes를 거부. 큰 그래프 IPC 전송 없이 child가 staged snapshot을 작성 |
| Provider | `scip-provider.ts`, `scip-php-provider.ts`, `sourcekit-lsp-provider.ts`, `composite-code-intelligence-provider.ts` | 전부 `incrementalIndexing:false`; composite는 모든 provider가 true일 때만 true |
| 게시·복구 | `src/adapters/code-intelligence/code-map-persistence.ts`: `stageCodeMapSnapshot`, `publishStagedCodeMapSnapshot`, `discardStagedCodeMapSnapshot` | 마지막 성공 snapshot 보호 및 원자적 교체 유지 |
| 데몬 조립 | `src/server/main.ts` | 여기서만 자동 감시 시작·종료를 연결하고 managed health/Web/API 이후 non-blocking 시작 |
| 외부 경계 | `src/adapters/agent-tools.ts`, `src/server/http-api.ts`, `web/app.js` | 기존 수동 refresh/status는 유지. 새 자동 상태는 additive/bounded로만 추가 |

**중요한 반례:** 현재 `CodeMapService.refresh`의 `mode:"incremental"` 분기 자체는 `request.changes`와 capability를 기준으로 한다. 실제 provider가 파일 일부만 분석했다는 검증은 아니다. `scip-typescript index` CLI, PHP `Types::collect(...$files)`, Swift build-context 전체 해석이 현재 full 경로다. 기존 flag만 바꾸면 안 된다.

## 2. 01/05 · 변경 감시 + 첫 자동 인덱스 (구체 계약)

### 새 파일/변경 파일
- 새 `src/server/code-map-auto-refresh.ts`: `CodeMapAutoRefreshCoordinator` (프로젝트별 상태·watcher·타이머·실행 예약).
- 새 `src/server/code-map-manifest-scanner.ts`: async Manifest 수집/전체 diff 유틸. 기존 inventory 필터와 스코프 함수를 재사용, 구현을 임의로 다른 무시 규칙으로 분기하지 않는다.
- 수정 `src/server/main.ts`: Code Map 활성 시 coordinator 1회 생성 → 프로젝트 목록 등록 → listener/managed service 준비 후 자동 시작 → shutdown에서 stop.
- 수정 `src/application/quest-board-service.ts`: 성공한 프로젝트 create/update/exclusions 변경 직후에만 호출되는 **선택적 post-commit project-change sink**. 이미 재생된 idempotent mutation은 새로운 프로젝트 변경 이벤트를 만들지 않음. sink 실패는 프로젝트 저장을 실패 처리하지 않음.

### 감시 흐름
1. `repository.listProjects()`로 active + 유효한 `rootPath`만 등록. `realpath` canonical root를 고정. root가 없거나 권한 없음은 대기 상태와 bounded 원인 기록(전체 데몬 장애가 아님).
2. 운영체제 watcher(`node:fs.watch`의 recursive 기능이 지원되는 환경) 등록. 지원 불가/overflow/경로 미제공/원격 파일시스템은 **저빈도 async Manifest 재검사**로 전환. `node_modules`, `.git`, `dist`, `vendor`(루트 Composer), 사용자 excludedPaths·비밀 파일 제외 규칙을 통일.
3. 파일 이벤트는 `dirtyHint = true` 및 debounce만 수행. `statSync`, `git ls-files`, 전체 graph hydration을 watcher callback에서 호출하지 않음.
4. 이벤트가 안정된 뒤 async Manifest scan (비동기 Git 호출·bounded async 파일 stat; 대형 스캔이 이벤트 루프를 막으면 1회 isolated inventory worker만 사용). baseline은 last-good snapshot에 저장된 Manifest; 없으면 자동 full.
5. `added/modified/deleted`를 결정. rename은 삭제+추가로 처리하며 이전 경로의 node/relation 제거를 확실히 검증. Git ignored 경로와 source scope 밖의 변경은 no-op.
6. 초기 인덱스가 없으면 **watcher를 먼저 설치한 뒤** full index 시작. 시작과 끝 사이 변경은 뒤따르는 비교에서 반드시 발견.
7. rootPath 변경, archive, excludedPaths 변경 시 기존 watcher 폐기 및 새로운 generation 부여. scope 변경은 무조건 full. 로컬 root 실체 변경/symlink 탈출 거부.

### 완전한 변경 비교
- 기존 `CodeMapSourceManifest.entries`(`path\0size\0mtimeNs`)를 재사용. `changedManifestPaths`의 **내부 전체 집합 diff**를 공통 함수로 추출하고, 응답 표시만 최대 64개로 자른다.
- scan이 truncated/unknown이면 **빈 변경 집합으로 취급하지 않는다**. full fallback.
- 동일 크기·mtime으로 내용이 바뀐 파일: watcher가 찍힌 경로는 파일 콘텐츠 digest로 비교하고, 누락 이벤트에 대비해 기동/복귀 시 및 저빈도 별도 점검에서 배치 단위 콘텐츠 해시 검증. 이 해시 점검은 Code Map 외부 인덱싱을 호출하지 않지만 I/O는 발생하므로 빈도/예산을 계측한다. 전수 콘텐츠 점검을 모든 저장 이벤트마다 실행하지 않는다.
- `Manifest`에 콘텐츠 해시 추가가 필요하면 **호환 가능한 additive optional 필드**로 먼저 도입하고 구버전/없음/잘림은 full fallback. 오탐이나 불확실한 결과를 `freshness:current`로 보고하지 않는다.

### 통합/단위 테스트
- `tests/code-map-auto-watch.test.ts` 신규: initial index 1회, 연속 저장, ignored/secret file no-op, create/delete/rename, watcher 이벤트 중복·누락, root/archived/exclusion 변경, 재시작·절전 복귀, watcher 오류·fallback, 작업 중 종료 시 타이머/handler 해제. Fake watcher/scanner 사용해 실제 시간 대기 테스트 남발 금지.
- acceptance: 최초 등록 후 사용자 refresh 호출 **0회**; 동일 변경의 missed-path **0건**; 이벤트 루프 blocking 없는 상태 확인.

## 3. 02/05 · 백그라운드 조정기 (상태 기계 확정)

```ts
type AutoCause = "initial" | "file_change" | "reconcile" | "scope_change" | "retry";
type AutoPhase = "disabled" | "idle" | "debouncing" | "queued"
  | "indexing" | "recovering" | "error";
interface AutoProjectState {
  projectId: string;
  rootIdentity: string;
  scopeKey: string;                // provider config + normalized excludedPaths
  generation: number;              // restart/root/scope change invalidates old work
  dirtyHint: boolean;
  pendingChanges: Map<string, "added" | "modified" | "deleted">;
  needsFull: boolean;
  activeJobId?: string;
  retryCount: number;
  phase: AutoPhase;
}
```

**구현 원칙:** 맵/타이머는 데몬 메모리에만, restart 복구는 last-good Manifest vs current source 재비교. 영속적인 별도 pending DB 테이블 불필요. `pendingChanges`는 **힌트/단기 batch**, baseline 대비 검증한 diff가 실행 입력이다. 같은 파일 add→delete 등을 문자열 이벤트만으로 취소하지 않고 최종 파일 상태로 판정.

- Debounce 기본 **2,000ms**, 디스크 저장 폭주 중 최대 지연 예산을 적용(기본 제안 15초, 테스트에서 보정). 프로젝트당 한 pending batch/한 active job. 기존 전역 격리 인덱싱 `tail`과 병행 큐를 새로 만들지 않는다.
- `CodeMapService.startRefresh`가 반환한 `jobId`를 `activeJobId`로 기록. 현행 `startRefresh`는 실행 중 다른 호출에 **같은 영수증만 반환**하므로, active 동안 받은 변경은 반드시 pending으로 유지해야 한다.
- `CodeMapService.subscribeRefreshSettled(callback)` 형태의 **작고 선택적인 완료 통지**를 application 서비스에 추가. receipt가 저장되고 상태 전환된 *후* callback 실행. callback 예외는 refresh 성공/실패를 뒤집지 않는다. 특정 scheduler가 service를 소유하도록 역의존하지 않는다.
- `onSettled`: generation/root/scope 검사 → baseline 갱신/현재 Manifest 재검사 → pending 있으면 새 job 1개 예약. `startRefresh`가 다른 수동 refresh 영수증을 돌려줘도 또 실행하지 않음.
- `code_map_snapshot_changed`(파일 재저장, root 변경)는 새 generation/scope를 검사하고 최신 Manifest로 재시도. 안정적인 source 없음, 영속화 오류, provider 부재에는 backoff/오류 상태를 적용하며 2초마다 무한 full 인덱싱하지 않는다.
- 사용자 수동 `questboard_refresh_code_map`는 유지하고 auto와 같은 in-flight job에 합류. manual 완료 후에도 delta가 존재하면 그때만 후속 auto job.
- 전역 자원 제한과 supervised update `hasActiveRefresh`의 계약은 기존 실행기 그대로 따른다.
- 테스트: `tests/code-map-auto-refresh.test.ts` 신규. init 및 10회 rapid save → 1회 실행, active 중 3회 수정 → 다음 1회, 수동 job 합류, 실패/재시도/backoff, shutdown/재시작, 다른 root/scope 교체, 최신성 확인.

## 4. 03/05 · 진짜 provider delta의 자료 계약과 실행 판정

### 기존 요청 계약 활용 및 보완
```ts
// Existing CodeIndexRequest.changes remains internal-only; MCP never chooses paths.
interface VerifiedDeltaPlan {
  projectId: string;
  canonicalRootPath: string;
  excludedPaths: readonly string[];
  baseSnapshotId: string;
  baseManifestFingerprint: string;
  providerConfigFingerprint: string;
  changes: readonly CodeFileChange[]; // sorted/deduped, strict relative, bounded
}
type IndexDecision =
  | { mode: "cache-hit"; reason: "no_diff" }
  | { mode: "full"; reason: string }
  | { mode: "delta"; plan: VerifiedDeltaPlan };
```

- `CodeIndexRequest.changes`를 **외부 MCP/HTTP 인자로 노출하지 않는다**. coordinator/isolated child만 생성·검증. 경로는 `safeCodeMapPath`/scope 검사, 상대경로, root 내부 realpath 확인, path 1,024자/변경 파일 개수 및 IPC byte 수 상한 적용. 넘치면 full.
- baseline snapshot/Manifest/provider 설정 digest·schema/root를 exact match 검증한다. 누락·불일치 시 full.
- 격리 parent `src/server/code-map-isolated-refresh.ts`가 `changes`를 **validated** 요청에서만 child에 전송하도록 수정. child `src/server/code-map-index-child.ts`는 이전 스냅샷(필요 시 provider별 staging)을 **읽기 전용으로** 로드·검증 후 실행; 전체 graph는 IPC에 싣지 않는다. 여전히 child 내 staged 파일과 bounded receipt만 반환.
- Provider에는 `CodeIntelligenceProvider`의 기존 full `indexProject`를 유지. 추가 가능한 `indexChanges(plan, baseline)`은 **실제 지원 provider만** 구현. 별도의 `CodeProviderDeltaResult`에는 replacement 문서, 제거 문서/노드/관계, 참조/출처 소유권, 영향을 받은 파일 집합, per-provider proof를 담는다. 모든 사실을 provider *기여분* 단계에서 병합한 뒤 composite normalize/coverage/Source Structure projection을 재계산한다. 이미 합쳐진 raw graph에 무작정 ID별 패치하지 않는다.
- 증분 연산은 **삭제된 파일/심볼이 제공했던 관계·근거를 반드시 지워야** 한다. 호출자/피호출자 파일의 교차 참조는 영향 범위를 역의존성으로 추적한다. 범위가 입증 불가하면 full.
- 같은 stable canonical identity와 deterministic ordering, provenance, raw `calls/imports/instantiates/reads/writes`, provider coverage, source-tree hierarchy, source subsystem/representative calls를 보존한다.
- `providerRuns.nativeArtifactSha256`는 진짜 네이티브 artifacts에만 부여한다. delta를 처리했다고 기존 전체 artifact SHA를 재사용하거나 가상의 native SHA를 만들지 않는다. full canonical provider artifact/증분 구성 artifact를 검증해 저장할 수 없으면 native-run identity 계약이 필요한 경로는 full fallback.
- Provider 간 격리: 각 provider의 *입력 파일+설정*이 완전히 동일하다고 증명되는 경우에만 이전 기여분 재사용. `composite.capabilities.incrementalIndexing`를 무조건 true로 바꾸지 않는다. 언어 혼합·의존성 경계는 검증된 per-provider full/delta/skip 선택을 합성.
- **영수증 진실성:** `mode:"incremental"`은 실제 실행한 provider에서 full을 건너뛰고 안전한 subset을 분석했다는 execution proof가 있는 경우에만 반환. 전부 full이면 `full`, diff 없음 `cache-hit`. `changedCodeNodeCount`는 결과 변경량이지 증분 수행 증거가 아니다.

### Provider 구현 순서와 보수적 fallback
1. **Provider별 실증 스파이크 먼저:** 실제 CLI/내부 API가 *다른 소스 전체를 파싱하지 않고* subset을 처리할 수 있는지 benchmark+native artifact diff로 확인. 지원 불가이면 provider full 유지. 기능 없는 플래그 전환 금지.
2. **PHP:** 현재 native bridge(`scripts/questboard-php-scip-native.php`)는 `Types::collect(...$files)`를 전체 실행하며 Composer autoload/type 정보가 전역 영향을 준다. 일차 후보는 *공개 선언·autoload/Composer 변경 없음*이 입증되는 함수 본문 편집. 변경 파일 parse/타입 재수집 범위를 줄이더라도 글로벌 타입·외부 심볼 참조 누락이 없어야 한다. `composer.json`, `composer.lock`, vendor metadata, 클래스/함수 시그니처 변경, ambiguity는 full.
3. **TS/JS:** 현행 `scip-typescript index` 전체 CLI는 delta를 보장하지 않는다. tsconfig/project references, export signature/import graph 확인 후 compiler incremental/builder API 또는 indexer가 *실제로 제공*하는 delta 지원을 검증한 범위부터 적용. JS overlay tsconfig와 mixed project scope는 전체 재검증 대상.
4. **Swift:** `SourceKit-LSP`의 실제 파일 변경 통지 및 compile context의 영향 범위가 증명되는 경우에만 delta. Xcode scheme/buildServer/컴파일 인덱스 변경, 다중 supplemental context, 의존 모듈 변경은 full. 검증 전 `incrementalIndexing:false` 유지.
5. **언어 무관 파일 inventory:** 소스 트리 증감은 graph 파일 노드/containment와 coverage에 반영하되, semantic provider가 미지원인 언어의 수정 때문에 모든 semantic indexer를 돌리지 않도록 안전한 범위 검사.

### 구현 파일
- `src/application/code-intelligence.ts`: 내부 verified delta/실행 증거용 optional 타입(기존 public full 포트 호환).
- `src/application/code-map-service.ts`, `src/application/composite-code-intelligence-provider.ts`: baseline+scope fence, per-provider 결정, false incremental 방지, full fallback.
- `src/server/code-map-isolated-refresh.ts`, `src/server/code-map-index-child.ts`: bounded changes/baseline IPC, child baseline 로드, staged publish.
- `src/adapters/code-intelligence/scip-provider.ts`, `scip-php-provider.ts`, `sourcekit-lsp-provider.ts`: provider마다 실제 delta 지원 시에만 구현. `scripts/questboard-php-scip-native.php` 수정은 실증 결과가 필요할 때만.
- `src/adapters/code-intelligence/code-map-persistence.ts`: 이전 정상 provider 기여분/검증된 아티팩트 저장이 필요할 때에만 버전 호환 가능한 sidecar 또는 staged 포맷 추가. 복잡성 비용을 먼저 측정.

### 테스트
- `tests/code-map-incremental-merge.test.ts` 신규: 파일 삭제, 변경 후 원복, rename, cross-file calls, 참조 제거, 외부 심볼, 다중 provider 동일 노드 merge, 증거/coverage, 순서 안정성, 오래된 baseline 거부, artifact hash 거짓 주장 거부.
- 기존 `tests/code-map-service.test.ts`, `composite-code-intelligence-provider.test.ts`, `scip-php-provider.test.ts`, `sourcekit-lsp-provider.test.ts`, `code-map-isolated-refresh.test.ts`, `code-map-a9-native-evidence.test.ts` 표적 확장.
- *반드시* full baseline과 같은 source snapshot의 delta 결과를 canonical node/relation/evidence/coverage 비교. metadata의 indexedAt·execution proof처럼 실행 시각이 달라지는 필드는 의미 동등성 비교에서만 제외(내용 fingerprint/identity 검사 자체는 생략하지 않음).

## 5. 04/05 · 게시/복구 transaction fence

```text
watch event → debounce → async full manifest diff → IndexDecision
  ├─ no changes: no-op (worker 0)
  ├─ unproven: full isolated index
  └─ proven: delta isolated index with exact baseline
           → validate nodes/relations/provenance/coverage
           → re-read source manifest (abort if changed)
           → stage complete immutable snapshot
           → parent confirms project root/scope/generation
           → atomic publish
           → refresh receipt persisted, completion callback
           → compare any pending edits → schedule next job if needed
```

- 이전 스냅샷을 **변경 도중 쓰기 가능한 상태로 열지 않는다**. child는 별도 후보 생성. 기존 staged token 전용 경로 유지.
- 삭제/수정/설정 변경이 최종 Manifest와 불일치하면 후보 폐기; `code_map_snapshot_changed`로 실패를 기록하고 자동 재예약. abort/cancel/worker OOM/timeout 중 기존 성공 스냅샷 불변.
- parent의 root/scope fence는 유지. parent에서 동기식 소스 전수 순회를 추가하지 않고, child가 완료 시 Manifest를 검사하며 완료 후 새 이벤트는 다음 batch로 수렴. 작업 종료 전후의 파일 변경 경계에 대한 실패 주입 테스트 필수.
- sidecar/per-provider artifact가 필요하면 전체 staged snapshot과 하나의 publication generation으로 묶거나 명시적 manifest digest/atomic pointer를 사용한다. **스냅샷은 새것인데 provider artifact는 옛것**인 torn 상태 금지.
- 새 실패 원인/receipt: `auto_trigger`, `changedPathCount`, `analyzedFileCount`, `fallbackReason`, `mode`, `elapsedMs`만 bounded, 비밀 파일 경로나 대형 로그는 MCP 상태에 싣지 않는다.
- 전체 대기열을 갱신하는 polling loop/새 작업 DB 금지; 완료 이후 후속 배치 실행, restart 때 manifest로 재구축.
- 작업 종료 `stop()`: watcher/timer/완료 구독 정리. 기존 서비스 종료·supervisor 관리 경계를 바꾸지 않는다.

## 6. 05/05 · 수용 기준, 계측, 활성화

**표적 E2E 표:**

| 실험 | 최소 검증 |
|---|---|
| 첫 등록 / 기존 인덱스 없음 | 사용자 MCP refresh 호출 0회, 자동 background job 1회, 성공 snapshot 사용 가능 |
| 한 파일 함수 본문 변경 | debounce 후 단일 auto job, 실제 analyzedFileCount / provider 실행 증거가 full보다 작고 canonical 내용 동등 |
| 파일 추가·삭제·rename | 이전 경로 stale node/edge 삭제, 새 경로 identity/coverage 반영, 수동 Flow 불변 |
| 연속 저장 20건·작업 중 저장 | 동시 job 1개, 누락 없이 최종 내용 수렴, refresh 폭주 없음 |
| Git checkout·대규모 rename | 이벤트 coalesce, 범위 불확실 시 full fallback, 정확한 최종 snapshot |
| 데몬 재시작·절전 복귀·watch 오류 | Manifest 재검사·pending 재구축, 무개입 회복 |
| tsconfig/Composer/Xcode build context 수정 | 정확한 full fallback, 사용 가능한 last-good 유지 |
| provider 오류·OOM·인덱스 초과·scope 바뀜 | 후보 폐기, last-good 유지, bounded backoff, 오류 표시 |
| 다른 프로젝트 작업/HTTP 상태 조회 | 코드 인덱싱 중에도 daemon 응답성 및 Queue/CPU/RSS 한계 유지 |
| 별도 기준 전체 인덱싱 | same-source raw node, relation, evidence, provenance, coverage/Source Structure 등가성 |

**실측 기록 필수:** 전체/증분 인덱서 호출 수, 실제 재분석 파일 수(변경 파일 수와 구분), P50/P95 감지→게시, 외부 indexer 시간, snapshot serialize·merge, CPU/peak RSS, I/O, full fallback 이유·빈도. PHP 5천 파일 환경과 TS/JS·Swift 샘플을 각각 측정. 벤치 수치를 미리 가정하거나 대기 시간 목표치를 임의로 확정하지 않는다.

**롤아웃/완료 판정:**
1. 01~02는 `QUESTBOARD_CODE_MAP_AUTO_INDEX=1` opt-in만, live 검증 전 default off.
2. 03에서 실제 지원이 검증된 provider/변경 유형만 delta 활성화; 나머지는 안정된 auto full 유지. `incremental` 영수증을 **허위로 반환하면 blocker**.
3. 04~05 full-vs-delta·장애 주입·실사용 비용/무개입 증거가 통과하면 관리형 서비스 기본 on. `=0`으로 기능 중지 가능.
4. 관리자 승인 없는 package 설치, Git 기록 수정, 배포, 운영 프로젝트 인덱싱 실제 실행 금지. Source Structure/Flow 사용자 편집은 어느 단계도 자동 적용하지 않는다.

## 7. 바로 실행할 작업 단위 및 순서

| QuestBoard Task | 첫 코드 작업 | 표적 증거 / 완료 |
|---|---|---|
| 01 `c0cc248f-af1a-4f2f-9237-c9cf6c018169` | `src/server/code-map-auto-refresh.ts`, `code-map-manifest-scanner.ts`, `main.ts`, project post-commit hook | 등록→초기 job 1회, 저장/삭제/rename 탐지, watcher 실패 fallback |
| 02 `9d7bc517-b4ba-445c-9187-ed065d341a19` | coordinator 상태 기계, `CodeMapService.subscribeRefreshSettled`, receipt/log additive 필드 | 20회 저장 1개 batch, 진행 중 변경 후속 1개, manual 합류, restart 복구 |
| 03 `c142079f-23e9-4f23-9b1a-5090c6f4d24a` | provider별 delta 실증 스파이크→verified contract→isolated child·실제 지원 provider opt-in | 네이티브 부분 처리 증거, full 대비 의미 동등, 나머지 full fallback |
| 04 `4b7be05c-b85c-4bab-a1a8-7605bd9e82e8` | staged sidecar 여부 확정, baseline/root/scope/source generation fences | 중간 변경·OOM·프로세스 종료 원자적 rollback, last-good 보호 |
| 05 `b73482a6-c023-4e98-b14b-e0431d896504` | `tests/code-map-auto-e2e.test.ts`, 실제 PHP/Swift/TS 프로젝트 probe, 상태/UI 최소 노출 | 무개입, 실제 delta 처리 비용 감소, 전체 색인과 정확성 검증 |

**권장 첫 구현 PR/레인:** 01/05만 수행, 코드 파일 변경 목록 및 1회 표적 테스트를 먼저 확정. 자동 **full-only** 상태에서 안전성을 검증한 다음 02/05로 이동. 첫 단계가 검증되지 않았다면 provider 증분 스파이크나 임의 캐시 시스템을 병행 개발하지 않는다.

## 8. 검증 전제와 열린 위험

- Node watcher의 recursive 지원·이벤트 품질은 macOS/Windows/Linux·원격 볼륨에 따라 다름. watcher만으로 변경 누락 0을 보증하지 않으며 Manifest 재검사가 필수.
- 기존 Manifest의 metadata-only 지문은 완전한 콘텐츠 체크섬이 아니다. 같은 크기·mtime 변경 검출은 별도 해시 감사가 필요하다. 해시 예산/주기를 대형 PHP 프로젝트에서 먼저 측정.
- PHP `Types::collect(...$files)`, scip-typescript CLI, Swift SourceKit build context는 현재 전체 분석이 기본이다. **각각 실제 delta 가능성이 미확인**이므로 03의 native feasibility gate를 통과하지 않으면 false/fallback 유지.
- 전체 graph/Source Structure projection을 매 소규모 수정마다 재생성할 경우 indexer만 줄여도 end-to-end 시간이 충분히 줄지 않을 수 있다. 05 계측에서 병목으로 확인된 경우에만 derived projection의 증분 갱신을 별도 최소 변경으로 추가한다.
- 프로젝트 권한·경로/제외 범위·snapshot identity와 운영 managed host의 service restart 경계는 지금의 안전 계약 그대로 따른다.

## 9. 착수 전 잔여 불확실성 확인 (2026-12-09)

**결론: 01/05는 구현 착수 가능. 03/05 언어별 native delta는 별도 실증 전 활성화 금지.**

### 실제 코드·공식 문서 교차 확인

| 대상 | 확인 결과 | 결정 |
|---|---|---|
| Node 24 watcher | Node.js v24 공식 문서: Linux recursive 지원은 v19.1.0부터 존재. 그러나 파일명 null, NFS/SMB 및 파일/디렉터리 교체에 따른 inode watch 소실 등은 실제 제약 | OS별 watcher feature detection, 이벤트는 hint, root inode 교체 때 재등록, async Manifest reconciliation 필수 |
| TS/JS `@sourcegraph/scip-typescript@0.4.0` | 공식 README는 `scip-typescript index` 전체 실행과 프로젝트 간 캐시를 설명. QuestBoard 코드는 모든 SourceFile을 enumerate하는 index 명령을 실행. **공식 배포판의 파일 지정 delta API 확인 안 됨**. 별도 프로젝트의 partial-files 포크 사례는 있지만 QuestBoard의 승인된 의존성이 아님 | 기존 full + cache 유지. 03/05에서 공개 compiler/index API 실증 없이 `incrementalIndexing` 또는 `mode:incremental` 허용 금지 |
| PHP `davidrjenni/scip-php` | QuestBoard의 자체 네이티브 브리지 `scripts/questboard-php-scip-native.php` 53~58행은 프로젝트 파일 전수 선택, 106~114행은 `Types::collect(...$files)` 후 전체 문서 순회. `files.json` 존재 자체가 delta가 아님. 공식 업스트림 README도 전체 project index를 기준으로 설명 | 파일 목록 subset만 전달하는 편법 금지. 기존 전역 types/autoload 보장을 대체할 검증된 타입 스코프/역참조 모델 없으면 full |
| Swift SourceKit-LSP | Swift 공식 문서: Swift 6.1+에서 background indexing 기본 지원, 파일의 index unit 신선도 확인과 변경 파일 컴파일 지원. **단, 이는 SourceKit-LSP 내부 기능**. QuestBoard의 `SourceKitLspProvider.#indexProject`는 현재 1회 인덱싱마다 `new LspSession`으로 시작해 scoped Swift 파일 전체를 didOpen+symbol/callHierarchy로 순회. 구 실험 기능 안내에는 SwiftPM 한정 등 제약도 명시 | 현행 QuestBoard LSP를 delta로 오인 금지. 03/05의 Swift 실증 후보는 *장기 세션의 build-context 안전성, 실제 재분석 범위, LSP 결과 무결성*을 먼저 측정. Xcode/BSP·supplemental context는 별도 통과 필요 |
| `CodeMapService.startRefresh` | 실행 중 동일 프로젝트 요청에 기존 receipt 반환. 별도 pending-change 실행은 보장하지 않음 | 02/05 완료 통지 후 **재스캔** 필수. 요청을 한 번 더 호출하는 것으로 후속 갱신이 자동 예약된다고 가정 금지 |
| Source Manifest | `sourceManifest`는 `gitCodeMapPaths`의 동기 `execFileSync`와 파일 메타데이터 기반. 현재 `changedManifestPaths`는 상태 표시용 상한 64. 같은 크기·mtime의 내용 교체는 현재 fingerprint만으로 판단 불가 | 01/05에서 sync Manifest를 daemon watcher callback이나 긴 메인 루프에서 재사용하지 않음. 동일 규칙의 async scan 또는 isolated scan을 사용하고, bounded UI와 전체 delta input 분리. 변경 미확정 상태는 no-op/current로 확정하지 않음 |
| 프로젝트 수정 완료 이벤트 | `QuestBoardService.runMutation`은 `repository.runIdempotentMutation` 완료 후 반환. 프로젝트 등록/update/exclusions 메서드 안에서 transaction callback이 실행됨 | sink는 **해당 runMutation 성공 반환 뒤** 호출. transaction 내부에서 watcher/indexer 시작 금지; replay에는 무해한 reconcile로 처리해 중복 인덱싱 유발하지 않음 |

공식 근거:
- Node 24 `fs.watch`: https://nodejs.org/download/release/v24.20.0/docs/api/fs.html
- scip-typescript: https://github.com/sourcegraph/scip-typescript (README, index 명령 및 캐시)
- PHP indexer: https://github.com/davidrjenni/scip-php (project-root index 요구)
- Swift background indexing: https://github.com/swiftlang/sourcekit-lsp/blob/main/Contributor%20Documentation/Background%20Indexing.md
- Swift 6.1 기본 활성화 및 한계: https://github.com/swiftlang/sourcekit-lsp/blob/main/Documentation/Enable%20Experimental%20Background%20Indexing.md

### 01/05 착수 전제·검증선 (확정)

1. `QUESTBOARD_CODE_MAP_AUTO_INDEX=1` opt-in, **구현 중 실운영 데몬/Flow를 자동 갱신하지 않음**. 기존 정상 스냅샷이 현 소스와 동일하면 최초 full 작업을 다시 시작하지 않는다.
2. 첫 구현은 신뢰된 등록 root를 watcher로 감시하며, watcher event만으로 현재 상태를 결론내리지 않는다. root inode/볼륨 변경 시 재등록·fallback.
3. manifest scan은 daemon event loop에 동기 Git 호출/전수 stat을 추가하지 않는다. snapshot 기준선 누락·잘림·scope 불일치·불확실한 메타데이터는 안전한 full 또는 재검사로 처리한다.
4. 기존 `CodeMapService.startRefresh`와 last-good 게시만 재사용한다. 아직 delta가 없으므로 stage 01/02의 완료 영수증은 **`full`**이다.
5. `tests/code-map-auto-watch.test.ts`에서 등록 후 자동 1회, 이미 최신인 프로젝트 0회, 2회 저장 병합, 삭제/rename, 프로젝트 루트 변경, watcher 종료·감시 실패/회복, 비정상 이벤트 no-op를 검증한다. 01단계 성공 후에만 02단계 스케줄러 구현.

**미검증/차단으로 남기는 것:** 각 provider의 실제 native partial-index 실행 범위, Swift BSP 환경에서 long-lived LSP의 결과 일치, 동일 mtime/크기 파일 변경 감지의 실측 성능, 실운영 5천 PHP 파일 end-to-end 성능. 이들은 01 착수의 필수 선행조건이 아니라 03/05 활성화의 검증 게이트다.

## 10. 01/05 구현 결과 (2026-12-09)

**상태: 코드 구현·표적 검증 완료 / 실운영 자동 인덱싱 미활성화**

- 새 `src/server/code-map-auto-refresh.ts`: CodeMapAutoRefreshCoordinator. 프로젝트 생성·설정 변경 후 알림을 받아 등록된 canonical root만 감시하고, watcher/주기적 재검사로 초기 및 변경된 소스를 확인한다. 변경 이벤트 중복을 합치고 루트 inode 교체·watcher 오류 시 재등록한다. 데몬 실행 중 인덱싱이 있으면 bounded 영수증을 검사하고 종료 후 다시 비교한다.
- 새 `src/server/code-map-manifest-scanner.ts`: disposable Node worker가 기존 `codeMapAutoRefreshPersistence`의 **동일한** sourceManifest 규칙·스냅샷 메타데이터를 읽는다. Git 명령·파일 전수 stat 및 대형 스냅샷 JSON을 데몬 이벤트 루프에서 읽지 않는다. 작업 시간 상한 60초, 중단 시 worker 종료, UI용 변경 파일 샘플 최대 64개. 증분 인덱서로 직접 전달할 full delta 목록은 **이번 단계에서 구현하지 않았다**.
- 수정 `src/application/quest-board-service.ts`: 성공한 프로젝트 생성·수정·인덱스 제외 범위 편집 후에만 advisory project-change listener 호출. SQLite transaction 밖에서 실행되며 listener 실패 시 기존 mutation 결과 유지.
- 수정 `src/server/main.ts`, `src/server/code-map-config.ts`: Code Map이 활성이고 `QUESTBOARD_CODE_MAP_AUTO_INDEX=1`인 경우에만 coordinator 생성·시작·shutdown 정리. **기본 OFF**, 런타임 교체/운영 인덱싱 요청 없음. 기존 `startRefresh`의 격리 전체 인덱싱과 last-good 계약 유지. `mode:incremental` 주장 없음.
- 신규 `tests/code-map-auto-watch.test.ts`: 최초 자동 full 1회, 무관·보안 파일 이벤트 제외, 빠른 연속 이벤트 합치기, 범위/루트/상태 변경, watcher 오류·복구, root inode 교체, 수동 refresh/worker race, post-commit listener 예외, 실제 worker에서 current/added/modified/rename/deleted 및 같은 metadata watcher hint 검증.

**검증:** `npm run build && node --test dist/tests/code-map-auto-watch.test.js dist/tests/code-map-agent-lifecycle.test.js dist/tests/code-map-isolated-refresh.test.js dist/tests/code-map-persistence.test.js && npm run check:web && git diff --check` → **26개 중 25 PASS, 1 SKIP (POSIX native SCIP fixture 부재), 실패 0**. 기존 파일·Git dirty/staged 보존, 커밋/푸시/배포/운영 데이터 변경 없음.

**정직한 잔여 경계:** 이번 단계의 Manifest는 아직 metadata-only이므로, watcher 이벤트가 완전히 누락되고 파일 내용만 동일 size/mtime으로 변경되면 주기적 metadata 재검사만으로는 완전성을 증명할 수 없다. 중단·watcher error/filename null·같은 metadata의 **수신된 이벤트**는 불확실성으로 처리하지만, 전수 콘텐츠 digest 검증은 02/03의 성능·저장 계약과 함께 설계해야 한다. 또한 실제 OS watcher 및 PHP 5천 파일 **실운영 성능은 아직 미검증**. 01/05 완료는 코드와 합성 E2E 범위이며 전체 제품 목표 완료가 아니다.

**다음 행동:** 02/05에서 callback 기반 인덱싱 완료 알림으로 임시 영수증 확인 루프를 대체하고, 큰 Git checkout의 이벤트 폭주·전수 digest 재검사 예산·backoff·실제 무개입 라이브 E2E를 검증. 실제 provider별 부분 분석은 03/05로 유지한다.

**최종 전체 검증:** 코드리뷰 중 여러 프로젝트의 동시 Manifest 검사에 따른 메모리 경쟁을 차단하도록 worker 실행을 1개로 직렬화했고, 수동 refresh와 검사 결과 경쟁·watcher inode 교체 회귀를 추가했다. `npm run verify && git diff --check` **PASS**. 총 623개 중 606 통과, 실패 0, 건너뜀 17. 별도 다중 작업자 Task CAS/Claim race 시나리오 **PASS**. 실운영 자동 색인 활성화, 데몬 재시작, 커밋·푸시·배포 없음.
