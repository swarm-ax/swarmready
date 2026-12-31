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
          allowed.some((candidate) => isDeepStrictEqual(arm, candidate)),
        );
      })
    );
  }

  function collides(from: IrUnion, to: IrUnion, tags: number[]): boolean {
    if (from.discriminant !== undefined || to.discriminant === undefined) return false;
    // unionRetype keeps the physical tag. A record can also fit a different
    // arm when the erased discriminant has the same IR type in both shapes.
    return tags.some((tag) => {
      const source = records.get(from.arms[tag]?.shapeId ?? "");
      return (
        source !== undefined &&
        to.arms.some((arm, index) => {
          if (tag === index) return false;
          const target = records.get(arm.shapeId ?? "");
          return target !== undefined && canWiden(source, target);
        })
      );
    });
  }

  function visit(value: unknown): void {
    if (value === null || typeof value !== "object") return;
    const node = value as {
      kind?: string;
      fromId?: string;
      unionId?: string;
      tags?: number[];
      loc?: Location;
    };
    if (node.kind === "unionRetype") {
      const from = unions.get(node.fromId ?? "");
      const to = unions.get(node.unionId ?? "");
      if (from === undefined || to === undefined || !Array.isArray(node.tags))
        throw new Error("missing unionRetype arms or tags");
      if (collides(from, to, node.tags)) {
        const loc = node.loc;
        if (
          typeof loc?.file !== "string" ||
          loc.file === "" ||
          !Number.isInteger(loc.start) ||
          !Number.isInteger(loc.end)
        )
          throw new Error("missing unionRetype location");
        locations.set(JSON.stringify([loc.file, loc.start, loc.end]), loc);
      }
    }
    for (const child of Object.values(value)) visit(child);
  }

  for (const fn of ir.functions) visit(fn.body);
  return [...locations.values()].sort((a, b) =>
    a.file < b.file ? -1 : a.file > b.file ? 1 : a.start - b.start || a.end - b.end,
  );
}
