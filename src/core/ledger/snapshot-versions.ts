/**
 * ledger/snapshot-versions.ts：snapshot 哈希持久化与版本链（按 asset_id）。
 *
 * 设计动机：
 *   - 每次 freezeSnapshot(manifest) 时写入一行（含 canonical JSON + parent_hash），
 *     rollback 沿 parent_hash 链选上一稳定版（is_stable=1），
 *     不依赖 history deployment_audit ts DESC 排序——更稳定，避免并发写导致
 *     ts 倒序或 dup-deploy 后回滚选错。
 *   - 「稳定」语义：deploy 成功（status=ok 且 action=deploy）→ markStable(hash)；
 *     中途失败或 rollback 落点的 hash 仍保留 is_stable=0（默认）。
 *   - 同 manifest 多次 freeze 哈希相同 → UNIQUE(asset_id, hash) 冲突；
 *     写入时若已存在 → 视为幂等成功（返回旧行），不抛错。
 *
 * 责任链位置：
 *   - 上游：编排层 freezeSnapshot（src/core/manifest/snapshot.ts）、CLI/API deploy
 *   - 下游：rollback.ts 的 findPreviousStableSnapshot 走 parent_hash 链
 *
 * 验收要点（T23）：
 *   - 同一 manifest 多次 freeze 哈希稳定（hash 字段 UNIQUE 冲突时按幂等处理）
 *   - rollback 沿 parent_hash 链回退到上一稳定版
 *   - listStableVersions(asset_id) 按 frozen_at DESC 排序
 *   - getParentHash(hash) → 父哈希；不存在返回 null
 */

import type { DbHandle } from './db.js';
import { assertValidSnapshotHash } from './audit.js';

export interface SnapshotVersionRow {
  readonly id: number;
  readonly asset_id: string;
  readonly hash: string;
  readonly parent_hash: string | null;
  readonly frozen_at: string;
  readonly is_stable: 0 | 1;
  readonly manifest_json: string;
  readonly note: string | null;
}

export interface WriteSnapshotVersionInput {
  asset_id: string;
  hash: string;
  manifest_json: string;
  parent_hash?: string | null;
  frozen_at?: string;
  note?: string | null;
  is_stable?: 0 | 1;
}

export class SnapshotVersionError extends Error {
  override readonly name = 'SnapshotVersionError';
}

export class SnapshotHashMismatchError extends Error {
  override readonly name = 'SnapshotHashMismatchError';
  constructor(reason: string) {
    super(`snapshot_versions hash mismatch: ${reason}`);
  }
}

/**
 * SnapshotVersions：snapshot 版本链写读与稳定标记。
 *
 * 行为约束：
 *   - hash 写入前 assertValidSnapshotHash（64 字符小写十六进制）
 *   - 同一 (asset_id, hash) 已存在 → 幂等返回旧行（不抛错）
 *   - parent_hash 必须已经存在或为 null（首版）
 *   - markStable(hash) → 当前 is_stable 1；若当前 is_stable=0 → 触发
 *     parent_chain 收尾：当前 hash 原本的 parent_hash 保持不变（设计选择：
 *     「stable 标记」只代表「这是值得回退的目标」，不重建链）。
 *   - listStableVersions(asset_id) → 按 frozen_at DESC 排序
 *   - getParentHash(hash) → 父哈希；不存在返回 null
 *   - findPreviousStableSnapshot(asset_id, currentHash) → 从当前 hash 沿
 *     parent_hash 链向上找第一个 is_stable=1 的祖先；找不到返回 null
 */
export class SnapshotVersions {
  private readonly db: DbHandle;
  private readonly now: () => Date;

