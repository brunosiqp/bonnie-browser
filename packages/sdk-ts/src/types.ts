/**
 * Wire types of the platform API. Field names match the JSON on the wire.
 * Response types are open (`[key: string]: unknown`) so that fields added by
 * a newer platform do not break older clients.
 */

export type Json = Record<string, unknown>;

export interface Toggle {
  active?: boolean;
}

export interface ProxyConfig {
  active?: boolean;
  type?: string;
  server?: string;
  username?: string;
  password?: string;
  country_code?: string;
  region?: string;
  city?: string;
}

export interface SessionSection {
  initial_url?: string;
  tags?: string[];
  recording?: Toggle;
  proxy?: ProxyConfig;
  /** Minutes. `-1` disables the limit. */
  timeout?: { max_duration?: number; idle_timeout?: number };
  live_view?: { read_only?: boolean; one_time_url?: boolean };
  scoped_access?: { active?: boolean; allowed_ips?: string[] };
  domain_allowlist?: string[];
  [key: string]: unknown;
}

export interface BrowserSection {
  profile?: { name?: string; persist?: boolean };
  adblock?: Toggle;
  popup_blocker?: Toggle;
  captcha_solver?: Toggle;
  headless?: Toggle;
  viewport?: { width?: number; height?: number };
  fullscreen?: Toggle;
  pdf_viewer?: Toggle;
  p2p_download?: Toggle;
  extensions?: string[];
  volume?: { id: string; read_only?: boolean };
  disable_web_security?: Toggle;
  extra_stealth?: Toggle;
  force_popups_as_tabs?: Toggle;
  web_bot_auth?: Toggle;
  disable_dialogs?: Toggle;
  keep_http_cache?: Toggle;
  tracing?: { active?: boolean; snapshots?: boolean; sources?: boolean };
  sensitive_data_mask?: {
    active?: boolean;
    custom_selectors?: string[];
    site_selectors?: Record<string, string[]>;
    custom_patterns?: Array<{ regex: string; mask?: string }>;
  };
  [key: string]: unknown;
}

/** Configuration accepted wherever a session is created. */
export interface SessionConfig {
  session?: SessionSection;
  browser?: BrowserSection;
  integrations?: Json[];
  identities?: Array<{ id: string }>;
  identity_skip_validation?: boolean;
  identity_async_auth?: boolean;
}

export type TokenScope = 'live_view_read_only' | 'live_view' | 'cdp';

export interface SessionTokenMetadata {
  id: string;
  scope: TokenScope;
  created_at: string;
  expires_at: string;
  allowed_ips?: string[];
  single_use?: boolean;
}

export interface SessionToken extends SessionTokenMetadata {
  token: string;
  url: string;
}

export interface SessionCreated {
  id: string;
  /** WebSocket URL for CDP clients; carries a session token, never the API key. */
  cdp_url: string;
  /** Page that shows and controls the session. */
  live_view_url: string;
  live_view_read_only_url?: string;
  scoped_access_tokens?: SessionToken[];
  [key: string]: unknown;
}

export interface AsyncSessionCreated {
  request_id: string;
  status: 'pending';
  session_id: null;
}

export type AsyncSessionState = 'pending' | 'processing' | 'ready' | 'completed' | 'failed' | 'cancelled';

export interface AsyncSessionStatus {
  request_id: string;
  status: AsyncSessionState;
  created_at: string;
  session?: {
    session_id?: string;
    status?: string;
    cdp_url?: string;
    live_view_url?: string;
    error?: string;
    started_at?: string;
    completed_at?: string;
    [key: string]: unknown;
  };
  progress: { current_phase: 'queued' | 'provisioning' | 'configuring' | 'ready' };
  [key: string]: unknown;
}

export interface SessionFilter {
  tags?: string[];
  domains?: string[];
  created_from?: string;
  created_to?: string;
  batch_id?: string;
  task_initiated?: boolean;
  proxy?: boolean;
  extra_stealth?: boolean;
  profile_name?: string;
}

export interface SessionListParams extends SessionFilter {
  page?: number;
  limit?: 10 | 20 | 50;
  sort_by?: 'created_at' | 'session_id' | 'status' | 'duration';
  sort_order?: 'asc' | 'desc';
  search?: string[];
  status?: string;
}

