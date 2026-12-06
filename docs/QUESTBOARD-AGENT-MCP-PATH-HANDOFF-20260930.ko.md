# QuestBoard Agent → MCP API 경로 인수인계

상태: 경로 검증 완료 / 추가 감사 1건만 남김
날짜: 2026-09-30
기준 branch: `main`
기준 HEAD: `04856bd50e06fb9ba2710b283ad63880e7a02b6e`

## 목적

에이전트가 QuestBoard를 MCP API로 사용할 때 Web/HTTP와 다른 임시 상태나 별도 Code Map을 타지 않고, 동일 daemon / application service / persisted graph를 사용하는지 확인한다.

## 확인된 실제 경로

에이전트 MCP 호출은 다음 단일 경로를 탄다.

1. MCP client
2. `src/adapters/mcp/main.ts`
3. `runQuestBoardMcpProxyStdio()` in `src/adapters/mcp/mcp-proxy.ts`
4. `QuestBoardDaemonClient.forwardMcp()` in `src/adapters/daemon-client.ts`
5. daemon의 `POST /_questboard/mcp-proxy`
6. `createQuestBoardMcpHandler()` in `src/adapters/mcp/mcp-server.ts`
7. MCP `tools/list`은 `QUESTBOARD_AGENT_TOOLS`를 그대로 노출
8. MCP `tools/call`은 `executeQuestBoardAgentTool(runtime, name, args)`로 전달
9. `executeQuestBoardAgentTool()`이 동일 `QuestBoardService`, `CodeMapService`, Code Scope, Investigation Sync 등의 application service를 호출
10. Investigation / Flow는 동일 persisted QuestBoard graph를 사용

즉 MCP 전용 별도 DB, 별도 Code Map cache, 별도 Flow graph는 없다. MCP stdio process는 thin proxy이고 정본 상태는 shared QuestBoard daemon에 있다.

## 소스에서 확인한 핵심 근거

### MCP proxy는 shared daemon client

`src/adapters/mcp/main.ts`는 daemon health를 확인한 뒤 `runQuestBoardMcpProxyStdio(client)`만 실행한다.

`src/adapters/mcp/mcp-proxy.ts`는 각 JSON-RPC message를 `client.forwardMcp(sessionId, message)`로 daemon에 전달한다.

`src/adapters/daemon-client.ts`의 `forwardMcp()`는 `POST /_questboard/mcp-proxy`를 호출하며 daemon client header를 사용한다.

### daemon에서 동일 runtime/application service로 연결

`src/server/http-api.ts`의 `/_questboard/mcp-proxy` handler는 현재 daemon의 `service`, `codeMapService`, `codeMapAugmentationService`, `codeScopeBindingService`, `agentFocusService`, `codeMapInvestigationSyncService`를 `createQuestBoardMcpHandler()`에 그대로 주입한다.

`src/adapters/mcp/mcp-server.ts`의 `tools/call`은 최종적으로 `executeQuestBoardAgentTool(runtime, name, args)`를 호출한다.

### Code Map agent surface

`src/adapters/agent-tools.ts`에는 다음 bounded MCP agent tools가 있다.

- `questboard_get_code_map_status`
- `questboard_query_code_map`
- `questboard_refresh_code_map`
- provider capability/install request tools
- Code Scope binding tools
- manual relation tools
- `questboard_preview_code_map_investigation_sync`
- `questboard_apply_code_map_investigation_sync`

Code Map query는 `requireCodeMapService(context).query(...)`를 직접 사용하며, status/refresh도 같은 `CodeMapService`를 사용한다.

## 이미 존재하는 regression/evidence

### Shared daemon / multi MCP session

`tests/mcp-runtime.test.ts`

- daemon 1개 + MCP stdio proxy 2개가 동일 project/task 상태를 본다.
- CLI와 HTTP도 동일 daemon state를 읽는다.
- MCP stdio session 종료 후 daemon state는 유지된다.
- 다른 DB identity로 잘못 attach하려 하면 fail-fast 한다.

