/**
 * VectorStore — a small, self-contained chunk vector index.
 *
 * At personal-vault scale (a few thousand chunks) an exact brute-force
 * cosine scan is faster than building an ANN index and needs zero native
 * dependencies. Vectors are L2-normalised at embed time, so similarity is a
 * plain dot product.
 */

export interface ChunkRecord {
  path: string;
  basename: string;
  text: string;
}

export interface ChunkSearchHit {
  path: string;
  basename: string;
  score: number;
  snippet: string;
}

export interface ChunkEntry {
  record: ChunkRecord;
  vector: Float32Array;
}

export class VectorStore {
  private _records: ChunkRecord[] = [];
  private _vectors: Float32Array[] = [];
  dim = 0;

  get records(): readonly ChunkRecord[] {
    return this._records;
  }

  get vectors(): readonly Float32Array[] {
    return this._vectors;
  }

  get size(): number {
    return this._records.length;
  }

  clear(): void {
    this._records = [];
    this._vectors = [];
    this.dim = 0;
  }

  hasFile(path: string): boolean {
    return this._records.some((record) => record.path === path);
  }

  entriesForPath(path: string): ChunkEntry[] {
    const entries: ChunkEntry[] = [];
    for (let i = 0; i < this._records.length; i++) {
      if (this._records[i].path === path) {
        entries.push({ record: this._records[i], vector: this._vectors[i] });
      }
    }
    return entries;
  }

  private replaceWithout(
    path: string,
    additions: StoreAdditions
  ): void {
    const keepRecords: ChunkRecord[] = [];
    const keepVectors: Float32Array[] = [];
    for (let i = 0; i < this._records.length; i++) {
      if (this._records[i].path !== path) {
        keepRecords.push(this._records[i]);
        keepVectors.push(this._vectors[i]);
      }
    }
    for (const entry of additions.records) {
      keepRecords.push(entry);
    }
    for (const vector of additions.vectors) {
      keepVectors.push(vector);
    }
    this._records = keepRecords;
    this._vectors = keepVectors;
  }

  upsertFile(
    path: string,
    basename: string,
    texts: string[],
    vectors: Float32Array[]
  ): void {
    const records: ChunkRecord[] = [];
    const keptVectors: Float32Array[] = [];
    for (let i = 0; i < texts.length; i++) {
      const vec = vectors[i];
      if (!vec || vec.length === 0) continue;
      let finite = true;
      for (let j = 0; j < vec.length; j++) {
        if (!Number.isFinite(vec[j])) {
          finite = false;
          break;
        }
      }
      if (!finite) continue;
      this.dim = vec.length;
      records.push({ path, basename, text: texts[i] });
      keptVectors.push(vec);
    }
    this.replaceWithout(path, { records, vectors: keptVectors });
  }

  removeFile(path: string): void {
    if (!this.hasFile(path)) return;
    this.replaceWithout(path, { records: [], vectors: [] });
  }

  searchDedup(
    query: Float32Array,
    topK: number,
    excludePath?: string
  ): ChunkSearchHit[] {
    if (topK <= 0 || this._records.length === 0) return [];
    const q = query;
    const dim = q.length;
    const best = new Map<string, ChunkSearchHit>();

    for (let i = 0; i < this._records.length; i++) {
      const record = this._records[i];
      if (excludePath && record.path === excludePath) continue;
      const vec = this._vectors[i];
      if (!vec || vec.length < dim) continue;

      let score = 0;
      for (let j = 0; j < dim; j++) score += q[j] * vec[j];
      if (!Number.isFinite(score)) continue;

      const previous = best.get(record.path);
      if (!previous || score > previous.score) {
        best.set(record.path, {
          path: record.path,
          basename: record.basename,
          score,
          snippet: record.text,
        });
      }
    }

    return Array.from(best.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  /** Flatten all vectors into one contiguous little-endian buffer. */
  flatten(): Float32Array {
    const total = this._records.length * this.dim;
    const out = new Float32Array(total);
    let offset = 0;
    for (const vec of this._vectors) {
      if (vec.length !== this.dim) continue;
      out.set(vec, offset);
      offset += this.dim;
    }
    return out.subarray(0, offset);
  }

  /** Rebuild the store from persisted records + a flat vector buffer. */
  load(
    records: readonly ChunkRecord[],
    flat: Float32Array,
    dim: number
  ): void {
    this.clear();
    if (dim <= 0) return;
    this.dim = dim;
    const count = Math.min(records.length, Math.floor(flat.length / dim));
    for (let i = 0; i < count; i++) {
      this._records.push(records[i]);
      this._vectors.push(flat.slice(i * dim, (i + 1) * dim));
    }
  }
}

interface StoreAdditions {
  records: ChunkRecord[];
  vectors: Float32Array[];
}
