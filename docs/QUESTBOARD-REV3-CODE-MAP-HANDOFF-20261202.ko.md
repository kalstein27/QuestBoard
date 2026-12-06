# QuestBoard rev.3 Code Map 인수인계 (2026-12-02)

## 목표 및 실행 규칙
- Windows 로컬 데몬 + Claude Desktop stdio + scip-php + Composer PSR-4 환경의 정확성, 조회 성능, 운영 편의 개선.
- AGENTS.md, docs/QUESTBOARD-PROJECT-PLAN.ko.md, docs/architecture/FOUNDATION.md, docs/AGENT-ONBOARDING.md 준수. 불필요한 작업을 만들지 말고 실제 반례와 측정으로 판단.
- 다음 채팅에서 @C2CT agent_bootstrap(projectId: questboard) 후 현재 저장소 상태/QuestBoard resume 재확인. 작업 범위에 맞는 새 lane 획득, 종료 시 정확한 lease 해제. 기존 변경 절대 초기화/덮어쓰기 금지.
- 커밋·푸시·배포·운영 재색인은 별도 사용자 승인 없이는 금지. 실제 calls와 가능한 dispatch 후보를 분리. 검증된 raw calls 정확성 보존.
- QuestBoard managed MCP: kalstein27-questboard-6d63c537be; 보드 projectId e8177421-e1d9-4552-9569-4819a0ac981d; master task a89f2d93-2be3-4533-b375-db029475a421. 확인한 resume revision 25. checkpoint에 now/next/근거와 미검증 사항 기록. 기존 완료 작업 반복 금지.

## 실제 최신 작업 상태 (인수인계 작성 시 확인)
- 로컬 QuestBoard 저장소 기준 HEAD/origin/main 일치, ahead 0 behind 0, staged 0. 마지막 확인된 managed 배포도 동일 커밋, health HTTP 200.
- 중요: rev.25 검토 종료 때 dirty4였지만 **인수인계 작성 시 dirty9**로 바뀌었다. 현재 다른 작업에서 01단계 구현을 시작했을 가능성이 있으므로 아래 변경을 반드시 읽고 이어받아라. 완료로 간주하지 말 것. 이번 인수인계에서는 해당 코드 변경을 수행하거나 검증하지 않았다.
- 신규 tracked 변경 5개 +152/-34: scripts/questboard-php-scip-lexical-scopes.php (+4/-0), src/adapters/code-intelligence/php-lexical-scopes.ts (+7/-1), src/adapters/code-intelligence/scip-normalizer.ts (+84/-7), src/application/code-intelligence.ts (+3/-1), src/application/code-map-query.ts (+54/-25).
- 기존 별도 untracked 4개 보존: docs/QUESTBOARD-AGENT-MCP-PATH-HANDOFF-20260930.ko.md, docs/QUESTBOARD-CODE-MAP-WEB-UI-ACCEPTANCE-HANDOFF-20261004.ko.md, src/testing/phase6-live-scoped-probe.ts, src/testing/r5-c2ct-closure-scoped-probe.ts. 본 문서는 추가 로컬 인수인계 파일이며 자동 커밋 금지.
- 마지막 배포 커밋의 전체 npm test: 508 total / 498 pass / 0 fail / 10 skipped; 실제 SCIP Web/Investigation E2E PASS. 신규 dirty5에는 이 결과를 적용할 수 없음.

