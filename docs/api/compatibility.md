# API compatibility matrix

Routes of the reference API compared with the routes registered on the platform.
A route matches when the method and the path are equal once parameter names are ignored
(`{id}`, `{session_id}` and `:sessionId` are the same placeholder).

Produced by `tools/contract/compat-matrix.mjs`; do not edit by hand.

## The three levels

Every route of the reference API is rated on three levels. Each level includes the one before it.

1. **Registered.** The platform has a route with the same method and path.
2. **Implemented.** The route does its work. A registered route that is not implemented answers `501`.
3. **Validated by schema.** A client library of the reference API called the route on a running platform,
   at least one call succeeded, and every request body and every successful response body matched the
   schemas of the reference description. The label names the client that made the calls.

A route that is implemented but not validated is not known to be wrong. Either no client called it in the
validation run, no call succeeded there (some routes need a language model, a third-party account or a
second machine), or a field differed. Differences are listed at the end.

## Summary

| Level | Routes | Share |
| --- | ---: | ---: |
| 1. registered | 140 | 100.0% |
| 2. implemented | 137 | 97.9% |
| 3. validated by schema | 73 | 52.1% |
| **reference API total** | **140** | 100.0% |

Not registered: 0. Registered and answering `501`: 3.
Routes of the platform that the reference API does not have: 21.

The validation run recorded 245 calls. Of the implemented routes, 33 showed a difference, 10 had no successful call and 21 were not called.

## Routes that answer 501

| Method | Path | Reason |
| --- | --- | --- |
| GET | `/v1/agent-access/appendix/{appendixRef}` | The reference service publishes supplementary access documents of its own here. A local platform has no such documents, and inventing them would mislead the agents that read them. |
| POST | `/v2/tasks/generate` | Generating a task from a description needs a language model, and no model is included. Tasks are written as definitions, or recorded, and the browsing agent runs with a provider that the user adds. |
| GET | `/v2/tasks/{taskId}/generation-status` | Status of the generation above. It exists only together with it. |

## Reference API routes by area

| Area | Registered | Implemented | Validated | Total |
| --- | ---: | ---: | ---: | ---: |
| agent-access | 4 | 3 | 0 | 4 |
| applications | 10 | 10 | 0 | 10 |
| batch-sessions | 6 | 6 | 2 | 6 |
| billing | 1 | 1 | 0 | 1 |
| certificates | 3 | 3 | 3 | 3 |
| events | 2 | 2 | 2 | 2 |
| extensions | 4 | 4 | 2 | 4 |
| identities | 9 | 9 | 0 | 9 |
| integrations | 3 | 3 | 0 | 3 |
| profiles | 4 | 4 | 4 | 4 |
| sessions | 46 | 46 | 37 | 46 |
| task | 17 | 17 | 0 | 17 |
| tasks | 4 | 2 | 0 | 4 |
| tools | 6 | 6 | 2 | 6 |
| volumes | 13 | 13 | 13 | 13 |
| webhooks | 8 | 8 | 8 | 8 |

### agent-access

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| GET | `/v1/agent-access` | yes | yes | differences: 8 |
| POST | `/v1/agent-access` | yes | yes | no: not exercised |
| GET | `/v1/agent-access/appendix/{appendixRef}` | yes | no | no: answers 501 |
| GET | `/v1/agent-access/challenge` | yes | yes | no: no successful call |

### applications

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| GET | `/v1/applications` | yes | yes | differences: 2 |
| POST | `/v1/applications` | yes | yes | differences: 1 |
| GET | `/v1/applications/{applicationId}` | yes | yes | differences: 9 |
| DELETE | `/v1/applications/{applicationId}` | yes | yes | differences: 2 |
| GET | `/v1/applications/{applicationId}/auth-flows` | yes | yes | differences: 2 |
| POST | `/v1/applications/{applicationId}/auth-flows` | yes | yes | differences: 1 |
| PATCH | `/v1/applications/{applicationId}/auth-flows/{authFlowId}` | yes | yes | differences: 9 |
| DELETE | `/v1/applications/{applicationId}/auth-flows/{authFlowId}` | yes | yes | differences: 2 |
| GET | `/v1/applications/{applicationId}/identities` | yes | yes | differences: 2 |
| POST | `/v1/applications/{applicationId}/tokens` | yes | yes | differences: 1 |

