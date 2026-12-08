# API compatibility matrix

Routes of the reference API compared with the routes registered on the platform.
A route matches when the method and the path are equal once parameter names are ignored
(`{id}`, `{session_id}` and `:sessionId` are the same placeholder).

Produced by `tools/contract/compat-matrix.mjs`; do not edit by hand. A matching route says the endpoint exists,
not that every request and response field is equivalent.

## Summary

| Status | Routes | Share |
| --- | ---: | ---: |
| implemented | 137 | 97.9% |
| stub (501) | 3 | 2.1% |
| missing | 0 | 0.0% |
| **reference API total** | **140** | 100.0% |

Registered (implemented or stub): 140 of 140 (100.0%).
Routes of the platform that the reference API does not have: 20.

## Reference API routes by area

| Area | implemented | stub (501) | missing | Total |
| --- | ---: | ---: | ---: | ---: |
| agent-access | 3 | 1 | 0 | 4 |
| applications | 10 | 0 | 0 | 10 |
| batch-sessions | 6 | 0 | 0 | 6 |
| billing | 1 | 0 | 0 | 1 |
| certificates | 3 | 0 | 0 | 3 |
| events | 2 | 0 | 0 | 2 |
| extensions | 4 | 0 | 0 | 4 |
| identities | 9 | 0 | 0 | 9 |
| integrations | 3 | 0 | 0 | 3 |
| profiles | 4 | 0 | 0 | 4 |
| sessions | 46 | 0 | 0 | 46 |
| task | 17 | 0 | 0 | 17 |
| tasks | 2 | 2 | 0 | 4 |
| tools | 6 | 0 | 0 | 6 |
| volumes | 13 | 0 | 0 | 13 |
| webhooks | 8 | 0 | 0 | 8 |

### agent-access

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/agent-access` | implemented |
| POST | `/v1/agent-access` | implemented |
| GET | `/v1/agent-access/appendix/{appendixRef}` | stub (501) |
| GET | `/v1/agent-access/challenge` | implemented |

### applications

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/applications` | implemented |
| POST | `/v1/applications` | implemented |
| GET | `/v1/applications/{applicationId}` | implemented |
| DELETE | `/v1/applications/{applicationId}` | implemented |
| GET | `/v1/applications/{applicationId}/auth-flows` | implemented |
| POST | `/v1/applications/{applicationId}/auth-flows` | implemented |
| PATCH | `/v1/applications/{applicationId}/auth-flows/{authFlowId}` | implemented |
| DELETE | `/v1/applications/{applicationId}/auth-flows/{authFlowId}` | implemented |
| GET | `/v1/applications/{applicationId}/identities` | implemented |
| POST | `/v1/applications/{applicationId}/tokens` | implemented |

### batch-sessions

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/batch-sessions` | implemented |
| POST | `/v1/batch-sessions` | implemented |
| GET | `/v1/batch-sessions/{batch_id}` | implemented |
| PATCH | `/v1/batch-sessions/{batch_id}` | implemented |
| DELETE | `/v1/batch-sessions/{batch_id}` | implemented |
| POST | `/v1/batch-sessions/{batch_id}/retry` | implemented |

### billing

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/billing` | implemented |

### certificates

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/certificates` | implemented |
| POST | `/v1/certificates` | implemented |
| DELETE | `/v1/certificates/{name}` | implemented |

### events

| Method | Path | Status |
| --- | --- | --- |
| POST | `/v1/events/{event_name}` | implemented |
| POST | `/v1/events/{event_name}/wait` | implemented |

### extensions

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/extensions` | implemented |
| POST | `/v1/extensions` | implemented |
| GET | `/v1/extensions/{id}` | implemented |
| DELETE | `/v1/extensions/{id}` | implemented |

### identities

| Method | Path | Status |
| --- | --- | --- |
| POST | `/v1/identities` | implemented |
| POST | `/v1/identities/dynamic/finalize/{session_id}` | implemented |
| POST | `/v1/identities/dynamic/resolve/{session_id}` | implemented |
| POST | `/v1/identities/dynamic/start/{session_id}` | implemented |
| GET | `/v1/identities/dynamic/state/{session_id}` | implemented |
| GET | `/v1/identities/{identityId}` | implemented |
| PUT | `/v1/identities/{identityId}` | implemented |
| DELETE | `/v1/identities/{identityId}` | implemented |
| POST | `/v1/identities/{identityId}/reauthenticate` | implemented |

