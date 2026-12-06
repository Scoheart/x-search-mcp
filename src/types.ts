export type AuthMode = 'auto' | 'api_key' | 'oauth';

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

export type SearchDetail = 'concise' | 'detailed';

export interface Config {
  authMode: AuthMode;
  authFile: string;
  authDir: string;
  oauthClientId: string;
  model: string;
  deadlineMs: number;
  maxResponseBytes: number;
  maxTurns: number;
  reasoningEffort?: ReasoningEffort;
  apiKey: string | null;
  logMode: 'off' | 'metadata' | 'debug';
  logDir: string;
  logKeep: number;
  logMaxBytes: number;
  logTotalBytes: number;
}

export interface XSearchInput {
  query: string;
  allowed_x_handles?: string[];
  excluded_x_handles?: string[];
  from_date?: string;
  to_date?: string;
  enable_image_understanding?: boolean;
  enable_video_understanding?: boolean;
  detail?: SearchDetail;
}

export interface CallLogAttempt {
  http_status: number | null;
  raw_response: unknown;
  raw_response_truncated?: boolean;
  raw_response_bytes?: number;
  error: { code: string; message: string; status: number | null } | null;
}

export interface CallLogEntry {
  started_at: string;
  elapsed_ms: number;
  endpoint: string;
  model: string;
  query: string;
  credential_source: 'api_key' | 'oauth' | null;
  billing_mode: 'api_metered' | 'subscription_oauth' | null;
  request: unknown;
  attempts: CallLogAttempt[];
  outcome: 'success' | 'error';
  x_search_calls?: number | null;
  error: { code: string; message: string; status: number | null } | null;
}

export interface AuthTokens {
  access_token: string;
  refresh_token?: string;
}

export interface AuthRecord {
  version: number;
  client_id: string;
  token_endpoint: string;
  tokens: AuthTokens;
  expires_at: number;
}

export interface AuthStatus {
  hasApiKey: boolean;
  apiKeyConfiguredFrom: 'environment_variable' | 'key_file' | null;
  hasOAuth: boolean;
  oauthExpiresAt: string | null;
  defaultAuthMode: AuthMode;
  authFile: string;
}

export interface DiscoveryMetadata {
  token_endpoint: string;
  device_authorization_endpoint: string;
}
