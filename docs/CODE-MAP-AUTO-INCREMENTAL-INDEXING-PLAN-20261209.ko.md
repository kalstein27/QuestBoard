# QuestBoard Code Map 자동 감지·증분 갱신 계획

- 작성: 2026-12-09
- 상태: **구현 완료 (역사적 계획 문서 — 최신 동작은 `docs/AGENT-ONBOARDING.md` 참고; Windows/macOS/Linux 공통 manifest 기반 증분·0-write cache-hit·mid-index catch-up 반영됨)**
- QuestBoard 프로젝트: `<PROJECT_ID>`
- 적용 범위: Code Map 인덱싱 생명주기, 파일 변경 감지, 언어별 provider, 격리 worker, 스냅샷 영속화
- 비목표: Git diff/버전 관리 대체, 소스 파일 수정, 사용자가 편집한 Flow 카드의 자동 재배치·덮어쓰기, 별도 범용 작업 큐 구축

## 1. 제품 목표

프로젝트 등록 시 최초 Code Map 인덱싱을 자동으로 시작하고, 이후 코드가 생성·수정·삭제·이름 변경되면 변경 파일과 **의미적으로 영향받는 의존 관계만** 백그라운드에서 갱신한다. 사용자는 설치·프로젝트 등록 이후 수동 인덱싱 명령을 사용하지 않아야 한다. 변경이 없으면 외부 인덱서를 호출하지 않는다.

성공 상태: **평상시 사용자 조작 0회, 실제 변경 누락 0건, 동시 중복 인덱싱 0건, 손상·누락된 관계 게시 0건.** 불확실한 영향 범위, 의존성/설정 변경, provider 미지원 상황에서는 정확성을 위해 전체 재인덱싱을 자동 선택할 수 있다. 이 안전 경로는 '증분 성공'으로 집계하지 않는다.

## 2. 확인된 현재 구현(2026-12-09 코드 기준)

- MCP의 `questboard_get_code_map_status` → `questboard_refresh_code_map` → `questboard_get_code_map_refresh_status`는 **명시적 요청에 의한 비동기 전체 갱신**을 지원한다. 같은 프로젝트에서 진행 중인 요청은 기존 job receipt를 반환한다.
- `CodeIndexRequest.changes`, `CodeFileChange(kind: added|modified|deleted)`, `CodeIntelligenceCapabilities.incrementalIndexing` 및 `CodeMapService.refresh()` 내 증분 분기는 존재하지만, SCIP TypeScript/JavaScript, SCIP PHP, Swift SourceKit-LSP provider는 모두 `incrementalIndexing:false`다.
- 현재 격리 인덱서 자식(`src/server/code-map-index-child.ts`)과 실행기(`src/server/code-map-isolated-refresh.ts`)는 `changes`가 포함된 요청을 거부한다. `CompositeCodeIntelligenceProvider`는 모든 provider가 증분을 지원할 때에만 전체 지원을 선언한다.
- 기존 Source Manifest는 파일 상대경로·크기·mtime 등의 정보로 스냅샷 최신성 및 일부 변경 경로를 비교한다. Git 추적+비무시 파일을 포함하며, `.git`, `node_modules`, `dist`, `vendor/`(Composer 루트) 등 기존 제외 규칙을 따른다. Manifest가 잘렸거나 조회 불능이면 증분 변경 목록이 확정되지 않는다.
- 현재 격리 worker의 staged → 원자적 publish, 프로젝트 root/scope fence, 실패 시 last-good snapshot 유지, job receipt/로그는 재사용 가능한 안정장치다. **파일 감시·자동 스케줄링·실제 provider 증분 병합은 아직 없다.**

## 3. 실행 순서와 완료 조건