### batch-sessions

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| GET | `/v1/batch-sessions` | yes | yes | differences: 1 |
| POST | `/v1/batch-sessions` | yes | yes | yes (py, ts) |
| GET | `/v1/batch-sessions/{batch_id}` | yes | yes | differences: 4 |
| PATCH | `/v1/batch-sessions/{batch_id}` | yes | yes | no: no successful call |
| DELETE | `/v1/batch-sessions/{batch_id}` | yes | yes | yes (py, ts) |
| POST | `/v1/batch-sessions/{batch_id}/retry` | yes | yes | no: no successful call |

### billing

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| GET | `/v1/billing` | yes | yes | differences: 5 |

### certificates

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| GET | `/v1/certificates` | yes | yes | yes (py, ts) |
| POST | `/v1/certificates` | yes | yes | yes (py, ts) |
| DELETE | `/v1/certificates/{name}` | yes | yes | yes (py, ts) |

### events

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| POST | `/v1/events/{event_name}` | yes | yes | yes (py, ts) |
| POST | `/v1/events/{event_name}/wait` | yes | yes | yes (py, ts) |

### extensions

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| GET | `/v1/extensions` | yes | yes | yes (py, ts) |
| POST | `/v1/extensions` | yes | yes | yes (py, ts) |
| GET | `/v1/extensions/{id}` | yes | yes | differences: 2 |
| DELETE | `/v1/extensions/{id}` | yes | yes | differences: 2 |

### identities

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| POST | `/v1/identities` | yes | yes | differences: 1 |
| POST | `/v1/identities/dynamic/finalize/{session_id}` | yes | yes | no: not exercised |
| POST | `/v1/identities/dynamic/resolve/{session_id}` | yes | yes | no: not exercised |
| POST | `/v1/identities/dynamic/start/{session_id}` | yes | yes | no: not exercised |
| GET | `/v1/identities/dynamic/state/{session_id}` | yes | yes | no: no successful call |
| GET | `/v1/identities/{identityId}` | yes | yes | differences: 8 |
| PUT | `/v1/identities/{identityId}` | yes | yes | differences: 5 |
| DELETE | `/v1/identities/{identityId}` | yes | yes | differences: 2 |
| POST | `/v1/identities/{identityId}/reauthenticate` | yes | yes | differences: 4 |

### integrations

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| GET | `/v1/integrations` | yes | yes | differences: 3 |
| POST | `/v1/integrations` | yes | yes | no: no successful call |
| DELETE | `/v1/integrations/{integrationId}` | yes | yes | no: not exercised |

### profiles

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| GET | `/v1/profiles` | yes | yes | yes (py, ts) |
| POST | `/v1/profiles` | yes | yes | yes (py, ts) |
| GET | `/v1/profiles/{name}` | yes | yes | yes (py, ts) |
| DELETE | `/v1/profiles/{name}` | yes | yes | yes (py, ts) |

