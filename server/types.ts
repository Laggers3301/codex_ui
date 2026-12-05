import type { ApprovalPolicy, ReasoningEffort, SandboxMode } from "../shared/apiTypes.js";
export type { ApprovalPolicy, LocalSendSettings, Project, ReasoningEffort, SandboxMode, UserProfile } from "../shared/apiTypes.js";

export interface CreateProjectInput {
  name: string;
  rootPath: string;
  createDirectory?: boolean;
  gitInit?: boolean;
  defaultModel?: string;
  defaultReasoningEffort?: ReasoningEffort;
  defaultSandbox?: SandboxMode;
  defaultApprovalPolicy?: ApprovalPolicy;
}

export interface UpdateProjectInput {
  name?: string;
  defaultModel?: string;
  defaultReasoningEffort?: ReasoningEffort;
  defaultSandbox?: SandboxMode;
  defaultApprovalPolicy?: ApprovalPolicy;
}

export interface UpdateLocalSendSettingsInput {
  sshHost?: string;
  sshPort?: number;
  sshUser?: string;
  destinationPath?: string;
  identityFile?: string;
  outputPath?: string;
}

export interface RpcEnvelope {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message: string; data?: unknown };
}

export interface SocketClientMessage {
  type: string;
  requestId?: string;
  [key: string]: unknown;
}

export interface SocketServerMessage {
  type: string;
  requestId?: string;
  ok?: boolean;
  data?: unknown;
  error?: string;
}
