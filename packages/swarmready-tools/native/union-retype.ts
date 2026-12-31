import { isDeepStrictEqual } from "node:util";

import type { IrFunction, Location } from "./map-iteration.ts";

type IrType = { kind: string; shapeId?: string; unionId?: string };
type Field = { name: string; type: IrType; optional?: boolean };
type IrUnion = { id: string; arms: IrType[]; discriminant?: { field: string } };

export type UnionRetypeIr = {
  functions: IrFunction[];
  records?: { id: string; fields: Field[] }[];
  unions?: IrUnion[];
};

export function unionRetypeCollisions(ir: UnionRetypeIr): Location[] {
  const records = new Map(ir.records?.map(({ id, fields }) => [id, fields]));
  const unions = new Map(ir.unions?.map((union) => [union.id, union]));
  const locations = new Map<string, Location>();

  function members(type: IrType): IrType[] {
    return unions.get(type.unionId ?? "")?.arms ?? [type];
  }

  function optional(field: Field): boolean {
    return field.optional === true || members(field.type).some((arm) => arm.kind === "undefinedT");
  }

  const activePairs = new Set<string>();

  function canWidenRecord(sourceId: string, targetId: string): boolean {
    const source = records.get(sourceId);
    const target = records.get(targetId);
    if (source === undefined || target === undefined) return false;
    const pair = JSON.stringify([sourceId, targetId]);
    if (activePairs.has(pair)) return true;
    activePairs.add(pair);
    try {
      return canWiden(source, target);
    } finally {
      activePairs.delete(pair);
    }
  }

  function compatible(source: IrType, target: IrType): boolean {
    if (isDeepStrictEqual(source, target)) return true;
    return (
      source.kind === "record" &&
      target.kind === "record" &&
      canWidenRecord(source.shapeId ?? "", target.shapeId ?? "")
    );
  }

  function canWiden(source: Field[], target: Field[]): boolean {
    // Dropping a required field is projection, so that record shape
    // cannot stand for the alternative discriminated arm.
    return (
      source.every((field) => optional(field) || target.some(({ name }) => name === field.name)) &&
      target.every((field) => {
        const input = source.find(({ name }) => name === field.name);
        if (input === undefined) return optional(field);
        const allowed = members(field.type);
        return members(input.type).every((arm) =>
          allowed.some((candidate) => compatible(arm, candidate)),
        );
      })
    );
  }

  function checkRetag(
    fromId: string | undefined,
    toId: string | undefined,
    tags: number[],
    chosenTag: number | undefined,
    loc: Location | undefined,
  ): void {
    const from = unions.get(fromId ?? "");
    const to = unions.get(toId ?? "");
    if (from === undefined || to === undefined) throw new Error("missing union retag arms");
    if (from.discriminant !== undefined || to.discriminant === undefined) return;
    // The compiler can preserve or change the physical tag while keeping the
    // payload. Compare that record against the arms it did not select.
    const collision = tags.some((tag) => {
      const sourceId = from.arms[tag]?.shapeId;
      return (
        sourceId !== undefined &&
        to.arms.some(
          (arm, index) =>
            index !== (chosenTag ?? tag) &&
            arm.shapeId !== undefined &&
            canWidenRecord(sourceId, arm.shapeId),
        )
      );
    });
    if (!collision) return;
    if (
      typeof loc?.file !== "string" ||
      loc.file === "" ||
      !Number.isInteger(loc.start) ||
      !Number.isInteger(loc.end)
    )
      throw new Error("missing union retag location");
    locations.set(JSON.stringify([loc.file, loc.start, loc.end]), loc);
  }

  function visit(value: unknown, retagHelper: boolean): void {
    if (value === null || typeof value !== "object") return;
    const node = value as {
      kind?: string;
      fromId?: string;
      unionId?: string;
      tags?: number[];
      tag?: number;
      value?: { kind?: string; unionId?: string; tag?: number };
      loc?: Location;
    };
    if (node.kind === "unionRetype") {
      if (!Array.isArray(node.tags)) throw new Error("missing unionRetype tags");
      checkRetag(node.fromId, node.unionId, node.tags, undefined, node.loc);
    }
    if (retagHelper && node.kind === "unionWrap" && node.value?.kind === "unionNarrow") {
      const sourceTag = node.value.tag;
      if (sourceTag === undefined || node.tag === undefined)
        throw new Error("missing union retag tags");
      checkRetag(node.value.unionId, node.unionId, [sourceTag], node.tag, node.loc);
    }
    for (const child of Object.values(value)) visit(child, retagHelper);
  }

  for (const fn of ir.functions) visit(fn.body, /^%union\.retag\.[a-f0-9]{12}$/u.test(fn.name));
  return [...locations.values()].sort((a, b) =>
    a.file < b.file ? -1 : a.file > b.file ? 1 : a.start - b.start || a.end - b.end,
  );
}