export interface SessionSummary {
  id: string;
  status: string;
  tags?: string[];
  headless?: boolean;
  recording?: boolean;
  duration?: number;
  created_at: string;
  [key: string]: unknown;
}

export interface SessionPage {
  sessions: SessionSummary[];
  total: number;
  page: number;
  total_pages: number;
}

export interface SessionStatusItem {
  session_id: string;
  status: string;
  tags?: string[];
  created_at: string;
  [key: string]: unknown;
}

export interface Counted<T> {
  count: number;
  items: T[];
}

export interface SessionDetail {
  session_id: string;
  team_id?: string;
  duration: number;
  status: string;
  credits_used?: number;
  configuration: Json;
  proxy_bytes?: number;
  tokens?: Json;
  steps?: number;
  tags: string[];
  created_at: string;
  [key: string]: unknown;
}

export interface SessionHistoryParams {
  from_date?: string;
  to_date?: string;
  granularity?: 'hour' | 'day' | 'week' | 'month';
  metrics?: string[];
  page?: number;
  limit?: number;
}

export interface Pagination {
  current_page: number;
  total_pages: number;
  total_records: number;
  has_next: boolean;
  has_prev: boolean;
}

export interface SessionHistory {
  data: Array<{ date: string; [metric: string]: unknown }>;
  summary: Record<string, number>;
  pagination: Pagination;
}

export interface SessionPageInfo {
  id: string;
  title: string;
  url: string;
  frontend_url: string;
}

export interface CreateTokensParams {
  scopes?: TokenScope[];
  allowed_ips?: string[];
  /** Lifetime in seconds. */
  expires_in?: number;
  single_use?: boolean;
}

export interface TokensCreated {
  live_view_read_only_url?: string;
  live_view_url?: string;
  cdp_url?: string;
  allowed_ips?: string[];
  tokens: SessionToken[];
}

export interface StatusResult {
  status: string;
  [key: string]: unknown;
}

export interface UploadResult {
  status?: string;
  message?: string;
  file_paths?: string[];
  [key: string]: unknown;
}

export interface Recording {
  id: string;
  is_primary: boolean;
  file_link: string;
  suggested_file_name: string;
  /** Seconds, as a decimal string. */
  duration: string;
  size: number;
  created_at: string;
  [key: string]: unknown;
}

export type MouseButton = 'left' | 'middle' | 'right';

export type ClickParams =
  | { x: number; y: number; button?: MouseButton }
  | { selector: string; index?: number; timeout?: number; button?: MouseButton };

export interface PointParams {
  x: number;
  y: number;
  button?: MouseButton;
}

export interface DragAndDropParams {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  button?: MouseButton;
}

export interface ScrollParams {
  x: number;
  y: number;
  deltaY: number;
  deltaX?: number;
  steps?: number;
  useOs?: boolean;
}

export interface HumanInterventionResponse {
  requestId?: string;
  response: string | boolean | Json;
}

export interface Profile {
  name: string;
  description?: string;
  source: string;
  session_id?: string;
  status: string;
  created_at: string;
  [key: string]: unknown;
}

export interface ProfileCreateParams {
  name: string;
  description?: string;
  source?: 'session';
  session_id?: string;
  dedicated_sticky_ip?: boolean;
}

export interface FetchWebpageParams {
  url?: string;
  format?: 'html' | 'markdown';
  /** Milliseconds to wait after the page loaded. */
  wait?: number;
  new_page?: boolean;
  page_index?: number;
  return_partial_on_timeout?: boolean;
  /** Runs against this session instead of a short-lived one. */
  sessionId?: string;
}

export interface ScreenshotParams {
  url?: string;
  width?: number;
  height?: number;
  image_quality?: number;
  wait?: number;
  scroll_all_content?: boolean;
  capture_full_height?: boolean;
  sessionId?: string;
}

export interface PagePdfParams {
  url?: string;
  landscape?: boolean;
  displayHeaderFooter?: boolean;
  printBackground?: boolean;
  scale?: number;
  paperWidth?: number;
  paperHeight?: number;
  marginTop?: number;
  marginBottom?: number;
  marginLeft?: number;
  marginRight?: number;
  pageRanges?: string;
  headerTemplate?: string;
  footerTemplate?: string;
  preferCSSPageSize?: boolean;
  sessionId?: string;
}

