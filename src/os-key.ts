/** 可持久化的规范 OS key；unknown 只表示本次未识别，不应写入数据库。 */
export const DETECTED_OS_KEYS = [
  'ubuntu',
  'debian',
  'centos',
  'rhel',
  'fedora',
  'arch',
  'alpine',
  'rocky',
  'almalinux',
  'opensuse',
  'suse',
  'kali',
  'mint',
  'manjaro',
  'popos',
  'oracle',
  'gentoo',
  'nixos',
  'void',
  'raspbian',
  'macos',
  'freebsd',
  'openbsd',
  'netbsd',
  'linux',
  'solaris',
  'windows',
] as const;

export type DetectedOS = (typeof DETECTED_OS_KEYS)[number];

const DETECTED_OS_KEY_SET = new Set<string>(DETECTED_OS_KEYS);

export function isDetectedOS(value: unknown): value is DetectedOS {
  return typeof value === 'string' && DETECTED_OS_KEY_SET.has(value);
}
