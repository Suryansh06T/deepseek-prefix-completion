import { describe, expect, it } from "vitest";
import { VectorStore } from "../src/embedding/vectorStore";

function vec(...values: number[]): Float32Array {
  return Float32Array.from(values);
}

describe("VectorStore", () => {
  it("upserts chunks and replaces prior chunks for the same file", () => {
    const store = new VectorStore();
    store.upsertFile("a.md", "a", ["one", "two"], [vec(1, 0), vec(0, 1)]);
    expect(store.size).toBe(2);
    store.upsertFile("b.md", "b", ["bee"], [vec(1, 1)]);
    expect(store.size).toBe(3);
    store.upsertFile("a.md", "a", ["new"], [vec(0.5, 0.5)]);
    expect(store.size).toBe(2);
    expect(store.hasFile("a.md")).toBe(true);
    expect(store.records.find((r) => r.path === "a.md")?.text).toBe("new");
  });

  it("skips empty or non-finite vectors", () => {
    const store = new VectorStore();
    store.upsertFile(
      "a.md",
      "a",
      ["good", "nan", "short"],
      [vec(1, 0), vec(Number.NaN, 1), new Float32Array()]
    );
    expect(store.size).toBe(1);
    expect(store.records[0].text).toBe("good");
  });

  it("ranks best chunk per note and honours topK and exclusions", () => {
    const store = new VectorStore();
    store.upsertFile(
      "a.md",
      "a",
      ["a1", "a2"],
      [vec(1, 0), vec(0.9, 0.1)]
    );
    store.upsertFile("b.md", "b", ["b1"], [vec(0, 1)]);
    store.upsertFile("c.md", "c", ["c1"], [vec(0.6, 0.4)]);
    const hits = store.searchDedup(vec(1, 0), 2, "c.md");
    expect(hits.map((h) => h.path)).toEqual(["a.md", "b.md"]);
    expect(hits[0].snippet).toBe("a1");
    expect(hits[0].score).toBeGreaterThanOrEqual(hits[1].score);
    expect(store.searchDedup(vec(1, 0), 0)).toEqual([]);
  });

  it("removes files and flattens/loads vectors", () => {
    const store = new VectorStore();
    store.upsertFile("a.md", "a", ["a"], [vec(1, 2)]);
    store.upsertFile("b.md", "b", ["b"], [vec(3, 4)]);
    store.removeFile("a.md");
    expect(store.hasFile("a.md")).toBe(false);
    expect(store.size).toBe(1);

    const flat = store.flatten();
    expect(Array.from(flat)).toEqual([3, 4]);

    const restored = new VectorStore();
    restored.load(store.records, flat, 2);
    expect(restored.size).toBe(1);
    expect(Array.from(restored.vectors[0])).toEqual([3, 4]);
    restored.clear();
    expect(restored.size).toBe(0);
    expect(restored.dim).toBe(0);
  });
});
