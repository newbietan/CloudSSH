import { APP_VERSION } from '../../version';

/** Some gateways reject requests without a User-Agent before checking credentials. */
export function getAIRequestHeaders() {
  return { 'User-Agent': `CloudSSH/${APP_VERSION}` };
}
