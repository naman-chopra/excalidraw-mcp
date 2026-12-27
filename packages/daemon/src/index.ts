// @excalidraw-mcp/daemon — programmatic exports for embedding / tests.
export { defaultConfig, loadConfig, validateConfig, ConfigError, defaultUiDir, defaultWorkerPath } from './config.ts';
export type { ServerConfig, WorkspaceConfig, TlsConfig, SyncConfig, ExportConfig, LimitsConfig } from './config.ts';
export { createLogger } from './logger.ts';
export type { Logger } from './logger.ts';
export { TokenStore, tokensFilePath, hasScope, canAccessWorkspace } from './tokens.ts';
export type { AuthInfo, TokenRecord } from './tokens.ts';
export { WorkspaceManager, normalizeDocName, normalizeWorkspaceAlias } from './workspaces.ts';
export { DocManager } from './docs.ts';
export { ExportPool } from './exporter.ts';
export { McpService, SUPPORTED_PROTOCOL_VERSIONS, LATEST_PROTOCOL_VERSION } from './mcp.ts';
export { WsHub } from './ws.ts';
export { createHttpHandler } from './http.ts';
export { createApp, startApp, loadPresets } from './server.ts';
export type { App, RunningApp } from './server.ts';
export { TOOL_HANDLERS, toolErrorPayload } from './tools.ts';
export { runStdio } from './stdio.ts';
export { generateSelfSignedCert, inspectCert } from './certs.ts';
export { version } from './version.ts';
