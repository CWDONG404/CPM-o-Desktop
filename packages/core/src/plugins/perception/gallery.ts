/**
 * 人脸 gallery（faces 表）：注册（1-3 张照片求均值嵌入）+ cosine 匹配。
 *
 * 匹配纪律（§4 G2 选型）：相似度 ≥ hitThreshold 命中；< rejectThreshold 拒绝；
 * 两者之间弃权（既不认人也不排除，等下一帧）——弃权带出去由迟滞状态机消化。
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { FacePersonSummary } from '@cpmo/protocol';
import { cosineSimilarity, l2Normalize } from './face-engine';

export type FaceMatchVerdict = 'hit' | 'reject' | 'abstain';

export interface FaceMatch {
  verdict: FaceMatchVerdict;
  /** verdict='hit' 时必有。 */
  personId?: string;
  personName?: string;
  /** 与最佳候选的相似度（gallery 为空时为 -1）。 */
  similarity: number;
}

interface FaceRow {
  person_id: string;
  name: string;
  embedding: Buffer;
  dim: number;
  sample_count: number;
  created_at: number;
}

export class FaceGallery {
  constructor(
    private readonly db: Database.Database,
    private readonly thresholds: () => { hit: number; reject: number },
  ) {}

  /** 注册：多张照片的嵌入求均值再归一化（均值嵌入是 ArcFace 的标准做法）。 */
  register(name: string, embeddings: Float32Array[]): FacePersonSummary {
    if (embeddings.length === 0) throw new Error('注册至少需要一张有人脸的照片');
    const dim = embeddings[0]?.length ?? 0;
    const mean = new Float32Array(dim);
    for (const embedding of embeddings) {
      for (let i = 0; i < dim; i += 1) mean[i] = (mean[i] ?? 0) + (embedding[i] ?? 0);
    }
    for (let i = 0; i < dim; i += 1) mean[i] = (mean[i] ?? 0) / embeddings.length;
    l2Normalize(mean);
    const person: FacePersonSummary = {
      personId: `person_${randomUUID().slice(0, 8)}`,
      name,
      sampleCount: embeddings.length,
      createdAt: Date.now(),
    };
    this.db
      .prepare(
        'INSERT INTO faces (person_id, name, embedding, dim, sample_count, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(person.personId, name, Buffer.from(mean.buffer, mean.byteOffset, mean.byteLength), dim, embeddings.length, person.createdAt);
    return person;
  }

  list(): FacePersonSummary[] {
    const rows = this.db
      .prepare('SELECT person_id, name, sample_count, created_at FROM faces ORDER BY created_at DESC')
      .all() as Array<Pick<FaceRow, 'person_id' | 'name' | 'sample_count' | 'created_at'>>;
    return rows.map((row) => ({
      personId: row.person_id,
      name: row.name,
      sampleCount: row.sample_count,
      createdAt: row.created_at,
    }));
  }

  delete(personId: string): boolean {
    return this.db.prepare('DELETE FROM faces WHERE person_id = ?').run(personId).changes > 0;
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM faces').get() as { n: number }).n;
  }

  /** 单张人脸嵌入 → 全库最佳候选 + 三态判定。 */
  match(embedding: Float32Array): FaceMatch {
    const rows = this.db.prepare('SELECT person_id, name, embedding, dim FROM faces').all() as FaceRow[];
    let best: { personId: string; name: string; similarity: number } | undefined;
    for (const row of rows) {
      if (row.dim !== embedding.length) continue; // 维度不合（换过模型的旧行）跳过
      // Buffer 池分配可能非 4 字节对齐：slice 出独立 ArrayBuffer 再建视图
      const stored = new Float32Array(
        row.embedding.buffer.slice(row.embedding.byteOffset, row.embedding.byteOffset + row.dim * 4),
      );
      const similarity = cosineSimilarity(embedding, stored);
      if (best === undefined || similarity > best.similarity) {
        best = { personId: row.person_id, name: row.name, similarity };
      }
    }
    if (best === undefined) return { verdict: 'reject', similarity: -1 };
    const { hit, reject } = this.thresholds();
    if (best.similarity >= hit) {
      return { verdict: 'hit', personId: best.personId, personName: best.name, similarity: best.similarity };
    }
    if (best.similarity < reject) return { verdict: 'reject', similarity: best.similarity };
    return { verdict: 'abstain', similarity: best.similarity };
  }
}
