# Source Structure → Flow S5 API·보안 인계

상태: 기본 Apply 차단 유지. 로컬 단독 사용자만 명시적인 토큰으로 HTTP/MCP/CLI 적용 가능. 브라우저 Apply는 계속 비활성. 운영 DB·Flow의 적용은 별도 운영 승인과 검증이 필요하다.

## 새 API

- HTTP `GET /projects/:projectId/source-structure/flow-sync/candidates`: `offset`, `limit`(1~12), `pathPrefix`, 후속 페이지에는 `expectedSnapshotId`, `expectedSourceIndexedAt`. 서버가 보유한 최신 Code Map으로부터 경로·ID·집계만 반환한다.
- HTTP `POST /projects/:projectId/source-structure/flow-sync/preview`: `selectionKey`, `selectedSubsystemIds`(1~12), 선택적 `selectedRawAnchorIds`, `selectedRelationIds`, `offset`/`limit`/`pathPrefix`, 필수 `expectedSnapshotId`와 `expectedSourceIndexedAt`. preview 응답에 CAS용 `selectionFingerprint`, `expectedSelectionRevision`을 돌려준다.
- HTTP `POST /projects/:projectId/source-structure/flow-sync/apply`: Preview와 **정확히 동일한 선택·핀**과 `expectedSelectionFingerprint`, `expectedSelectionRevision`(신규면 `null`), `approved:true`. `x-questboard-request-id` 헤더와 `x-questboard-actor-id`·`x-questboard-actor-provider` 헤더가 필수지만 이 헤더들은 신원·권한 증명이 아니다. 런타임의 명시적 `authorizeSourceStructureApply(request, projectId, claimedActor)`가 인증된 Actor를 확인하지 못하면 항상 403 `source_structure_apply_unauthorized`.
- MCP/agent 도구: `questboard_list_source_structure_candidates`, `questboard_preview_source_structure_flow_sync`, `questboard_apply_source_structure_flow_sync`. 적용 권한은 호스트 내부의 `sourceStructureApplyAuthority`로만 부여되며 JSON/MCP tool arguments는 권한을 부여할 수 없다.
- CLI: `source-structure-candidates`, `source-structure-preview`, `source-structure-apply`. 선택 ID는 `--subsystems ID[,ID]`, `--anchors`, `--relations`에 입력. 적용에는 `--selection-fingerprint`, `--new-selection` 또는 `--selection-revision N`, `--approved`, `--request-id`가 필수. CLI actor 플래그도 인증이 아니다.

세 채널은 `src/adapters/agent-tools.ts`의 동일 계약과 `src/application/source-structure-channel.ts`의 입력 검증을 공유한다. **전체 Source Graph·subsystemPage·Flow binding은 클라이언트에서 받아들이지 않는다.** 선택된 page는 서버 캐시에서 매번 재생성한다. 같은 snapshotId/indexedAt 및 directoryDepth로 고정하면 subsystem ID를 서로 다른 페이지에서 최대 12개까지 고를 수 있다. 관계 선택 생략 시 근거 수 우선 24개를 반환하고 생략 수를 표시한다. 미리보기에는 pathPrefix, file/symbol count, from/to path, bounded evidence sample을 포함한다. 새 Flow 카드의 그룹/좌표는 자동 배치 전까지 미확정임을 표시한다. 최대 12 nodes / 24 relations / 관계당 16 evidence samples, 요청 본문 최대 24KiB, bounded pagination, deterministic pin/CAS/idempotency. 소스 본문·절대 호스트 경로·PHP 코드·credential·운영 DB 내용은 반환하지 않는다.

## 신뢰 경계와 배포 주의

기본적으로 서버의 적용 허용자(authorizer)는 없다. 로컬 단독 모드는 관리자 명시 설정 `QUESTBOARD_SOURCE_STRUCTURE_APPLY_TOKEN` (무작위 URL-safe 32~128자)으로만 활성화하며 localhost 바인딩에서만 허용한다. 데몬 시작 환경과 같은 기기의 MCP/CLI 클라이언트에 같은 토큰을 설정해야 한다. 직접 HTTP apply에는 `x-questboard-source-structure-apply-token` 헤더를 사용한다. 클라이언트는 루프백 목적지에만 토큰을 보내고 서버는 연결 출발지의 루프백 및 토큰 일치를 확인한다. 토큰 보유자는 이 데몬의 모든 프로젝트에 적용 권한을 가지므로 엄격히 보관한다. Tailnet/LAN 바인딩에서 토큰 구성을 시도하면 데몬이 시작을 거부한다. HTTP의 `x-questboard-daemon-client:1`, actor 헤더, 승인 플래그만으로는 인증되지 않는다. S6 웹 Apply 버튼은 계속 닫혀 있다.

기존 `questboard_preview_code_map_investigation_sync` / `questboard_apply_code_map_investigation_sync`, 저장소의 기존 6-role binding, 수동 Flow는 건드리지 않았다. S4 적용 엔진은 수동 제목·위치·링크 변경과 detached/stale/evidence_changed binding을 자동 복구하지 않는다. 하나의 BEGIN IMMEDIATE 안에서 Flow 생성+S3 receipt를 처리한다.

## 검증 및 S6

`tests/source-structure-sync-s5.test.ts` 9개: HTTP/MCP/CLI 후보와 미리보기 일치, 인증 없는 Apply 거절, 인증 주입을 사용한 3채널 동일 request replay, CAS/동시 적용 충돌, 핀 변경, cross-project, malformed/DoS, CLI 명시 승인, 기존 도구 계약 검증. `npm:test` 전체 318/318 PASS, `npm:typecheck`, `npm:check:web`, `npm:test:race` 별도 PASS. 검증은 메모리 또는 독립 임시 SQLite만 사용한다.

S6는 새 UI에서 read-only 후보·미리보기를 제공할 수 있으나, **기존 로그인/서버가 확인 가능한 mutation 권한이 준비되지 않으면 Apply 버튼을 활성화하지 말 것**. 미리보기에는 `stale`, `detached`, `blocked`, `evidence_changed`를 명확하게 노출한다. 운영 배포·서비스 재시작·도구 카탈로그 refresh, 비공개 PHP 실데이터 검증은 별도 명시 승인 때만 한다.