export interface PerformWebTaskParams {
  /** What to do, in natural language. */
  prompt: string;
  url?: string;
  agent?: string;
  provider?: string;
  model?: string;
  detect_elements?: boolean;
  human_intervention?: boolean;
  max_steps?: number;
  llm_timeout?: number;
  /** Values the agent may type without ever seeing them. */
  secret_values?: Record<string, string>;
  highlight_elements?: boolean;
  output_schema?: Json;
  async?: boolean;
  tags?: string[];
  sessionId?: string;
}

export type PerformWebTaskResult =
  | { result: unknown; tags?: string[]; [key: string]: unknown }
  | { status: 'running'; workflow_id: string; [key: string]: unknown };

export interface WebTaskStatus {
  status: 'COMPLETED' | 'RUNNING' | 'FAILED' | string;
  result?: unknown;
  error?: string;
  sessionId?: string;
  tags?: string[];
  [key: string]: unknown;
}

export interface ExecuteCodeResult {
  success: boolean;
  message: string;
  output?: string;
  error?: string;
  executionResultId?: string;
  [key: string]: unknown;
}

export interface Task {
  id: string;
  name: string;
  description?: string;
  latest?: string;
  latestVersion?: string;
  code?: string;
  language?: string;
  browserConfiguration?: Json;
  deleted?: boolean;
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

export interface TaskVersion {
  id: string;
  taskId: string;
  version: string;
  code: string;
  language?: string;
  description?: string;
  browserConfiguration?: Json;
  deleted?: boolean;
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

export interface TaskCreateParams {
  name: string;
  language?: 'typescript';
  code?: string;
  description?: string;
  browserConfiguration?: Json;
}

export interface TaskVersionParams {
  code?: string;
  language?: 'typescript';
  description?: string;
  browserConfiguration?: Json;
}

export interface TaskRunParams {
  taskId: string;
  version?: string;
  sessionId?: string;
  async?: boolean;
  overrideBrowserConfiguration?: Json;
  inputs?: Record<string, unknown>;
  cleanupSessions?: boolean;
}

export interface TaskRunResult {
  success: boolean;
  async: boolean;
  message: string;
  taskId: string;
  executionTime?: number;
  output?: string;
  error?: string;
  executionResultId?: string;
  [key: string]: unknown;
}

export interface TaskExecution {
  id: string;
  taskVersionId?: string;
  version?: string;
  status: string;
  output?: string;
  errorMessage?: string;
  startTime?: string;
  executionTime?: number;
  [key: string]: unknown;
}

export interface TaskList {
  tasks: Task[];
  total: number;
  page: number;
  limit: number;
}

export interface TaskExecutionList {
  results: TaskExecution[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}

export type TaskRunState = 'queued' | 'running' | 'success' | 'failure' | 'timeout' | 'cancelled';

export interface TaskRunV2Params {
  input_params?: Record<string, unknown>;
  identity_id?: string;
  session_id?: string;
  cleanup_sessions?: boolean;
  identity_skip_validation?: boolean;
  /** Wait for the run to finish before answering. */
  sync?: boolean;
}

export interface TaskRunV2 {
  run_id: string;
  status: TaskRunState;
  result?: unknown;
  error?: string;
  session_id?: string;
  [key: string]: unknown;
}

export interface TaskFieldSpec {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'secret' | 'file';
  required?: boolean;
  description?: string;
  defaultValue?: unknown;
  options?: string[];
}

export interface TaskGenerateParams {
  taskName: string;
  taskPrompt: string;
  async?: boolean;
  description?: string;
  application_id?: string;
  identity_id?: string;
  input_schema?: TaskFieldSpec[];
  output_schema?: TaskFieldSpec[];
  [key: string]: unknown;
}

export interface TaskGeneration {
  id: string;
  status: string;
  taskId?: string;
  taskVersionId?: string;
  projectId?: string;
  project_state?: string;
  error?: string;
  [key: string]: unknown;
}

export interface Application {
  id: string;
  name: string;
  url?: string;
  description?: string;
  identity_count?: number;
  auth_methods?: string[];
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface AuthFlow {
  id: string;
  name: string;
  description?: string;
  is_recommended?: boolean;
  methods: string[];
  custom_fields?: Array<{ name: string }>;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface AuthFlowParams {
  name: string;
  methods: Array<'username_password' | 'authenticator' | 'custom'>;
  description?: string;
  is_recommended?: boolean;
  custom_fields?: Array<{ name: string }>;
}

export interface Identity {
  id: string;
  name?: string;
  source?: string;
  auth_flow?: string;
  status?: 'pending' | 'validated' | 'failed' | string;
  metadata?: Json;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface IdentityCreateParams {
  /** URL of the site the identity signs in to. */
  source: string;
  name?: string;
  credentials?: Json[];
  metadata?: Json;
  applicationName?: string;
  applicationDescription?: string;
  /** Validate the credentials in the background instead of before answering. */
  validateAsync?: boolean;
}

export interface IdentityUpdateParams {
  name?: string;
  metadata?: Json;
  credentials?: Json[];
}

export type WebhookEventType =
  | 'task.completed'
  | 'task.failed'
  | 'task.cancelled'
  | 'task.healed'
  | 'session.ready'
  | 'session.completed'
  | 'session.failed'
  | 'session.recording.ready'
  | 'batch.completed'
  | 'batch.failed'
  | 'intervention.requested'
  | 'intervention.resolved'
  | 'identity.authenticated'
  | 'identity.authentication_failed'
  | (string & {});

export interface Webhook {
  id: string;
  url: string;
  description?: string;
  subscribed_events: WebhookEventType[];
  enabled: boolean;
  created_at: string;
  updated_at: string;
  /** Signing secret. Only present when the webhook is created or its secret rotated. */
  secret?: string;
  [key: string]: unknown;
}

export interface WebhookCreateParams {
  url: string;
  subscribed_events: WebhookEventType[];
  description?: string;
}

export interface WebhookUpdateParams {
  url?: string;
  description?: string;
  subscribed_events?: WebhookEventType[];
  enabled?: boolean;
}

export interface WebhookDelivery {
  id: string;
  external_event_id?: string;
  event_type: WebhookEventType;
  status: 'pending' | 'succeeded' | 'failed' | 'dead' | string;
  attempt?: number;
  response_status?: number;
  [key: string]: unknown;
}

export interface WebhookEventsParams {
  limit?: number;
  offset?: number;
  status?: string;
  event_type?: WebhookEventType;
  since?: string;
  until?: string;
  include_payload?: boolean;
}

export interface BatchCreateParams {
  count: number;
  configuration?: SessionConfig;
  [key: string]: unknown;
}

export interface Batch {
  batch_id: string;
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled' | string;
  total_requests?: number;
  completed_requests?: number;
  failed_requests?: number;
  created_at?: string;
  sessions?: Json[];
  [key: string]: unknown;
}

export interface BatchListParams {
  status?: string;
  page?: number;
  limit?: number;
  created_after?: string;
  created_before?: string;
}

export interface Volume {
  id: string;
  name: string;
  state?: 'creating' | 'ready' | 'deleting' | 'deleted' | 'error' | string;
  error_reason?: string;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface VolumeFile {
  path: string;
  size?: number;
  etag?: string;
  content_type?: string;
  last_modified?: string;
  [key: string]: unknown;
}

export interface Cursored<T> {
  items: T[];
  next_cursor?: string | null;
}

export interface Extension {
  id: string;
  name: string;
  manifest?: Json;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface Certificate {
  id: string;
  name: string;
  description?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export interface Integration {
  id: string;
  name?: string;
  type?: string;
  path?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export interface IntegrationCreateParams {
  name: string;
  type: string;
  credentials: Json;
}

export interface BillingParams {
  from_date?: string;
  to_date?: string;
  granularity?: 'hour' | 'day' | 'week' | 'month';
}

export interface SiteAction {
  id: string;
  /** Host name the action belongs to. */
  host: string;
  name: string;
  description?: string | null;
  input_schema?: Json | null;
  [key: string]: unknown;
}

export interface SiteActionRunParams {
  /** The session to run in. It must already be on the site of the action. */
  session_id: string;
  /** Input values of the action. */
  params?: Record<string, unknown>;
}