### sessions

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| GET | `/v1/sessions` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions` | yes | yes | yes (py, ts) |
| DELETE | `/v1/sessions/all` | yes | yes | yes (py, ts) |
| GET | `/v1/sessions/all/status` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/async` | yes | yes | yes (py, ts) |
| GET | `/v1/sessions/async/{request_id}/status` | yes | yes | differences: 1 |
| GET | `/v1/sessions/history` | yes | yes | yes (py, ts) |
| GET | `/v1/sessions/pending-interventions` | yes | yes | yes (py, ts) |
| GET | `/v1/sessions/{sessionId}/agent/files` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{sessionId}/agent/files` | yes | yes | differences: 3 |
| GET | `/v1/sessions/{sessionId}/clipboard` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{sessionId}/clipboard` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{sessionId}/copy` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{sessionId}/drag-and-drop` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{sessionId}/goto` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{sessionId}/keyboard/shortcut` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{sessionId}/keyboard/type` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{sessionId}/mouse/click` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{sessionId}/mouse/doubleClick` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{sessionId}/mouse/down` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{sessionId}/mouse/move` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{sessionId}/mouse/up` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{sessionId}/paste` | yes | yes | yes (py, ts) |
| GET | `/v1/sessions/{sessionId}/screenshot` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{sessionId}/scroll` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{sessionId}/uploads` | yes | yes | differences: 5 |
| GET | `/v1/sessions/{session_id}` | yes | yes | yes (py, ts) |
| DELETE | `/v1/sessions/{session_id}` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{session_id}/agent/pause` | yes | yes | yes (py, ts) |
| GET | `/v1/sessions/{session_id}/agent/requested-human-intervention` | yes | yes | differences: 2 |
| POST | `/v1/sessions/{session_id}/agent/respond-to-human-intervention` | yes | yes | no: no successful call |
| POST | `/v1/sessions/{session_id}/agent/resume` | yes | yes | yes (py, ts) |
| GET | `/v1/sessions/{session_id}/downloads` | yes | yes | differences: 1 |
| GET | `/v1/sessions/{session_id}/pages` | yes | yes | yes (py, ts) |
| GET | `/v1/sessions/{session_id}/recordings` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{session_id}/recordings/pause` | yes | yes | differences: 2 |
| GET | `/v1/sessions/{session_id}/recordings/primary/fetch` | yes | yes | differences: 1 |
| POST | `/v1/sessions/{session_id}/recordings/resume` | yes | yes | differences: 2 |
| DELETE | `/v1/sessions/{session_id}/recordings/{recording_id}` | yes | yes | yes (ts) |
| GET | `/v1/sessions/{session_id}/tags` | yes | yes | yes (py, ts) |
| PUT | `/v1/sessions/{session_id}/tags` | yes | yes | yes (py, ts) |
| DELETE | `/v1/sessions/{session_id}/tags` | yes | yes | yes (ts) |
| GET | `/v1/sessions/{session_id}/tokens` | yes | yes | yes (py, ts) |
| POST | `/v1/sessions/{session_id}/tokens` | yes | yes | yes (py, ts) |
| GET | `/v1/sessions/{session_id}/tokens/{token_id}` | yes | yes | yes (ts) |
| DELETE | `/v1/sessions/{session_id}/tokens/{token_id}` | yes | yes | yes (ts) |

### task

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| GET | `/v1/task` | yes | yes | differences: 4 |
| POST | `/v1/task` | yes | yes | no: no successful call |
| POST | `/v1/task/run` | yes | yes | no: not exercised |
| POST | `/v1/task/run/{taskName}` | yes | yes | no: not exercised |
| GET | `/v1/task/{taskId}` | yes | yes | no: not exercised |
| PUT | `/v1/task/{taskId}` | yes | yes | no: not exercised |
| DELETE | `/v1/task/{taskId}` | yes | yes | no: not exercised |
| POST | `/v1/task/{taskId}/deploy` | yes | yes | no: not exercised |
| GET | `/v1/task/{taskId}/draft` | yes | yes | no: not exercised |
| POST | `/v1/task/{taskId}/draft` | yes | yes | no: not exercised |
| GET | `/v1/task/{taskId}/executions` | yes | yes | no: not exercised |
| GET | `/v1/task/{taskId}/executions/{executionId}` | yes | yes | no: not exercised |
| GET | `/v1/task/{taskId}/latest` | yes | yes | no: not exercised |
| GET | `/v1/task/{taskId}/versions` | yes | yes | no: not exercised |
| GET | `/v1/task/{taskId}/{taskVersion}` | yes | yes | no: not exercised |
| POST | `/v1/task/{taskId}/{taskVersion}` | yes | yes | no: not exercised |
| DELETE | `/v1/task/{taskId}/{taskVersion}` | yes | yes | no: not exercised |

### tasks

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| POST | `/v2/tasks/generate` | yes | no | no: answers 501 |
| GET | `/v2/tasks/runs/{runId}/status` | yes | yes | no: no successful call |
| GET | `/v2/tasks/{taskId}/generation-status` | yes | no | no: answers 501 |
| POST | `/v2/tasks/{taskId}/run` | yes | yes | no: not exercised |

### tools

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| POST | `/v1/tools/execute-code` | yes | yes | differences: 2 |
| POST | `/v1/tools/fetch/webpage` | yes | yes | yes (py, ts) |
| POST | `/v1/tools/page-pdf` | yes | yes | yes (py, ts) |
| POST | `/v1/tools/perform-web-task` | yes | yes | no: no successful call |
| GET | `/v1/tools/perform-web-task/{workflowId}/status` | yes | yes | no: no successful call |
| POST | `/v1/tools/screenshot` | yes | yes | differences: 1 |

### volumes

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| GET | `/v1/volumes` | yes | yes | yes (ts) |
| POST | `/v1/volumes` | yes | yes | yes (ts) |
| GET | `/v1/volumes/by-name/{name}` | yes | yes | yes (ts) |
| GET | `/v1/volumes/{volume_id}` | yes | yes | yes (ts) |
| DELETE | `/v1/volumes/{volume_id}` | yes | yes | yes (ts) |
| POST | `/v1/volumes/{volume_id}/directories` | yes | yes | yes (ts) |
| GET | `/v1/volumes/{volume_id}/files` | yes | yes | yes (ts) |
| POST | `/v1/volumes/{volume_id}/files` | yes | yes | yes (ts) |
| DELETE | `/v1/volumes/{volume_id}/files` | yes | yes | yes (ts) |
| GET | `/v1/volumes/{volume_id}/files/download` | yes | yes | yes (ts) |
| GET | `/v1/volumes/{volume_id}/files/stat` | yes | yes | yes (ts) |
| POST | `/v1/volumes/{volume_id}/files/upload-url` | yes | yes | yes (ts) |
| GET | `/v1/volumes/{volume_id}/paths` | yes | yes | yes (ts) |

### webhooks

| Method | Path | Registered | Implemented | Validated by schema |
| --- | --- | :---: | :---: | --- |
| GET | `/v1/webhooks` | yes | yes | yes (py, ts) |
| POST | `/v1/webhooks` | yes | yes | yes (py, ts) |
| GET | `/v1/webhooks/{id}` | yes | yes | yes (py, ts) |
| PATCH | `/v1/webhooks/{id}` | yes | yes | yes (py, ts) |
| DELETE | `/v1/webhooks/{id}` | yes | yes | yes (py, ts) |
| GET | `/v1/webhooks/{id}/events` | yes | yes | yes (py, ts) |
| POST | `/v1/webhooks/{id}/rotate-secret` | yes | yes | yes (py, ts) |
| POST | `/v1/webhooks/{id}/test` | yes | yes | yes (py, ts) |

## Differences found by the validation run

### GET `/v1/agent-access`

- response purpose: required field is missing
- response docs: required field is missing
- response credits: required field is missing
- response ttl_seconds: required field is missing
- response limits: required field is missing
- response flow: required field is missing
- response identity: required field is missing
- response next: required field is missing

### GET `/v1/applications`

- response applications: named by the reference, never returned
- response data: returned, not named by the reference

### POST `/v1/applications`

- response (status): status 200 is not one the reference lists (201, 400, 500)

### GET `/v1/applications/{applicationId}`

- response auth_methods: named by the reference, never returned
- response created_at: named by the reference, never returned
- response description: named by the reference, never returned
- response id: named by the reference, never returned
- response identity_count: named by the reference, never returned
- response name: named by the reference, never returned
- response updated_at: named by the reference, never returned
- response url: named by the reference, never returned
- response data: returned, not named by the reference

### DELETE `/v1/applications/{applicationId}`

- response success: named by the reference, never returned
- response data: returned, not named by the reference

### GET `/v1/applications/{applicationId}/auth-flows`

- response auth_flows: named by the reference, never returned
- response data: returned, not named by the reference

### POST `/v1/applications/{applicationId}/auth-flows`

- response (status): status 200 is not one the reference lists (201, 400, 500)

### PATCH `/v1/applications/{applicationId}/auth-flows/{authFlowId}`

- response created_at: named by the reference, never returned
- response custom_fields: named by the reference, never returned
- response description: named by the reference, never returned
- response id: named by the reference, never returned
- response is_recommended: named by the reference, never returned
- response methods: named by the reference, never returned
- response name: named by the reference, never returned
- response updated_at: named by the reference, never returned
- response data: returned, not named by the reference

### DELETE `/v1/applications/{applicationId}/auth-flows/{authFlowId}`

- response success: named by the reference, never returned
- response data: returned, not named by the reference

### GET `/v1/applications/{applicationId}/identities`

- response identities: named by the reference, never returned
- response data: returned, not named by the reference

### POST `/v1/applications/{applicationId}/tokens`

- response (status): status 200 is not one the reference lists (201, 400, 404, 500)

### GET `/v1/batch-sessions`

- response data.batches[].actual_completion_time: null is not allowed

### GET `/v1/batch-sessions/{batch_id}`

- response data.error: null is not allowed
- response data.sessions[].error: null is not allowed
- response data.actual_completion_time: null is not allowed
- response data.sessions[].completed_at: null is not allowed

### GET `/v1/billing`

- response data.credits_used: required field is missing
- response data.included_credits: required field is missing
- response data.tier: required field is missing
- response data.credits: expected number, got object
- response data.billing_period: expected string, got object

### GET `/v1/extensions/{id}`

- response manifest.permissions: named by the reference, never returned
- response data: returned, not named by the reference

### DELETE `/v1/extensions/{id}`

- response data.data: named by the reference, never returned
- response data.status: returned, not named by the reference

### POST `/v1/identities`

- response (status): status 200 is not one the reference lists (201, 400, 500)

### GET `/v1/identities/{identityId}`

- response created_at: named by the reference, never returned
- response id: named by the reference, never returned
- response metadata: named by the reference, never returned
- response name: named by the reference, never returned
- response source: named by the reference, never returned
- response status: named by the reference, never returned
- response updated_at: named by the reference, never returned
- response data: returned, not named by the reference

### PUT `/v1/identities/{identityId}`

- response id: named by the reference, never returned
- response metadata: named by the reference, never returned
- response name: named by the reference, never returned
- response updated_at: named by the reference, never returned
- response data: returned, not named by the reference

### DELETE `/v1/identities/{identityId}`

- response message: named by the reference, never returned
- response data: returned, not named by the reference

### POST `/v1/identities/{identityId}/reauthenticate`

- response identityId: required field is missing
- response async: required field is missing
- response sessionId: required field is missing
- response auth_status: required field is missing

### GET `/v1/integrations`

- response data.integrations: named by the reference, never returned
- response data.count: returned, not named by the reference
- response data.items: returned, not named by the reference

### GET `/v1/sessions/async/{request_id}/status`

- response data.session.status: value is not one of the 5 allowed values

### POST `/v1/sessions/{sessionId}/agent/files`

- response data.file_paths: named by the reference, never returned
- response data.message: named by the reference, never returned
- response data.files: returned, not named by the reference

### POST `/v1/sessions/{sessionId}/uploads`

- response data.file_paths: named by the reference, never returned
- response data.attached: returned, not named by the reference
- response data.file_name: returned, not named by the reference
- response data.file_path: returned, not named by the reference
- response data.size: returned, not named by the reference

### GET `/v1/sessions/{session_id}/agent/requested-human-intervention`

- response data.status: required field is missing
- response data.requests: required field is missing

### GET `/v1/sessions/{session_id}/downloads`

- response (body): media type application/zip is not one the reference lists (application/json)

### POST `/v1/sessions/{session_id}/recordings/pause`

- response data.data: named by the reference, never returned
- response data.status: returned, not named by the reference

### GET `/v1/sessions/{session_id}/recordings/primary/fetch`

- response (body): media type video/x-motion-jpeg is not one the reference lists (video/mp4)

### POST `/v1/sessions/{session_id}/recordings/resume`

- response data.data: named by the reference, never returned
- response data.status: returned, not named by the reference

### GET `/v1/task`

- response data.tasks: required field is missing
- response data.total: required field is missing
- response data.page: required field is missing
- response data.limit: required field is missing

### POST `/v1/tools/execute-code`

- response success: required field is missing
- response message: required field is missing

### POST `/v1/tools/screenshot`

- response (body): media type image/jpeg is not one the reference lists (image/png)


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
| PUT | `/v1/volumes/{volume_id}/files/signed-upload` | implemented |
