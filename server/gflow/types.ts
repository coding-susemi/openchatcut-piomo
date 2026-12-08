export interface GflowCliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface GflowRunOptions {
  readonly signal?: AbortSignal;
  /** Starts when the child is spawned, not while it is waiting in the FIFO. */
  readonly timeoutMs?: number;
}

export interface GflowProcessRunner {
  run(argv: readonly string[], options?: GflowRunOptions): Promise<GflowCliResult>;
}

export interface GflowInstallationInfo {
  readonly installed: boolean;
  readonly supported: boolean;
  readonly path: string | null;
  readonly version: string | null;
  readonly error?: string;
}

export interface GflowReader<Status = unknown, Models = unknown, Credits = unknown> {
  readStatus(): Promise<Status>;
  readModels(): Promise<Models>;
  readCredits(): Promise<Credits>;
}

export interface GflowSubmitter<Request = never, Result = unknown> {
  submit(request: Request, options?: GflowRunOptions): Promise<Result>;
}

/** Read or download an existing outcome; never submit a new generation. */
export interface GflowRecovery<Request = never, Result = unknown> {
  recover(request: Request, options?: GflowRunOptions): Promise<Result>;
}