### 01. 프로젝트 자동 감시 및 최초 인덱싱
- Code Map이 활성화된 데몬에서 등록된 프로젝트의 **서버가 관리하는 정규화 rootPath**에만 watcher를 건다. 루트 변경/삭제/아카이브/데몬 종료 시 해제한다. MCP가 임의 경로를 지정해 감시하게 하지 않는다.
- 생성·수정·삭제·rename을 감지하되, 이벤트는 힌트로만 취급하고 기존 Manifest와 대조해 Git-ignored/보안 파일, source 제외 경로를 걸러 낸다. symlink 경계, 대량 이벤트, Git checkout/브랜치 변경, 저장 중간 상태를 고려한다.
- 프로젝트 첫 등록, 데몬 재시작, 절전 복귀 시 기존 정상 인덱스가 없으면 초기 full index를 **자동** 예약한다. watcher 누락 방지를 위해 저빈도 Manifest 무결성 점검을 제공한다.
- 완료 기준: 사용자 인덱싱 명령 없이 최초 인덱싱을 시작하고 파일 생성/수정/삭제/rename과 누락 이벤트를 정확히 탐지한다. 감시 설정 때문에 소스·Git을 수정하지 않는다.

### 02. 변경 누적 및 백그라운드 스케줄러
- 최초 기본값은 변경 이벤트 **2초 debounce** (조정 가능), 연속 저장 이벤트 합치기, 프로젝트당 인덱싱 1건이다. 실행 중 발생한 변경은 빠뜨리지 않고 후속 배치에 합친다. 변경 없음은 no-op/cache-hit.
- 기존 `startRefresh`, 상태/영수증/JSONL 로그 및 격리 worker를 재사용한다. 내부 job은 `auto/initial`, `auto/delta`, `auto/full_fallback`, `manual` 원인 및 변경 파일 수·실행 시간·대기 이유를 구분한다.
- 저장 폭주·Git checkout·프로젝트별 자원 제한·실패 재시도(backoff)와 오류 상태를 둔다. 에러를 무한 즉시 재시도하지 않는다. 기존 정상 스냅샷은 계속 조회 가능하다.
- 완료 기준: 중복 실행 없음, 변경 배치 손실 없음, 데몬 처리 응답성과 유휴 시 CPU/디스크 사용량이 과도하게 증가하지 않음.

### 03. 실제 변경 범위 인덱싱과 관계 병합
- 격리 worker/서비스의 `changes` 전송·검증·영수증·파일별 저장 계약을 추가한다. **provider별 명시적 delta 지원이 있을 때만** 증분을 선택한다. 단순 변경된 노드 수 계산이나 전체 실행 후 diff는 증분으로 세지 않는다.
- 변경 파일뿐 아니라 삭제된 심볼과 cross-file `calls/imports/instantiates/reads/writes`, 외부 심볼 및 Source Structure 증거를 정확히 무효화·재계산한다. 영향 범위를 결정할 수 없는 설정/빌드맥락/의존성 변경은 자동 full fallback.
- provider 작업 순서: ① 변경 없음·언어 경계 재사용, ② PHP에서 네이티브 타입/Composer 전역 의존성 검증 후 안전한 파일 단위 delta, ③ TS/JS에서 tsconfig·프로젝트 참조·언어 서비스 캐시 활용 및 정확한 관련 파일 갱신, ④ Swift에서 build context/모듈 의존성/SourceKit 인덱스 검증 후 지원 가능한 단위만 delta. 어느 언어도 검증 전에 `incrementalIndexing:true`를 선언하지 않는다.
- 혼합 언어의 경우 변경되지 않은 provider 결과만 재사용하되, 영향을 받은 provider와 관련 종속 관계를 다시 합성한다. 기존 source/graph stable ID, provenance, coverage·quality 진단 계약 보존.
- 완료 기준: 한두 파일 수정 시 **외부 인덱서의 실제 처리 범위**가 감소하고, full 결과와 노드/관계/근거 동등성이 입증된다.

### 04. 원자적 갱신 및 자동 복구
- 기준 Manifest와 프로젝트 root/scope/provider 설정 revision을 증분 작업 시작 전에 고정한다. 처리 완료 시 소스 변경·선택 범위 재확인, 결과 검증, staged snapshot 후 원자적 publish한다.
- 인덱싱 중 또 저장되면 누락 없이 다음 배치로 이어서 수렴하고, 불완전/충돌/오류 결과는 게시하지 않는다. last-good snapshot과 기존 사용자 Flow 편집, Source Structure binding 안전 계약은 변경하지 않는다.
- 데몬 충돌·재시작 후 pending 변경을 Manifest 대조로 재구성하고 안전한 full fallback을 선택할 수 있게 한다.
- 완료 기준: 실패·중단·전원 복귀·동시 저장에서 잘못된 그래프 게시 0건, last-good 보존.

