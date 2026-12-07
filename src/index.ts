/**
 * Latchkey - A CLI tool that injects API credentials into curl requests.
 */

// Core types and utilities
export {
  ApiCredentials,
  ApiCredentialsType,
  ApiCredentialStatus,
  AuthorizationBearer,
  AuthorizationBare,
} from './apiCredentials/base.js';
export {
  BUILTIN_API_CREDENTIALS_TYPES,
  deserializeCredentials,
  serializeCredentials,
} from './apiCredentials/serialization.js';
export { SlackApiCredentials } from './services/slack.js';

export { ApiCredentialStore, ApiCredentialStoreError } from './apiCredentials/store.js';

export {
  Config,
  CONFIG,
  InsecureFilePermissionsError,
  CurlNotFoundError,
  InvalidGatewayListenPortError,
} from './config.js';

export { PermissionCheckError } from './permissions.js';
export { MigrationError } from './migrations.js';
export { PluginLoadError } from './plugins.js';

export {
  encrypt,
  decrypt,
  generateKey,
  resolveEncryptionKey,
  EncryptionError,
  DecryptionError,
  EncryptionKeyError,
  EncryptionKeyLostError,
  EncryptionKeyUnavailableError,
} from './encryption.js';

export { EncryptedStorage, EncryptedStorageError } from './encryptedStorage.js';

export { ErrorCodes, type ErrorCode, CodedError } from './errorMessages.js';

export {
  storeInKeychain,
  retrieveFromKeychain,
  deleteFromKeychain,
  KeychainError,
  KeychainNotAvailableError,
  KeychainTimeoutError,
} from './keychain.js';

export {
  run as runCurl,
  runCapturedAsync as runCurlCapturedAsync,
  setSubprocessRunner,
  resetSubprocessRunner,
  setAsyncSubprocessRunner,
  resetAsyncSubprocessRunner,
  setStreamingSubprocessRunner,
  resetStreamingSubprocessRunner,
} from './curl.js';

export {
  typeLikeHuman,
  BrowserDisabledError,
  BrowserFlowsNotSupportedError,
} from './playwrightUtils.js';

// Services
export {
  Service,
  ServiceSession,
  SimpleServiceSession,
  BrowserFollowupServiceSession,
  FollowupWork,
  buildFollowupSpinnerDetails,
  type LoginResult,
  LoginCancelledError,
  LoginFailedError,
  UnrecoverableLoginFailedError,
  Slack,
  SLACK,
  Discord,
  DISCORD,
  Github,
  GITHUB,
  Dropbox,
  DROPBOX,
  Linear,
  LINEAR,
} from './services/index.js';

// ServiceRegistry
export { ServiceRegistry } from './serviceRegistry.js';

// Gateway, for serving it from an existing HTTP server
export {
  createEmbeddedGateway,
  EmbeddedGatewayInGatewayModeError,
  type EmbeddedGatewayOptions,
} from './gateway/embedded.js';
export type { GatewayRequestHandler } from './gateway/server.js';
export {
  ExtensionLoadError,
  ExtensionStartError,
  loadExtensions,
  type Extension,
  type ExtensionContext,
  type ExtensionHandler,
  type ExtensionLifecycleHook,
} from './gateway/extensions.js';

// The command-line interface, for running commands without spawning a process
export { runCli, type CliResult, type RunCliOptions } from './runCli.js';
export type { LatchkeyEnvironment } from './config.js';
export type { PermissionCheck, PermissionCheckMetadata } from './permissions.js';
