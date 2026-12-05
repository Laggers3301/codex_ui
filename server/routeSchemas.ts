// Request body/query schemas used by registerRoutes (moved verbatim from routes.ts).
import { z } from "zod";

const defaultThreadHistoryPageSize = 120;
const maxThreadHistoryPageSize = 240;

export const sandboxSchema = z.enum(["read-only", "workspace-write", "danger-full-access"]);
const approvalSchema = z.enum(["untrusted", "on-request", "never"]);
const effortSchema = z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]);
export type ReasoningEffort = z.infer<typeof effortSchema>;

export const createProjectSchema = z.object({
  name: z.string().min(1),
  rootPath: z.string().min(1),
  createDirectory: z.boolean().optional(),
  gitInit: z.boolean().optional(),
  defaultModel: z.string().optional(),
  defaultReasoningEffort: effortSchema.optional(),
  defaultSandbox: sandboxSchema.optional(),
  defaultApprovalPolicy: approvalSchema.optional()
});
export const createWorkspaceDirectorySchema = z.object({ parentPath: z.string().min(1).max(4096), name: z.string().max(128) }).strict();
export const createWorktreeSchema = z.object({ name: z.string().trim().min(1).max(80).optional(), repositoryPath: z.string().min(1).max(4096).optional() });

export const updateProjectSchema = z.object({
  name: z.string().min(1).optional(),
  defaultModel: z.string().optional(),
  defaultReasoningEffort: effortSchema.optional(),
  defaultSandbox: sandboxSchema.optional(),
  defaultApprovalPolicy: approvalSchema.optional()
});

const createUserSchema = z.object({
  name: z.string().min(1)
});

export const localSendSettingsSchema = z.object({
  sshHost: z.string().max(255).optional(),
  sshPort: z.coerce.number().int().min(1).max(65535).optional(),
  sshUser: z.string().max(128).optional(),
  destinationPath: z.string().max(2048).optional(),
  identityFile: z.string().max(2048).optional(),
  outputPath: z.string().max(2048).optional()
}).strict();

export const sendLocalFileSchema = z.object({
  path: z.string().min(1),
  destinationPath: z.string().max(2048).optional()
});

export const threadExportSchema = z.object({
  format: z.enum(["markdown", "json"]).optional().default("markdown"),
  sendLocal: z.boolean().optional().default(false),
  outputPath: z.string().max(2048).optional(),
  destinationPath: z.string().max(2048).optional()
});

export const threadBranchSchema = z.object({
  turnId: z.string().trim().min(1).max(256),
  prompt: z.string().trim().max(24_000).optional().default(""),
  targetProjectId: z.string().uuid().optional(),
  model: z.string().trim().min(1).max(256).optional(),
  targetAccountId: z.string().trim().min(1).max(128).optional(),
  reasoningEffort: effortSchema.optional(),
  operationId: z.string().uuid().optional(),
  background: z.boolean().optional().default(false),
  archiveToolOutputs: z.boolean().optional().default(false),
  compactToolOutputs: z.boolean().optional().default(false)
});

export const threadReadQuerySchema = z.object({
  projectId: z.string().optional(),
  before: z.coerce.number().int().min(0).optional().default(0),
  cursor: z.string().max(512).optional(),
  fresh: z.enum(["1", "true"]).optional().transform((value) => value === "1" || value === "true"),
  limit: z.coerce.number().int().min(1).max(maxThreadHistoryPageSize).optional().default(defaultThreadHistoryPageSize)
});

export const threadPresentationSchema = z.object({
  pinned: z.boolean()
});

export const threadContextPinSchema = z.object({
  text: z.string().max(16_000)
}).strict();

export const threadContextConfigSchema = z.object({
  profile: z.enum(["default", "balanced", "long", "maximum", "custom"]),
  contextWindow: z.number().int().nullable().optional(),
  compactTokenLimit: z.number().int().nullable().optional(),
  scope: z.enum(["total", "body_after_prefix"]).nullable().optional()
}).strict();

export const threadModelProfileSchema = z.object({
  model: z.string().trim().min(1).max(128),
  reasoningEffort: effortSchema
}).strict();

export const threadServiceTierSchema = z.object({
  serviceTier: z.enum(["fast", "ultrafast"]).nullable()
}).strict();

export const threadOrderSchema = z.object({
  threadIds: z.array(z.string().trim().min(1).max(256)).min(1).max(500)
}).superRefine((value, context) => {
  if (new Set(value.threadIds).size !== value.threadIds.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "threadIds must not contain duplicates" });
  }
});
