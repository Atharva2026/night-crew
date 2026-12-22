import type { GraphModel } from "./graph.js";

/** For each record index a node stands for, the id of that node (the first node wins when two claim one record). */
export function graphNodeOfRecord(model: GraphModel): Map<number, string> {
  const owner = new Map<number, string>();
  for (const node of model.nodes) for (const index of node.records) if (!owner.has(index)) owner.set(index, node.id);
  return owner;
}
