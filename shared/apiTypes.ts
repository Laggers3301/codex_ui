// API types shared verbatim by the backend (backend/server) and the frontend
// (frontend/src/types.ts). Both sides re-export them from their old locations.
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type ApprovalPolicy = "untrusted" | "on-request" | "never";

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

export interface UserProfile {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface Project {
  id: string;
  userId: string;
  name: string;
  rootPath: string;
  defaultModel: string;
  defaultReasoningEffort: ReasoningEffort;
  defaultSandbox: SandboxMode;
  defaultApprovalPolicy: ApprovalPolicy;
  createdAt: string;
  updatedAt: string;
}

export interface LocalSendSettings {
  sshHost: string;
  sshPort: number;
  sshUser: string;
  destinationPath: string;
  identityFile: string;
  outputPath: string;
  updatedAt: string | null;
}

export interface DirectoryEntry {
  name: string;
  path: string;
  relativePath: string;
}

export interface DirectoryListResponse {
  rootPath: string;
  currentPath: string;
  parentPath: string | null;
  directories: DirectoryEntry[];
}

export interface ThreadContextPin {
  threadId: string;
  text: string;
  updatedAt: string | null;
}

export type ThreadContextProfile = "default" | "balanced" | "long" | "maximum" | "custom";

export type ThreadContextScope = "total" | "body_after_prefix";

export interface ThreadContextConfig {
  threadId: string;
  profile: ThreadContextProfile;
  contextWindow: number | null;
  compactTokenLimit: number | null;
  scope: ThreadContextScope;
  updatedAt: string | null;
}

export interface LiveReasoningMessage {
  itemId: string;
  threadId: string | null;
  turnId: string | null;
  text: string;
  completed: boolean;
  sequence: number;
  startedAt: string;
  updatedAt: string;
}