## 사용자 rev.3 실환경 피드백
- 운영 PHP raw calls를 무작위 grep 대조: incoming/outgoing, 동명 메서드, 상속, 체인, private 호출 정확하다고 사용자 확인. 전체 코드의 완전성 증명은 아님.
- 확인 완료: excludedPaths 조회, list_files prefix, relations totalCount/offset/hasMore/nextOffset 및 compact, legacyProjection.measuresSourceStructure=false.
- 이미 구현되어 중복 작업 금지: call_trace includeImplementations:true (dispatchNavigation 별도 후보), includeTotalCount:true (정확한 고유 호출 관계 개수), glob **/*.sql, excludedPaths add/remove, lexicalOwner(신규 snapshot 필요), summaryOnly:true (24그룹/페이지), get_code_map_runtime_settings 및 README 환경변수, update_project. stale 변경 경로 및 5초 proxy timeout 설정/읽기 재시도 안내도 기존 구현. 실제 Windows 옵션 사용 검증은 남음.
- A1 테스트 native SCIP document 누락은 높은 우선순위이나 대상 Windows 환경 증거 필요. 이전 upstream 조사에서 scip-php Composer.php가 DIRECTORY_SEPARATOR만 rtrim하고 class-map-generator 1.7.2 / Symfony Finder 7.4.6 사이 trailing slash 불일치 가능성 확인. Mac PHP의 실제 classmap 선별 함수 Windows 모사에서 tests/ 탈락, tests 및 tests\\ 통과. 실제 Windows 전체 native SCIP 재현은 아님. 대상 설치 버전, PSR4 매핑, 클래스 namespace/path, 임시 복제본에서 tests/→tests A/B native 문서/호출 비교 필요. 기존 사용자 composer 파일 임의 수정/unsupported CLI 옵션 금지. upstream CLI help/memory-limit만, QUESTBOARD_SCIP_PHP_EXECUTABLE override 있음. 실패하면 classmap 제외, PSR4 불일치 등 조사.
- D1 증분 색인 native 미지원 HOLD. D2 runtime live mutation 보류(조회+문서 존재).

## rev.25 신규 정확성/성능 반례 (배포 기준 코드)
실측 op bg_f1bf8aa7-9f8b-44cc-9ada-9f01ea755906, output out_mx5rvlir_f4f3fb8d423dde5e, exit0. normalizeScipGraph/queryCodeGraph 실제 함수 + 합성 SCIP occurrence/AST scope. 대상 실제 Windows 테스트 아님.
1. P1-A: scip-normalizer.ts 배포 당시 1218-1225, 직접 조상에 동명 메서드면 overrides 생성. Base private handle, Child public handle에서 Child→Base 거짓 override 및 Base outgoing dispatch 후보 Child 반환. 실제 calls 오류로 일반화 금지. PHP visibility/override 증거 확인, public/protected 정상 관계 보존, unknown fail closed, private/static/constructor/trait/ambiguity 반례.
2. P1-B: Concrete extends Shared implements Contract, Shared public handle, Concrete 자체 handle 없음. Contract outgoing includeImplementations 후보 0 재현. 직접 자식 선언만 비교하는 구현이 누락. explicit hierarchy 기반 context-qualified inherited implementation 후보, Shared 전체가 Contract 구현한다고 전역 단정하지 말 것. 원래 calls 생성/변경 금지. 중간 조상, trait, 충돌/모호성 테스트.
3. P2-C: 배포 code-map-service.ts:1078-1089 manual overlay가 native snapshot pin 이후 합쳐짐, query.ts:1061-1067 native snapshot/indexedAt만 확인. 동일 snapshot에서 first [b,c] total3, manual a 추가 후 offset2 [c,d] total4, c 중복/new a 누락. 직접 함수로 overlay 변화 모사, service 코드로 확인. seed/direction/depth + mutable overlay identity pin, query/overlay 변경 시 restart, 기존 clients migration. pin 위해 전체 탐색 추가 금지.
4. P2-D: 7만 nodes/18만 calls, depth4 outgoing limit100, 2 warmup+5 samples median. verbose44.575ms, compact21.509ms, compact+dispatch138.076ms, 모두 raw46 edges, dispatch 후보0. dispatchNavigation이 후보 없어도 양방향 전체 call map 생성(배포 query.ts:549-578). hierarchy 후보 먼저 확인, 필요한 방향/대상만 수집, 후보0이면 call map 생략. no new persistent cache. legacy verbose 매 hop 전체 관계 스캔(query.ts:1152-1160)은 기존 adjacency를 활용하되 독립 node/relation cap 및 순서 보존; sparse/dense 측정으로 채택 결정.
5. PHP 색인 상속 loop가 ancestor마다 전체 qualified method map 순회 O(ancestor×methods); 클래스별 grouping으로 제거 후보. 아직 독립 색인 benchmark 없음.

## 남은 작업 순서
01. 위 P1-A/B + dispatch 및 클래스별 메서드 탐색 성능 개선. **이미 dirty5 변경이 있으므로 먼저 diff/현재 구현 및 테스트 진행 상태 확인**. 기존 수정 다시 작성 금지. 실제 반례 regression과 동일 조건 성능 측정; 관련 테스트/빌드. 새 visibility/receiver context 계약 및 native hierarchy, stale/manual provenance 확인.
02. call_trace 페이지 pin + totalCountLowerBound (기본 bounded 탐색 중 실제 확인한 고유 관계 수, 정확 count는 기존 opt-in 유지), verbose 반복 스캔 최소화. offset 상한 20000은 기존 제약; 불필요한 페이지 엔진 재설계 금지.
03. get_code_map_status 최상위 projectionQuality 정리 요청: 실제 소비자/Web/CLI/HTTP/MCP/tests/docs 조사 후 legacyProjection으로 이행, 필요시 명시적 호환 경로. sourceStructure 품질과 혼동 금지.
04. 통합 코드리뷰, 반례 회귀, 전체 npm test, 동일 합성 성능 비교, 정확성/성능/호환성 판단. Windows native acceptance 별도. 실제 배포는 사용자 별도 승인.
- 기존 C5 개선 실측: compact 1843.149→254.629ms, summary241.497ms/4874B (70k/180k), 상세 모드 유지. 새 캐시나 추가 최적화 불필요. C4 owner lazy scan도 새 확정 결함 없음. freshness metadata 크기/mtime 한계 문서화됨; 검증 근거 없이 캐시/정확성 약화 금지.
- C2CT fresh test: e2e_run_command command:"npm test", timeoutSec:180, unique label, intent writesWorkspace:true needsNetwork:false destructive:false. operation_status의 pollAfterMs 준수, terminal output_read 확인. 한 번에 하나의 실행, stale command receipt 재사용 금지. 전체 테스트 실패는 실제 원인/격리 재실행으로 구분.
- 완료 보고는 결과/증거/차단 사항만. QuestBoard checkpoint 및 lane 해제. 기존 dirty와 다른 작업 보존.
