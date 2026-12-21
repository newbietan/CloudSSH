import { isIOSLike, type IOSNavigatorLike } from './mobile-input';

// Build-time only. The site and loopback applications cannot select each other's vault.
declare const __CLOUDSSH_LOCAL__: boolean;
export const LOCAL_APP = typeof __CLOUDSSH_LOCAL__ !== 'undefined' && __CLOUDSSH_LOCAL__;

export interface LocalBuild {
  id: string;
  order: string;
}

// Capabilities are a hard requirement. The content ID is advisory only: it
// cannot make an incompatible build safe, or supply a download URL.
export function localUpdateState(headers: Pick<Headers, 'get'>, expected: LocalBuild | null) {
  const features = new Set(headers.get('X-CloudSSH-Features')?.split(/\s+/));
  if (headers.get('X-CloudSSH-Local') !== 'embed-v1' ||
      headers.get('X-CloudSSH-Session') !== 'single-use' ||
      headers.get('X-CloudSSH-Vault') !== 'v1' ||
      headers.get('X-CloudSSH-Credentials') !== 'browser-key' ||
      !['early-pong', 'device-cards', 'device-edit', 'unified-tabs'].every(feature => features.has(feature))) {
    return 'required';
  }
  if (!expected) return 'current';
  const id = headers.get('X-CloudSSH-Build');
  if (id === expected.id) return 'current';
  // Pre-versioned but compatible companions can keep running. If both builds
  // are official, a newer component at a different site must not be downgraded.
  const order = headers.get('X-CloudSSH-Build-Order');
  if (id && /^[a-f0-9]{24}$/.test(id) && order && /^[1-9]\d{0,14}$/.test(order) &&
      expected.order && Number(order) >= Number(expected.order)) return 'current';
  return 'optional';
}

interface DeviceNavigator extends IOSNavigatorLike {
  userAgentData?: { platform?: string; mobile?: boolean };
}

/** 仅桌面系统可安装；窄窗口和带触摸屏的电脑本身都不代表移动设备。 */
export function supportsLocalDevice(
  nav: DeviceNavigator = navigator,
  touchLayout = typeof window !== 'undefined' &&
    window.matchMedia?.('(max-width: 1180px) and (pointer: coarse) and (not (any-pointer: fine))').matches
): boolean {
  const { userAgent, userAgentData } = nav;
  if (isIOSLike(nav) || userAgentData?.mobile || (nav.maxTouchPoints > 0 && touchLayout) ||
      /Android|Mobile|Tablet|Windows Phone|HarmonyOS|Silk\/|Kindle|CrOS/i.test(userAgent)) {
    return false;
  }
  const platform = userAgentData?.platform || nav.platform || '';
  if (platform) return /^(?:Windows|Win32|Win64|macOS|MacIntel|MacARM|Linux)(?:\b|$)/i.test(platform);
  return /Windows NT|Macintosh|\bLinux\b/i.test(userAgent);
}
