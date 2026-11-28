import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProjectionDb } from "@tyrell/storage";
import { restoreIncidents } from "../src/restore.js";

describe("restoring an account's incidents from the seed", () => {
  it("adds the missing ones once, ignores unknown accounts and malformed rows", () => {
    const root = mkdtempSync(join(tmpdir(), "tyrell-restore-"));
    const home = (id: string) => join(root, "accounts", id);
    mkdirSync(home("a_1"), { recursive: true });
    const seed = join(root, "seed");
    mkdirSync(join(seed, "incidents"), { recursive: true });
    const id1 = `0x${"1".repeat(32)}`, id2 = `0x${"2".repeat(32)}`;
    const rows = [
      { memory_id: id1, json: JSON.stringify({ memoryId: id1, score: 98 }) },
      { memory_id: id2, json: JSON.stringify({ memoryId: id2, score: 70 }) },
      { memory_id: "not-an-id", json: "{}" },
    ];
    writeFileSync(join(seed, "incidents", "a_1.json"), JSON.stringify(rows));
    writeFileSync(join(seed, "incidents", "a_unknown.json"), JSON.stringify(rows));
    const db = new ProjectionDb(join(home("a_1"), "projection.sqlite"));
    db.addIncident(id1, { memoryId: id1, score: 98 }); // already there: kept, not duplicated
    db.close();

    expect(restoreIncidents(seed, ["a_1"], home, () => undefined)).toBe(1);
    expect(restoreIncidents(seed, ["a_1"], home, () => undefined)).toBe(0); // every start: nothing twice
    const after = new ProjectionDb(join(home("a_1"), "projection.sqlite"));
    expect(after.incidents()).toEqual([{ memoryId: id1, score: 98 }, { memoryId: id2, score: 70 }]);
    after.close();
    expect(restoreIncidents(undefined, ["a_1"], home)).toBe(0);
  });
});