### MCP Code Map lifecycle

`tests/code-map-agent-lifecycle.test.ts`

- MCP `tools/list`에 lifecycle tools가 노출된다.
- MCP refresh에 임의 `rootPath`를 넣어도 무시되고 canonical Project `rootPath`만 사용한다.
- provider failure도 MCP error surface로 전달된다.

### MCP bounded Code Map query

`tests/code-map-query.test.ts`

- HTTP bounded query와 MCP `questboard_query_code_map`이 같은 semantics를 사용한다.
- callers/neighborhood 등 bounded query 결과를 직접 검증한다.

### MCP Code Map → Investigation → Flow

`tests/code-map-sync-actual-scip-e2e.test.ts`

- 실제 SCIP 기반 graph 생성 후 HTTP Flow graph를 확인한다.
- MCP preview가 기존 6 nodes / 5 relations를 `unchanged`로 본다.
- MCP apply 재실행이 idempotent하며 새 node/relation을 만들지 않는다.

독립 리뷰에서도 Live Flow API `/projects/:id/investigation/graph`가 실제 persisted Investigation graph의 `code-map/application_service` node를 읽는 것을 확인했다.

## 현재 live 상태 메모

최근 managed MCP `questboard_get_code_map_status` 직접 호출은 정상 동작했다.

- `indexed=true`
- `snapshotSource=persisted`
- `freshness=stale`
- `staleReason=source_changed`

이 stale은 persistence 실패가 아니라 마지막 Code Map index 이후 repo 문서 정리/커밋으로 source manifest가 달라졌기 때문에 예상되는 정상 상태다. 정책상 자동 re-index하지 않고, 필요할 때만 명시적 Refresh/Re-index 한다.

## 사용자/에이전트 권장 사용 흐름

1. Task resume 후 source 탐색이 필요하면 먼저 `questboard_get_code_map_status`.
2. `current`면 그대로 bounded `questboard_query_code_map` 사용.
3. `stale`이어도 기존 graph는 query/Investigation/Flow에 사용 가능.
4. 최신 source 구조가 실제로 필요한 경우에만 `questboard_refresh_code_map` 명시 호출.
5. 전체 graph preload 대신 find → hierarchy/relations/neighborhood 식으로 bounded 탐색.
6. Code Map에서 Flow로 올릴 때 preview → exact projection fingerprint → apply 순서 유지.

## 남은 감사 포인트 1건

`src/adapters/mcp/mcp-server.ts`에는 mutation call에 `requestId`가 없을 때 deterministic requestId를 자동 생성하는 `MUTATING_TOOLS` set이 있다.

다음 채팅에서는 **현재 `QUESTBOARD_AGENT_TOOLS`의 모든 durable mutation tool과 `MUTATING_TOOLS`가 정확히 일치하는지** 한 번 독립 감사한다.

특히 최근 추가된 Flow Work Group mutation, checkpoint 계열, Code Map 관련 mutation들이 의도대로 포함/제외되어 있는지 확인한다.

주의:
- `agent focus`는 ephemeral이라 기존 문서상 normal mutation receipt 대상에서 의도적으로 제외된 사례가 있다.
- 따라서 단순히 이름이 set에 없다고 버그로 판정하지 말고 각 mutation의 persistence/idempotency contract를 확인할 것.
- 현재까지 MCP API 기능 경로 자체의 분리/불일치 문제는 발견되지 않았다.

## 작업 규칙

- working tree를 먼저 확인한다.
- unrelated change를 reset/checkout/clean/delete/revert 하지 않는다.
- 이 handoff를 사실로 맹신하지 말고 current source와 live MCP를 다시 대조한다.
- 변경이 필요하면 targeted regression 후 전체 verify를 수행한다.
- commit/push/deploy는 사용자 승인 없이 하지 않는다.
