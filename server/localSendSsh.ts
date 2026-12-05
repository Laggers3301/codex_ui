// Send files to a user's own machine over SSH/SCP (moved verbatim from routes.ts).
import fs from "node:fs";
import path from "node:path";
import type { ProjectStore } from "./db.js";
import { execFileAsync, uploadRoot, requestClientHost } from "./routeUtils.js";

export function shellQuote(value: string): string {
  // POSIX single-quote escaping: close the quote, emit an escaped quote, reopen. A template
  // literal here would turn `'\''` into "'''" and leave the quote unescaped.
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function powershellQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function expandHomePath(value: string): string {
  if (value === "~") {
    return process.env.HOME ?? value;
  }
  if (value.startsWith("~/")) {
    return path.join(process.env.HOME ?? "", value.slice(2));
  }
  return value;
}

export function cleanSshScalar(value: string, label: string): string {
  const cleaned = value.trim();
  if (/[\0\r\n]/.test(cleaned)) {
    throw new Error(`${label} 不能包含换行或 NUL 字符。`);
  }
  return cleaned;
}

function defaultSshUserForWebUser(userId: string): string {
  const candidate = userId.trim();
  return candidate && !candidate.startsWith("-") && !/[\s@]/.test(candidate) ? candidate : "";
}

export function settingsForCurrentAccessDevice(
  settings: ReturnType<ProjectStore["getLocalSendSettings"]>,
  request: { headers: Record<string, unknown>; ip?: string },
  userId: string
): ReturnType<ProjectStore["getLocalSendSettings"]> {
  const savedHost = cleanSshScalar(settings.sshHost, "当前访问设备 SSH 地址");
  const savedUser = cleanSshScalar(settings.sshUser, "SSH 用户");
  const savedDestinationPath = cleanSshScalar(settings.destinationPath, "访问设备保存目录");
  // A user-provided SSH address is deliberate (often a ZeroTier address or a
  // hostname).  It must win over the browser source IP so saved settings are
  // actually used for every transfer.  The source IP remains a convenience
  // fallback only when the user intentionally leaves the setting blank.
  const detected = savedHost ? "" : cleanSshScalar(requestClientHost(request), "当前访问设备 IP");
  return {
    ...settings,
    sshHost: savedHost || detected,
    sshUser: savedUser || defaultSshUserForWebUser(userId),
    destinationPath: savedDestinationPath || "Downloads"
  };
}

function validateLocalSendSettings(settings: ReturnType<ProjectStore["getLocalSendSettings"]>, destinationPathOverride?: string) {
  const sshHost = cleanSshScalar(settings.sshHost, "当前访问设备 SSH 地址");
  const sshUser = cleanSshScalar(settings.sshUser, "SSH 用户");
  const destinationPath = cleanSshScalar(destinationPathOverride ?? settings.destinationPath, "访问设备保存目录");
  const identityFile = cleanSshScalar(settings.identityFile, "私钥路径");
  const sshPort = Math.trunc(settings.sshPort || 22);
  const missing = [
    !sshHost ? "当前访问设备 SSH 地址（或浏览器来源 IP）" : "",
    !sshUser ? "SSH 用户名" : "",
    !destinationPath ? "访问设备保存目录" : ""
  ].filter(Boolean);
  if (missing.length) {
    throw new Error(`请先在设置中填写：${missing.join("、")}。`);
  }
  if (sshHost.startsWith("-") || /\s/.test(sshHost)) {
    throw new Error("当前访问设备 SSH 地址格式不正确。");
  }
  if (sshUser.startsWith("-") || /[\s@]/.test(sshUser)) {
    throw new Error("SSH 用户名格式不正确。");
  }
  if (sshPort < 1 || sshPort > 65535) {
    throw new Error("SSH 端口必须在 1-65535 之间。");
  }
  return { sshHost, sshUser, sshPort, destinationPath, identityFile };
}

function localSshOptions(clean: ReturnType<typeof validateLocalSendSettings>, portFlag: "-p" | "-P" = "-p"): string[] {
  const identityOptions = clean.identityFile ? ["-i", expandHomePath(clean.identityFile)] : [];
  // The service SSH agent can contain many unrelated deployment keys. Without
  // this guard Windows OpenSSH may hit MaxAuthTries before the selected/default
  // identity is offered, producing a misleading "Too many authentication
  // failures" even though the host and port are reachable.
  return ["-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=10", ...identityOptions, portFlag, String(clean.sshPort)];
}

type RemoteSshShell = "posix" | "windows";

function encodedPowerShellCommand(script: string): string {
  return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
}

async function detectRemoteSshShell(clean: ReturnType<typeof validateLocalSendSettings>, sshTarget: string): Promise<RemoteSshShell> {
  // Windows OpenSSH can use either PowerShell or cmd.exe as its default shell.
  // Probe both expansion syntaxes before falling back to POSIX.
  const powerShellProbe = await execFileAsync(
    "ssh",
    [...localSshOptions(clean), sshTarget, "echo CODEX_REMOTE_OS=$env:OS"],
    { timeout: 30_000, maxBuffer: 512 * 1024 }
  ).catch(() => ({ stdout: "" }));
  if (powerShellProbe.stdout.includes("CODEX_REMOTE_OS=Windows_NT")) return "windows";
  const cmdProbe = await execFileAsync(
    "ssh",
    [...localSshOptions(clean), sshTarget, "echo CODEX_REMOTE_OS=%OS%"],
    { timeout: 30_000, maxBuffer: 512 * 1024 }
  );
  return cmdProbe.stdout.includes("CODEX_REMOTE_OS=Windows_NT") ? "windows" : "posix";
}

function remoteEnsureDirectoryCommand(remoteShell: RemoteSshShell, directory: string): string {
  if (remoteShell === "windows") {
    const quoted = powershellQuote(directory);
    return encodedPowerShellCommand(`$ProgressPreference='SilentlyContinue'; $codexPath=${quoted}; if (-not (Test-Path -LiteralPath $codexPath)) { New-Item -ItemType Directory -Path $codexPath -Force | Out-Null }`);
  }
  return `mkdir -p -- ${shellQuote(directory)}`;
}

function remoteRemoveFileCommand(remoteShell: RemoteSshShell, filePath: string): string {
  if (remoteShell === "windows") {
    return encodedPowerShellCommand(`$ProgressPreference='SilentlyContinue'; Remove-Item -LiteralPath ${powershellQuote(filePath)} -Force -ErrorAction SilentlyContinue`);
  }
  return `rm -f -- ${shellQuote(filePath)}`;
}

function remoteScpTarget(remoteShell: RemoteSshShell, sshTarget: string, filePath: string): string {
  // Modern scp uses SFTP by default. The destination is already one argv item,
  // so PowerShell quotes become literal filename characters on Windows.
  const quotedPath = remoteShell === "windows" ? filePath.replace(/\\/g, "/") : shellQuote(filePath);
  return `${sshTarget}:${quotedPath}`;
}

export async function testLocalSendSettingsViaSsh(settings: ReturnType<ProjectStore["getLocalSendSettings"]>) {
  const clean = validateLocalSendSettings(settings);
  const sshTarget = `${clean.sshUser}@${clean.sshHost}`;
  const remoteShell = await detectRemoteSshShell(clean, sshTarget);
  const probeName = `.codex-web-ssh-test-${process.pid}-${Date.now()}`;
  const localProbe = path.join(uploadRoot, probeName);
  const remoteProbe = remoteJoin(clean.destinationPath, probeName);
  fs.mkdirSync(uploadRoot, { recursive: true, mode: 0o700 });
  fs.writeFileSync(localProbe, "codex-web ssh transfer test\n", { mode: 0o600 });
  let transferred = false;
  try {
    await execFileAsync(
      "ssh",
      [...localSshOptions(clean), sshTarget, remoteEnsureDirectoryCommand(remoteShell, clean.destinationPath)],
      { timeout: 30_000, maxBuffer: 512 * 1024 }
    );
    await execFileAsync(
      "scp",
      [...localSshOptions(clean, "-P"), localProbe, remoteScpTarget(remoteShell, sshTarget, remoteProbe)],
      { timeout: 30_000, maxBuffer: 512 * 1024 }
    );
    transferred = true;
  } finally {
    fs.rmSync(localProbe, { force: true });
    if (transferred) {
      await execFileAsync(
        "ssh",
        [...localSshOptions(clean), sshTarget, remoteRemoveFileCommand(remoteShell, remoteProbe)],
        { timeout: 30_000, maxBuffer: 512 * 1024 }
      ).catch(() => undefined);
    }
  }
  return {
    sshHost: clean.sshHost,
    sshUser: clean.sshUser,
    sshPort: clean.sshPort,
    destinationPath: clean.destinationPath
  };
}

function remoteJoin(directory: string, filename: string): string {
  const base = directory.replace(/\/+$/, "");
  return base ? `${base}/${filename}` : filename;
}

export async function sendFileToLocalViaSsh(settings: ReturnType<ProjectStore["getLocalSendSettings"]>, sourcePath: string, destinationPathOverride?: string) {
  const clean = validateLocalSendSettings(settings, destinationPathOverride);
  const filename = path.basename(sourcePath);
  const remoteFile = remoteJoin(clean.destinationPath, filename);
  const sshTarget = `${clean.sshUser}@${clean.sshHost}`;
  const sshOptions = localSshOptions(clean);
  const remoteShell = await detectRemoteSshShell(clean, sshTarget);

  await execFileAsync(
    "ssh",
    [...sshOptions, sshTarget, remoteEnsureDirectoryCommand(remoteShell, clean.destinationPath)],
    { timeout: 30_000, maxBuffer: 512 * 1024 }
  );
  const { stdout, stderr } = await execFileAsync(
    "scp",
    [...localSshOptions(clean, "-P"), sourcePath, remoteScpTarget(remoteShell, sshTarget, remoteFile)],
    { timeout: 120_000, maxBuffer: 1024 * 1024 }
  );
  return {
    sshHost: clean.sshHost,
    sshUser: clean.sshUser,
    sshPort: clean.sshPort,
    destinationPath: clean.destinationPath,
    remoteFile,
    stdout,
    stderr
  };
}
