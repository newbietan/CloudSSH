import { isIOSLike, type IOSNavigatorLike } from './mobile-input';

// Build-time only. The site and loopback applications cannot select each other's vault.
declare const __CLOUDSSH_LOCAL__: boolean;
export const LOCAL_APP = typeof __CLOUDSSH_LOCAL__ !== 'undefined' && __CLOUDSSH_LOCAL__;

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