### integrations

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/integrations` | implemented |
| POST | `/v1/integrations` | implemented |
| DELETE | `/v1/integrations/{integrationId}` | implemented |

### profiles

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/profiles` | implemented |
| POST | `/v1/profiles` | implemented |
| GET | `/v1/profiles/{name}` | implemented |
| DELETE | `/v1/profiles/{name}` | implemented |

### sessions

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/sessions` | implemented |
| POST | `/v1/sessions` | implemented |
| DELETE | `/v1/sessions/all` | implemented |
| GET | `/v1/sessions/all/status` | implemented |
| POST | `/v1/sessions/async` | implemented |
| GET | `/v1/sessions/async/{request_id}/status` | implemented |
| GET | `/v1/sessions/history` | implemented |
| GET | `/v1/sessions/pending-interventions` | implemented |
| GET | `/v1/sessions/{sessionId}/agent/files` | implemented |
| POST | `/v1/sessions/{sessionId}/agent/files` | implemented |
| GET | `/v1/sessions/{sessionId}/clipboard` | implemented |
| POST | `/v1/sessions/{sessionId}/clipboard` | implemented |
| POST | `/v1/sessions/{sessionId}/copy` | implemented |
| POST | `/v1/sessions/{sessionId}/drag-and-drop` | implemented |
| POST | `/v1/sessions/{sessionId}/goto` | implemented |
| POST | `/v1/sessions/{sessionId}/keyboard/shortcut` | implemented |
| POST | `/v1/sessions/{sessionId}/keyboard/type` | implemented |
| POST | `/v1/sessions/{sessionId}/mouse/click` | implemented |
| POST | `/v1/sessions/{sessionId}/mouse/doubleClick` | implemented |
| POST | `/v1/sessions/{sessionId}/mouse/down` | implemented |
| POST | `/v1/sessions/{sessionId}/mouse/move` | implemented |
| POST | `/v1/sessions/{sessionId}/mouse/up` | implemented |
| POST | `/v1/sessions/{sessionId}/paste` | implemented |
| GET | `/v1/sessions/{sessionId}/screenshot` | implemented |
| POST | `/v1/sessions/{sessionId}/scroll` | implemented |
| POST | `/v1/sessions/{sessionId}/uploads` | implemented |
| GET | `/v1/sessions/{session_id}` | implemented |
| DELETE | `/v1/sessions/{session_id}` | implemented |
| POST | `/v1/sessions/{session_id}/agent/pause` | implemented |
| GET | `/v1/sessions/{session_id}/agent/requested-human-intervention` | implemented |
| POST | `/v1/sessions/{session_id}/agent/respond-to-human-intervention` | implemented |
| POST | `/v1/sessions/{session_id}/agent/resume` | implemented |
| GET | `/v1/sessions/{session_id}/downloads` | implemented |
| GET | `/v1/sessions/{session_id}/pages` | implemented |
| GET | `/v1/sessions/{session_id}/recordings` | implemented |
| POST | `/v1/sessions/{session_id}/recordings/pause` | implemented |
| GET | `/v1/sessions/{session_id}/recordings/primary/fetch` | implemented |
| POST | `/v1/sessions/{session_id}/recordings/resume` | implemented |
| DELETE | `/v1/sessions/{session_id}/recordings/{recording_id}` | implemented |
| GET | `/v1/sessions/{session_id}/tags` | implemented |
| PUT | `/v1/sessions/{session_id}/tags` | implemented |
| DELETE | `/v1/sessions/{session_id}/tags` | implemented |
| GET | `/v1/sessions/{session_id}/tokens` | implemented |
| POST | `/v1/sessions/{session_id}/tokens` | implemented |
| GET | `/v1/sessions/{session_id}/tokens/{token_id}` | implemented |
| DELETE | `/v1/sessions/{session_id}/tokens/{token_id}` | implemented |

### task

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/task` | implemented |
| POST | `/v1/task` | implemented |
| POST | `/v1/task/run` | implemented |
| POST | `/v1/task/run/{taskName}` | implemented |
| GET | `/v1/task/{taskId}` | implemented |
| PUT | `/v1/task/{taskId}` | implemented |
| DELETE | `/v1/task/{taskId}` | implemented |
| POST | `/v1/task/{taskId}/deploy` | implemented |
| GET | `/v1/task/{taskId}/draft` | implemented |
| POST | `/v1/task/{taskId}/draft` | implemented |
| GET | `/v1/task/{taskId}/executions` | implemented |
| GET | `/v1/task/{taskId}/executions/{executionId}` | implemented |
| GET | `/v1/task/{taskId}/latest` | implemented |
| GET | `/v1/task/{taskId}/versions` | implemented |
| GET | `/v1/task/{taskId}/{taskVersion}` | implemented |
| POST | `/v1/task/{taskId}/{taskVersion}` | implemented |
| DELETE | `/v1/task/{taskId}/{taskVersion}` | implemented |