  constructor(deps: { db: DbHandle; now?: () => Date }) {
    this.db = deps.db;
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * 写入一行 snapshot 版本；若 (asset_id, hash) 已存在 → 幂等返回旧行。
   */
  writeSnapshotVersion(input: WriteSnapshotVersionInput): SnapshotVersionRow {
    assertValidSnapshotHash(input.hash);
    if (input.parent_hash !== undefined && input.parent_hash !== null) {
      assertValidSnapshotHash(input.parent_hash);
      // 验证 parent_hash 行存在（保证版本链连贯）
      const parent = this.readByHash(input.asset_id, input.parent_hash);
      if (!parent) {
        throw new SnapshotVersionError(
          `parent_hash ${input.parent_hash} not found for asset_id=${input.asset_id}`,
        );
      }
    }
    const frozenAt = input.frozen_at ?? this.now().toISOString();
    const isStable = input.is_stable ?? 0;
    const manifestJson = input.manifest_json;
    const note = input.note ?? null;

    // 幂等：先查是否存在
    const existing = this.readByHash(input.asset_id, input.hash);
    if (existing) {
      return existing;
    }

    const result = this.db
      .prepare(
        `INSERT INTO snapshot_versions
          (asset_id, hash, parent_hash, frozen_at, is_stable, manifest_json, note)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.asset_id,
        input.hash,
        input.parent_hash ?? null,
        frozenAt,
        isStable,
        manifestJson,
        note,
      );
    return this.readById(Number(result.lastInsertRowid))!;
  }

  /** 标记某 snapshot 为稳定（被 deploy 成功确认）。幂等。 */
  markStable(asset_id: string, hash: string): SnapshotVersionRow {
    assertValidSnapshotHash(hash);
    const existing = this.readByHash(asset_id, hash);
    if (!existing) {
      throw new SnapshotVersionError(
        `cannot mark stable: snapshot ${hash} not found for asset_id=${asset_id}`,
      );
    }
    if (existing.is_stable === 1) {
      return existing;
    }
    this.db
      .prepare(`UPDATE snapshot_versions SET is_stable = 1 WHERE id = ?`)
      .run(existing.id);
    return this.readById(existing.id)!;
  }

  /** 取消稳定标记（部署失败、人工取消）。幂等。 */
  markUnstable(asset_id: string, hash: string): SnapshotVersionRow {
    assertValidSnapshotHash(hash);
    const existing = this.readByHash(asset_id, hash);
    if (!existing) {
      throw new SnapshotVersionError(
        `cannot mark unstable: snapshot ${hash} not found for asset_id=${asset_id}`,
      );
    }
    if (existing.is_stable === 0) {
      return existing;
    }
    this.db
      .prepare(`UPDATE snapshot_versions SET is_stable = 0 WHERE id = ?`)
      .run(existing.id);
    return this.readById(existing.id)!;
  }

  /** 列出某 asset 的所有稳定版本，按 frozen_at DESC 排序。 */
  listStableVersions(asset_id: string): readonly SnapshotVersionRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, asset_id, hash, parent_hash, frozen_at, is_stable, manifest_json, note
         FROM snapshot_versions
         WHERE asset_id = ? AND is_stable = 1
         ORDER BY frozen_at DESC, id DESC`,
      )
      .all(asset_id) as SnapshotVersionRow[];
    return Object.freeze(rows);
  }

  /** 列出某 asset 的所有版本（含不稳定），按 frozen_at DESC 排序。 */
  listAllVersions(asset_id: string): readonly SnapshotVersionRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, asset_id, hash, parent_hash, frozen_at, is_stable, manifest_json, note
         FROM snapshot_versions
         WHERE asset_id = ?
         ORDER BY frozen_at DESC, id DESC`,
      )
      .all(asset_id) as SnapshotVersionRow[];
    return Object.freeze(rows);
  }

  /** 读单行（按主键）。 */
  readById(id: number): SnapshotVersionRow | null {
    const row = this.db
      .prepare(
        `SELECT id, asset_id, hash, parent_hash, frozen_at, is_stable, manifest_json, note
         FROM snapshot_versions WHERE id = ?`,
      )
      .get(id) as SnapshotVersionRow | undefined;
    return row ?? null;
  }

  /** 读单行（按 (asset_id, hash)）。 */
  readByHash(asset_id: string, hash: string): SnapshotVersionRow | null {
    const row = this.db
      .prepare(
        `SELECT id, asset_id, hash, parent_hash, frozen_at, is_stable, manifest_json, note
         FROM snapshot_versions WHERE asset_id = ? AND hash = ?`,
      )
      .get(asset_id, hash) as SnapshotVersionRow | undefined;
    return row ?? null;
  }

  /** 读取 hash 那一行的 parent_hash；不存在返回 null。 */
  getParentHash(asset_id: string, hash: string): string | null {
    const row = this.readByHash(asset_id, hash);
    if (!row) return null;
    return row.parent_hash;
  }

  /**
   * 从当前 hash 沿 parent_hash 链向上找第一个 is_stable=1 的祖先。
   * 用于 rollback：找到上一稳定版 hash 供重新编排。
   *
   * 关键语义（与 v1 deployment_audit 行为一致）：
   *   - **排除 currentHash**：rollback 是「回退到上一版」，current 对应的就是
   *     当前 deploy 的版本，不应回退到自己。
   *   - currentHash 为 stable → 从 parent_hash 继续向上找
   *   - currentHash 为 unstable → 从 currentHash 向上找第一个 stable
   *   - currentHash === null → 取最新稳定版（fallback）
   *   - 链路到达非稳定版 → 跳过继续向上
   *   - 找不到 → 返回 null
   *
   * 防御：环路检测（节点 hash 数量 > 1000 视为异常抛错）。
   */
  findPreviousStableSnapshot(
    asset_id: string,
    currentHash: string | null,
  ): string | null {
    if (currentHash) {
      const currentRow = this.readByHash(asset_id, currentHash);
      if (!currentRow) return null;
      // 排除 current：cursor 从 parent_hash 开始
      let cursor: string | null = currentRow.parent_hash;
      const visited = new Set<string>([currentHash]);
      while (cursor) {
        if (visited.has(cursor)) {
          throw new SnapshotVersionError(
            `cycle detected in snapshot_versions chain for asset_id=${asset_id}`,
          );
        }
        visited.add(cursor);
        if (visited.size > 1000) {
          throw new SnapshotVersionError(
            `snapshot_versions chain too long for asset_id=${asset_id}`,
          );
        }
        const row = this.readByHash(asset_id, cursor);
        if (!row) return null;
        if (row.is_stable === 1) {
          return row.hash;
        }
        cursor = row.parent_hash;
      }
      return null;
    }
    // currentHash 为空：取最新稳定版
    const latest = this.db
      .prepare(
        `SELECT hash FROM snapshot_versions
         WHERE asset_id = ? AND is_stable = 1
         ORDER BY frozen_at DESC, id DESC
         LIMIT 1`,
      )
      .get(asset_id) as { hash: string } | undefined;
    return latest?.hash ?? null;
  }

  /**
   * 找 asset 的「最新」snapshot（按 frozen_at DESC，包括不稳定）。
   * 用于编排层：本次 deploy 失败时给「已被这一版占住」的下次提示。
   */
  findLatestSnapshot(asset_id: string): SnapshotVersionRow | null {
    const row = this.db
      .prepare(
        `SELECT id, asset_id, hash, parent_hash, frozen_at, is_stable, manifest_json, note
         FROM snapshot_versions
         WHERE asset_id = ?
         ORDER BY frozen_at DESC, id DESC
         LIMIT 1`,
      )
      .get(asset_id) as SnapshotVersionRow | undefined;
    return row ?? null;
  }
}