### 05. 실제 프로젝트 통합 검증 및 자동 운용 전환
- 대상: 소형 TS/JS, Swift/Xcode 다중 빌드맥락, PHP 약 5천 파일과 혼합언어 프로젝트. 초기 인덱싱, 단일 파일 저장, 연속 저장, 새 파일, 삭제, rename, 대량 checkout, exclude 규칙 변경, provider 장애, 데몬 재시작, 복구를 재현한다.
- 고정된 기준 소스에서 `full index`와 `delta → merged index`의 노드·관계·근거/증거·언어별 coverage·snapshot identity가 일치하는지 자동 비교한다. 단순 테스트 통과만으로 완료 선언하지 않는다.
- 평균·P95 변경 감지→최신 스냅샷 지연, 변경 파일 수/실제 재분석 파일 수, full fallback 비율, CPU·RSS·디스크 I/O, 큐 누적, 갱신 실패를 계측해 full 대비 개선을 검증한다.
- 사용자 UI에는 `자동 최신` / `갱신 중` / `오류·복구 중` 정도만 보이고 수동 갱신은 고급 복구 기능으로 남긴다. 단계별 검증 후 활성화하고 문제가 생기면 기능 플래그로 기존 명시적 full refresh 경로에 돌아갈 수 있게 한다.
- 완료 기준: **인덱싱 조작 0회**의 실제 E2E, 변경 누락·중복 실행·관계 오류 0건, 단일 파일 변경의 실제 분석 비용이 full보다 낮음. 한계/미지원 언어는 자동 full fallback으로 정확성 유지.

## 4. 우선순위·안전 계약

1. 정확한 그래프와 last-good 보존 > 증분 효율. **거짓 증분을 허용하지 않는다.**
2. 기존 디렉터리 무시/보안 파일 차단, 정규화된 root/scope, 소스 read-only, Git 상태·dirty/staged 비변경.
3. daemon 메인 이벤트 루프에서는 감지/스케줄만 수행. 파일 순회·색인·그래프 대량 병합은 격리 worker. IPC에는 그래프 전체를 보내지 않는다.
4. QuestBoard Task/Flow/수동 수정 카드와 Code Map 색인은 분리한다. Code Map 스냅샷 자동 갱신이 Flow 자동 적용 권한을 뜻하지 않는다.
5. 검증 대상은 요청-결과가 아니라 **실제 provider 처리량과 전체 색인 대비 사실 동등성**.

## 5. 의존성 및 구현 착수 조건

- 01·02는 기존 Manifest·`startRefresh`·격리 전체 인덱서에 통합해 먼저 실증할 수 있다. 이 단계는 *자동 전체 갱신*이며 **최종 완료가 아니다**.
- 03에서 provider별 delta 가능성과 범위를 실험·검증하고, 실제로 안전하지 않은 언어는 full fallback을 유지한다.
- 04·05가 모두 통과하고 라이브 프로젝트에서 자동 최신화 E2E가 확인될 때 최종 완료 처리한다.
- 새 기능 구현은 별도 작업 승인 시 시작한다. 이 문서 작성 단계에서는 코드·운영 설정·스냅샷·Git 원격을 변경하지 않는다.

## 6. 코드 근거(착수 시 확인 위치)

- `src/application/code-map-service.ts`: `startRefresh`, `refresh`, Manifest freshness, 기존 영수증/게시 상태.
- `src/application/code-intelligence.ts`: `CodeIndexRequest.changes` / provider capability.
- `src/server/main.ts`, `src/server/code-map-isolated-refresh.ts`, `src/server/code-map-index-child.ts`: 격리 worker/프로세스 lifecycle 및 현행 full-only 경계.
- `src/adapters/code-intelligence/file-inventory.ts`, `src/adapters/code-intelligence/code-map-persistence.ts`: 안전한 파일 범위·Manifest.
- `src/adapters/code-intelligence/scip-provider.ts`, `scip-php-provider.ts`, `sourcekit-lsp-provider.ts`, `src/application/composite-code-intelligence-provider.ts`: 언어별 증분 미지원·혼합 provider.
- `src/adapters/code-intelligence/code-map-persistence.ts`: staged snapshot 영속화 / last-good.
