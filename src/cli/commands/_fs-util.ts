/**
 * cli/commands/_fs-util.ts：CLI 命令共享的小型文件系统工具。
 */

import { readFile } from 'node:fs/promises';

/**
 * 读文件；不存在返 null（用于可选样本/日志读取）。
 */
export async function readFileIfExists(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}