### tasks

| Method | Path | Status |
| --- | --- | --- |
| POST | `/v2/tasks/generate` | stub (501) |
| GET | `/v2/tasks/runs/{runId}/status` | implemented |
| GET | `/v2/tasks/{taskId}/generation-status` | stub (501) |
| POST | `/v2/tasks/{taskId}/run` | implemented |

### tools

| Method | Path | Status |
| --- | --- | --- |
| POST | `/v1/tools/execute-code` | implemented |
| POST | `/v1/tools/fetch/webpage` | implemented |
| POST | `/v1/tools/page-pdf` | implemented |
| POST | `/v1/tools/perform-web-task` | implemented |
| GET | `/v1/tools/perform-web-task/{workflowId}/status` | implemented |
| POST | `/v1/tools/screenshot` | implemented |

### volumes

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/volumes` | implemented |
| POST | `/v1/volumes` | implemented |
| GET | `/v1/volumes/by-name/{name}` | implemented |
| GET | `/v1/volumes/{volume_id}` | implemented |
| DELETE | `/v1/volumes/{volume_id}` | implemented |
| POST | `/v1/volumes/{volume_id}/directories` | implemented |
| GET | `/v1/volumes/{volume_id}/files` | implemented |
| POST | `/v1/volumes/{volume_id}/files` | implemented |
| DELETE | `/v1/volumes/{volume_id}/files` | implemented |
| GET | `/v1/volumes/{volume_id}/files/download` | implemented |
| GET | `/v1/volumes/{volume_id}/files/stat` | implemented |
| POST | `/v1/volumes/{volume_id}/files/upload-url` | implemented |
| GET | `/v1/volumes/{volume_id}/paths` | implemented |

### webhooks

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/webhooks` | implemented |
| POST | `/v1/webhooks` | implemented |
| GET | `/v1/webhooks/{id}` | implemented |
| PATCH | `/v1/webhooks/{id}` | implemented |
| DELETE | `/v1/webhooks/{id}` | implemented |
| GET | `/v1/webhooks/{id}/events` | implemented |
| POST | `/v1/webhooks/{id}/rotate-secret` | implemented |
| POST | `/v1/webhooks/{id}/test` | implemented |

## Routes only the platform has

### .well-known

| Method | Path | Status |
| --- | --- | --- |
| GET | `/.well-known/http-message-signatures-directory` | implemented |

### agent-access

| Method | Path | Status |
| --- | --- | --- |
| DELETE | `/v1/agent-access/{request_id}` | implemented |
| POST | `/v1/agent-access/{request_id}/approve` | implemented |
| POST | `/v1/agent-access/{request_id}/deny` | implemented |

### cdp

| Method | Path | Status |
| --- | --- | --- |
| GET | `/cdp/{session_id}/json/list` | implemented |
| GET | `/cdp/{session_id}/json/version` | implemented |

### health

| Method | Path | Status |
| --- | --- | --- |
| GET | `/health` | implemented |

### live

| Method | Path | Status |
| --- | --- | --- |
| GET | `/live/{session_id}` | implemented |

### llm-providers

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/llm-providers` | implemented |
| POST | `/v1/llm-providers` | implemented |
| GET | `/v1/llm-providers/{providerId}` | implemented |
| PATCH | `/v1/llm-providers/{providerId}` | implemented |
| DELETE | `/v1/llm-providers/{providerId}` | implemented |

### openapi.json

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/openapi.json` | implemented |

### site-actions

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/site-actions` | implemented |
| POST | `/v1/site-actions` | implemented |
| GET | `/v1/site-actions/{actionId}` | implemented |
| DELETE | `/v1/site-actions/{actionId}` | implemented |
| POST | `/v1/site-actions/{actionId}/run` | implemented |

### volumes

| Method | Path | Status |
| --- | --- | --- |
| GET | `/v1/volumes/{volume_id}/files/signed-download` | implemented |
