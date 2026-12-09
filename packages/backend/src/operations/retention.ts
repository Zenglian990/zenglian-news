/**
 * 每日定时清理任务：清理过期租约、过期新闻与级联子表、AI/抓取回执日志、任务与热榜流水，
 * 以及本地过期反馈截图与派生图片缓存，避免云端数据库与磁盘空间无限膨胀。
 */
import { readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { config } from "../config.ts";
import { sql } from "../db.ts";
import { serverModules } from "../modules.ts";

/** 解析正整数保留天数配置，非法值自动回退至默认值。 */
function retentionDays(envKey: string, fallback: number): number {
  const parsed = Number(process.env[envKey]);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

/** 分批删除过期记录，避免单次大事务锁表或引发过量 WAL 抖动。 */
async function deleteInBatches(
  deleteOneBatch: (batchSize: number) => Promise<number>,
  batchSize = 2000,
  maxBatches = 40,
): Promise<number> {
  let total = 0;
  for (let i = 0; i < maxBatches; i += 1) {
    const removed = await deleteOneBatch(batchSize);
    total += removed;
    if (removed < batchSize) break;
  }
  return total;
}

/** Removes files under `dir` last written more than `maxAgeMs` ago. */
async function removeOlderThan(dir: string, maxAgeMs: number, now: number): Promise<number> {
  let removed = 0;
  const walk = async (d: string): Promise<void> => {
    const entries = await readdir(d, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        await walk(p);
        continue;
      }
      const info = await stat(p).catch(() => null);
      if (info && now - info.mtimeMs > maxAgeMs) {
        await unlink(p).catch(() => {});
        removed += 1;
      }
    }
  };
  await walk(dir);
  return removed;
}

export async function dailyRetention(now = new Date()) {
  // The modules' periods first (their aggregates before their deletions, as the engine's).
  const modules: Record<string, unknown> = {};
  for (const m of serverModules()) if (m.retention) Object.assign(modules, await m.retention(now));

  const articleDays = retentionDays("ARTICLE_RETENTION_DAYS", 7);
  const receiptDays = retentionDays("RECEIPT_RETENTION_DAYS", 3);
  const opsDays = retentionDays("OPS_RETENTION_DAYS", 7);

  const articleCutoff = new Date(now.getTime() - articleDays * 86400_000);
  const receiptCutoff = new Date(now.getTime() - receiptDays * 86400_000);
  const opsCutoff = new Date(now.getTime() - opsDays * 86400_000);
  const failedJobCutoff = new Date(now.getTime() - Math.max(opsDays * 2, 14) * 86400_000);

  // 1. 清理超期新闻主表（外键 ON DELETE CASCADE 自动级联清理 publications、pool_search、translations 等 12 张子表）；reports 永久保留。
  const deletedArticles = await deleteInBatches(async (limit) => {
    const res = await sql`
      WITH doomed AS (
        SELECT id FROM articles
        WHERE GREATEST(created_at, COALESCE(discovered_at, created_at)) < ${articleCutoff}
        LIMIT ${limit}
      )
      DELETE FROM articles a USING doomed d WHERE a.id = d.id
    `;
    return res.count;
  });

  // 2. 清理超期模型/抓取回执日志（外键级联清理 receipt_attempts，articles.grouping_receipt_id 自动 SET NULL）。
  const deletedReceipts = await deleteInBatches(async (limit) => {
    const res = await sql`
      WITH doomed AS (
        SELECT id FROM receipts
        WHERE created_at < ${receiptCutoff}
        LIMIT ${limit}
      )
      DELETE FROM receipts r USING doomed d WHERE r.id = d.id
    `;
    return res.count;
  });

  // 3. 清理超期抓取流水、热榜历史（保底留最近 20 条）、小时热度曲线与任务执行记录。
  const deletedFetchRuns = await deleteInBatches(async (limit) => {
    const res = await sql`
      WITH doomed AS (
        SELECT id FROM fetch_runs
        WHERE started_at < ${opsCutoff}
        LIMIT ${limit}
      )
      DELETE FROM fetch_runs f USING doomed d WHERE f.id = d.id
    `;
    return res.count;
  });

  const hotRankings = await sql`
    DELETE FROM hot_rankings
    WHERE computed_at < ${opsCutoff}
      AND id NOT IN (
        SELECT id FROM hot_rankings ORDER BY computed_at DESC, id DESC LIMIT 20
      )
  `;

  const storyHeat = await sql`
    DELETE FROM story_heat_hourly
    WHERE hour < ${opsCutoff}
  `;

  const leases = await sql`DELETE FROM delivery_leases WHERE expires_at < ${now}`;
  const runs = await sql`
    DELETE FROM job_runs
    WHERE started_at < ${opsCutoff}
      AND (status IS DISTINCT FROM 'failed' OR started_at < ${failedJobCutoff})
  `;

  const cacheMaxAgeMs = opsDays * 86400_000;
  // Feedback screenshots older than 8 days are cleaned up unconditionally to prevent disk exhaustion.
  const deletedScreenshots = await removeOlderThan(path.join(config.dataDir, "feedback-screenshots"), 8 * 86400_000, now.getTime());
  // Derived caches (proxied images, share cards and posters) are rebuilt on demand.
  const prunedCache =
    (await removeOlderThan(path.join(config.dataDir, "imgcache"), cacheMaxAgeMs, now.getTime())) +
    (await removeOlderThan(path.join(config.dataDir, "ogcache"), cacheMaxAgeMs, now.getTime()));

  return {
    ...modules,
    deletedArticles,
    deletedReceipts,
    deletedFetchRuns,
    deletedHotRankings: hotRankings.count,
    deletedStoryHeatHourly: storyHeat.count,
    deletedLeases: leases.count,
    deletedJobRuns: runs.count,
    deletedScreenshots,
    prunedCache,
  };
}
