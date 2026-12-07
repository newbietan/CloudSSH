import { SFTP_ARCHIVE_POLICY } from '../sftp-download-policy';
import { MAX_SFTP_LIST_ENTRIES } from '../ssh/sftp';
import { formatFileSize } from '../ssh/sftp-types';

export type SFTPArchiveBudgetPolicy = {
  maxTotalBytes: number;
  maxEntries: number;
  maxEntryBytes: number;
  maxRequests: number;
  maxDepth: number;
  maxDirectoryEntries: number;
  maxTopLevelPaths: number;
  timeoutMs: number;
};

export const DEFAULT_SFTP_ARCHIVE_BUDGET_POLICY: SFTPArchiveBudgetPolicy = {
  ...SFTP_ARCHIVE_POLICY,
  maxDirectoryEntries: MAX_SFTP_LIST_ENTRIES,
};

/** Shared resource budget for an entire SFTP archive scan and streaming transfer. */
export class SFTPArchiveBudget {
  readonly deadline: number;
  readonly policy: SFTPArchiveBudgetPolicy;
  private entries = 0;
  private listingBytes = 0;
  private requests = 0;
  private plannedArchiveBytes = 22; // End of Central Directory record

  constructor(policy: Partial<SFTPArchiveBudgetPolicy> = {}) {
    this.policy = { ...DEFAULT_SFTP_ARCHIVE_BUDGET_POLICY, ...policy };
    this.deadline = Date.now() + this.policy.timeoutMs;
  }

  checkDepth(depth: number): void {
    this.checkTime();
    if (depth > this.policy.maxDepth) {
      throw new Error(`打包目录层级超过上限（最多 ${this.policy.maxDepth} 层）`);
    }
  }

  takeListingBytes(bytes: number): void {
    this.checkTime();
    if (bytes > this.policy.maxEntryBytes - this.listingBytes) {
      throw new Error('目录扫描元数据超过内存上限，请缩小下载范围');
    }
    this.listingBytes += bytes;
  }

  takeEntries(count = 1): void {
    this.checkTime();
    if (count > this.policy.maxEntries - this.entries) {
      throw new Error(`打包条目数超过上限（最多 ${this.policy.maxEntries} 项）`);
    }
    this.entries += count;
  }

  takeArchiveBytes(bytes: number): void {
    this.checkTime();
    if (bytes < 0 || !Number.isFinite(bytes)) {
      throw new Error('无效的打包大小');
    }
    if (bytes > this.policy.maxTotalBytes - this.plannedArchiveBytes) {
      throw new Error(
        `打包总大小超过上限（最大支持 ${formatFileSize(this.policy.maxTotalBytes)}）`
      );
    }
    this.plannedArchiveBytes += bytes;
  }

  takeRequests(count = 1): void {
    this.checkTime();
    if (count > this.policy.maxRequests - this.requests) {
      throw new Error('SFTP 打包请求数超过上限，请分批下载');
    }
    this.requests += count;
  }

  checkTime(): void {
    if (Date.now() >= this.deadline) {
      throw new Error('SFTP 打包下载超时');
    }
  }

  getPlannedArchiveBytes(): number {
    return this.plannedArchiveBytes;
  }
}
