export { acquireComposedDaemonStartLock, buildComposedDaemonChildEnv } from './child-env.js';
export { doctorHostRows, writeDoctorReport } from './doctor.js';
export { mcpClientDefaultScopes } from './mcp-setup.js';
export { locateInstallationEndpoint, type InstallationEndpoint } from './endpoints.js';
export {
  executeIntegrationCommand,
  integrationExitCodes,
  type IntegrationCommand,
  type IntegrationRuntime,
  type PreparedCommand,
} from './execute.js';
export {
  readExpectedPhonePage,
  readReleaseStamp,
  releaseVersionText,
  type ExpectedPhonePage,
  type ReleaseSource,
  type ReleaseStamp,
} from './release-stamp.js';
export { aiClientMarkers, withoutAiClientMarkers } from './ai-client-markers.js';
export { automationFlag, readLoginPassphrase } from './login-passphrase.js';
export {
  registerIntegrationCommands,
  resolveIntegrationRuntime,
  runIntegrationArgv,
  type IntegrationCommandDependencies,
} from './register.js';
export {
  forbiddenSecretMessage,
  readCommandSecret,
  rejectsSecretChannel,
  secretReadLimit,
  type SecretInputStream,
  type SecretRead,
} from './secret-input.js';
export {
  generateProcessSessionKeyPkcs8,
  withProcessSessionKey,
  withProcessSessionKeyPkcs8,
  type ProcessSessionKey,
} from './session-key.js';
export {
  connectCuratedRuntime,
  curatedRuntime,
  executeCuratedCommand,
  registerCuratedCommands,
  type CuratedCommand,
  type CuratedConnection,
  type CuratedRuntime,
  type CuratedSession,
} from './curated.js';
export {
  stopRecordedDaemon,
  type StopDaemonDependencies,
  type StopDaemonResult,
} from './daemon-launch.js';
