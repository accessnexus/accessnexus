/** `accessnexus telemetry on | off | status`. */
import { CliError, log } from './output.js';
import { PAYLOAD_EXAMPLE, setTelemetry, telemetryStatus, type TelemetryEnv } from './telemetry.js';

export function runTelemetry(action: string, env: TelemetryEnv = process.env): Record<string, unknown> {
  if (action === '') {
    throw new CliError('MISSING_ARGUMENT', 'telemetry needs an action: on, off or status', {
      hint: 'Example: `npx accessnexus telemetry status`.',
    });
  }
  if (action !== 'on' && action !== 'off' && action !== 'status') {
    throw new CliError('UNKNOWN_COMMAND', `Unknown telemetry action "${action}"`, {
      hint: 'Use `telemetry on`, `telemetry off` or `telemetry status`.',
    });
  }
  if (action !== 'status') {
    try {
      setTelemetry(action === 'on', env);
    } catch (err) {
      throw new CliError('TELEMETRY_STATE_WRITE_FAILED', `Could not save the telemetry setting: ${(err as Error).message}`, {
        hint: 'Check that the user config directory is writable, or set ACCESSNEXUS_CONFIG_DIR to a writable folder.',
      });
    }
  }
  const status = telemetryStatus(env);
  const result: Record<string, unknown> = { action, ...status };
  if (action === 'status') {
    result.payloadExample = PAYLOAD_EXAMPLE;
    result.payloadExampleNote = 'Illustrative values, not your data.';
  }
  const sourceLabel = { 'do-not-track': 'DO_NOT_TRACK', env: 'ACCESSNEXUS_TELEMETRY env var', 'state-file': 'state file', default: 'default' }[status.source];
  if (action === 'on') {
    log(`Telemetry turned ON. State stored in ${status.stateFile}.`);
    if (!status.enabled) log(`It is still OFF now because of ${sourceLabel} (${status.reason}).`);
    if (status.endpoint === 'disabled') log('ACCESSNEXUS_TELEMETRY_URL is empty, "off" or not an http(s) URL: nothing is sent.');
    else if (status.endpoint === 'custom') log('Events go to the custom endpoint set in ACCESSNEXUS_TELEMETRY_URL.');
    else log('Events go to the default AccessNexus endpoint. Set ACCESSNEXUS_TELEMETRY_URL=off to never send.');
    log('Turn it off with `npx accessnexus telemetry off`. See what is sent with `npx accessnexus telemetry status`.');
    return result;
  }
  if (action === 'off') {
    log(`Telemetry turned OFF. State stored in ${status.stateFile}; the install id was forgotten.`);
    if (status.enabled) log(`It is still ON because of ${sourceLabel} (${status.reason}).`);
    return result;
  }
  log(`Telemetry is ${status.enabled ? 'ON' : 'OFF'}.`);
  log(`Source: ${sourceLabel} (${status.reason}). State file: ${status.stateFile}`);
  const endpointLabel = { default: 'default endpoint', custom: 'custom (ACCESSNEXUS_TELEMETRY_URL)', disabled: 'disabled (nothing is sent)' }[status.endpoint];
  log(`Endpoint: ${endpointLabel}.`);
  log('Example payload (illustrative values, not your data). Only this shape is ever sent, and only for `audit` (and an `init` that follows it):');
  log(JSON.stringify(PAYLOAD_EXAMPLE, null, 2));
  log('Never sent: paths, URLs, table or column names, tokens, row data.');
  return result;
}
