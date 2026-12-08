// The Amazon DCV web client ships as plain browser JavaScript inside
// `bedrock-agentcore`. It is aliased in next.config.ts; these declarations
// expose only the surface used by the local live-view component.
declare module "dcv" {
  export enum LogLevel {
    TRACE = 0,
    DEBUG = 1,
    INFO = 2,
    WARN = 3,
    ERROR = 4,
    SILENT = 5,
  }

  export interface DcvError {
    code?: number;
    message?: string;
    reason?: string;
  }

  export interface Authentication {
    sendCredentials(credentials: Record<string, unknown>): void;
    retry(): void;
    cancel?(): void;
  }

  export interface AuthenticationResult {
    sessionId: string;
    authToken: string;
  }

  export interface CredentialRequest {
    requiredCredentials: Array<{ name: string; type: string }>;
  }

  export type HttpExtraSearchParamsCallback = (
    method: string,
    url: URL,
    body: unknown,
  ) => URLSearchParams;

  export interface AuthenticationCallbacks {
    promptCredentials: (
      authentication: Authentication,
      request: CredentialRequest,
    ) => void;
    error: (authentication: Authentication, error: DcvError) => void;
    success: (
      authentication: Authentication,
      sessions: AuthenticationResult[],
    ) => void;
    httpExtraSearchParams?: HttpExtraSearchParamsCallback;
  }

  export interface DisplayLayout {
    name: string;
    rect: {
      x: number;
      y: number;
      width: number;
      height: number;
    };
    primary: boolean;
  }

  export interface Connection {
    disconnect(): void;
    requestDisplayLayout(layout: DisplayLayout[]): Promise<void>;
  }

  export interface ConnectionObservers {
    httpExtraSearchParams?: HttpExtraSearchParamsCallback;
    disconnect?: (error: DcvError) => void;
  }

  export interface ConnectionConfig {
    url: string;
    sessionId: string;
    authToken: string;
    baseUrl?: string;
    divId?: string;
    observers?: ConnectionObservers;
    clipboardAutoSync?: boolean;
    dynamicAudioTuning?: boolean;
    connectionFailureRetryAttempts?: number;
  }

  export interface DcvClient {
    LogLevel: typeof LogLevel;
    authenticate(
      url: string,
      callbacks: AuthenticationCallbacks,
    ): Authentication;
    connect(config: ConnectionConfig): Promise<Connection>;
    setLogLevel(level: LogLevel): void;
  }

  const dcv: DcvClient;
  export default dcv;
}
