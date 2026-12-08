export { createPlatform, DEFAULT_PORT, PLATFORM_VERSION, type Platform, type PlatformOptions } from './platform.js';
export { ApiError, errorBody } from './errors.js';

// Store
export { Store } from './store/store.js';
export type {
  ApiKeyRecord,
  AuditEventRecord,
  ProfileRecord,
  RecordingRecord,
  SessionEventRecord,
  SessionRecord,
  SessionTokenRecord,
} from './store/store.js';
export { resolveDataPaths, type DataPaths } from './store/paths.js';
export { MIGRATIONS } from './store/migrations.js';

// Engine
export type {
  CdpTransport,
  DriverCapabilities,
  DriverExit,
  DriverLaunchOptions,
  DriverSession,
  SessionDriver,
} from './engine/driver.js';
export {
  SessionEngine,
  type CreateSessionOptions,
  type ManagedSession,
  type SessionEngineOptions,
  type SessionHooks,
  type SessionPhase,
} from './engine/engine.js';
export { ChromiumProcDriver, buildChromiumArgs, type ChromiumProcDriverOptions } from './engine/chromium-proc.js';
export { resolveChromiumExecutable, type ResolvedExecutable } from './engine/resolve-executable.js';
export { CdpClient, CdpError, type CdpEvent } from './engine/cdp-client.js';
export { BrowserController, type PageEntry, type ScreencastFrame } from './engine/controller.js';
export { ProfileStore } from './profiles/profile-store.js';

// Schemas
export {
  BrowserSectionSchema,
  DEFAULT_SESSION_DEFAULTS,
  ProxyConfigSchema,
  SessionConfigSchema,
  SessionSectionSchema,
  redactSessionConfig,
  resolveSessionSettings,
  type PlatformSessionDefaults,
  type ResolvedSessionSettings,
  type SessionConfig,
} from './schema/session-config.js';
export { TOKEN_SCOPES, type TokenScope } from './schema/requests.js';

// API
export {
  API_SCOPES,
  ApiKeyService,
  PRIMARY_KEY_HEADER,
  extractApiKey,
  hasScope,
  parseCompatHeaders,
  type ApiKeyInput,
  type ApiScope,
} from './api/auth.js';
export { checkRequestOrigin, isHostAllowed, isOriginAllowed, type OriginPolicy } from './api/guards.js';
export { RateLimiter } from './api/rate-limit.js';
export { buildOpenApiDocument } from './api/openapi.js';
export type { ApiContext, RouteDefinition } from './api/route.js';

// Gateway, tokens, live view
export { CdpGateway, type GatewayAccess } from './gateway/gateway.js';
export { SessionTokenService, type MintTokenOptions, type MintedToken } from './tokens/session-tokens.js';
export { LiveView, type LiveViewOptions } from './liveview/liveview.js';
export { renderLiveViewPage } from './liveview/page.js';

// Recording
export { RecordingService } from './recording/service.js';
export { SessionRecorder, type FrameFilter } from './recording/recorder.js';
export {
  FfmpegEncoder,
  MjpegEncoder,
  createDefaultVideoEncoder,
  findFfmpeg,
  type EncodeInput,
  type EncodedVideo,
  type FrameIndexEntry,
  type VideoEncoder,
} from './recording/encoder.js';

// Resources
export { Resources, type ResourcesOptions } from './resources/resources.js';
export { EventBus, KNOWN_EVENT_TYPES, type PlatformEvent } from './resources/event-bus.js';
export {
  DEFAULT_WEBHOOK_RETRY_DELAYS_MS,
  WEBHOOK_SIGNATURE_HEADER,
  WebhookReplayGuard,
  WebhookService,
  signWebhookBody,
  verifyWebhookSignature,
  type WebhookDeliveryRecord,
  type WebhookOptions,
  type WebhookRecord,
} from './resources/webhooks.js';
export { SsrfError, checkTargetUrl, classifyAddress, type TargetPolicy } from './resources/ssrf.js';
export { BatchService, type BatchOptions, type BatchRecord } from './resources/batches.js';
export { VolumeService, type VolumeOptions, type VolumeRecord } from './resources/volumes.js';
export { SessionFileService, type SessionFileOptions } from './resources/session-files.js';
export { ExtensionService, type ExtensionOptions, type ExtensionRecord } from './resources/extensions.js';
export { CertificateService, type CertificateOptions, type CertificateRecord } from './resources/certificates.js';
export { IntegrationService, type IntegrationRecord } from './resources/integrations.js';
export { AgentAccessService, type AgentAccessOptions, type AgentAccessRecord } from './resources/agent-access.js';
export { CaptchaWatch, challengeResolvedSignal, type PendingChallenge } from './resources/captcha.js';
export {
  KEY_DIRECTORY_PATH,
  WebBotAuth,
  verifyRequestSignature,
  type WebBotAuthOptions,
} from './resources/web-bot-auth.js';

// Tools
export { htmlToMarkdown } from './tools/markdown.js';

// Automation
export { NOOP_EVENT_SINK, type EventSink } from './automation/db.js';
export { PageDriver, StepError, type Target } from './automation/page-driver.js';

// Identities
export { IdentityService, type AuthenticationResult, type CreateIdentityInput } from './identities/service.js';
export { LoginExecutor, type LoginOutcome } from './identities/login-executor.js';
export { HttpOtpInbox, type OtpInbox, type OtpRequest } from './identities/otp-inbox.js';
export type { ApplicationRecord, AuthFlowRecord, Credential, IdentityRecord, LoginConfig } from './identities/model.js';

// Agent
export {
  ChatCompletionsProvider,
  LlmError,
  MessagesProvider,
  MockProvider,
  type HttpProviderOptions,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
} from './agent/llm.js';
export { LLM_PROVIDER_KINDS, LlmRegistry, type LlmProviderInput, type LlmProviderRecord } from './agent/llm-registry.js';
export { runAgent, type AgentAction, type AgentRunResult } from './agent/agent.js';
export { AgentService, type WebTaskInput, type WebTaskOutcome } from './agent/service.js';
export { InterventionRegistry, type HumanInterventionRequest } from './agent/interventions.js';
export { MockComputerUseAdapter, type ComputerUseAction, type ComputerUseAdapter } from './agent/computer-use.js';

// Tasks
export { TaskService, type RunOptions } from './tasks/service.js';
export {
  TaskDefinitionSchema,
  TaskStepSchema,
  type SiteActionRecord,
  type TaskDefinition,
  type TaskExecutionRecord,
  type TaskRecord,
  type TaskStep,
} from './tasks/model.js';
export { runSandboxed, type SandboxOptions, type SandboxResult } from './tasks/sandbox.js';
export { nextCronTime, parseCron } from './tasks/cron.js';
export { evaluateExpression, renderTemplate } from './tasks/expr.js';
