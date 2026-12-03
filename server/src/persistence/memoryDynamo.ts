import { ConditionalCheckFailedException, TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import type { DocClient } from "./dynamoStore.js";

/**
 * In-memory stand-in for the DynamoDB document client: Get, conditional Put, TransactWrite (all-or-nothing)
 * and the rate-limit counter Update. Used by `npm run dev` without AWS credentials, and by the tests.
 * Like the real service it rejects `undefined` values and returns copies, never shared objects.
 * `ttl` items are not purged; the TTL attribute is just stored.
 */
export function createMemoryDynamo() {
  const items = new Map<string, Record<string, unknown>>();
  const conflict = (m: string) => new ConditionalCheckFailedException({ message: m, $metadata: {} });
  const assertDefined = (value: unknown, path = "item") => {
    if (value === undefined) throw new Error(`DynamoDB rejects undefined at ${path}`);
    if (value && typeof value === "object" && !(value instanceof Uint8Array)) {
      for (const [k, v] of Object.entries(value)) assertDefined(v, `${path}.${k}`);
    }
  };
  const ok = (input: Record<string, any>) => {
    const existing = items.get(input.Item.pk);
    return !existing || existing.v === input.ExpressionAttributeValues[":expected"];
  };
  const put = (input: Record<string, any>) => {
    assertDefined(input.Item);
    items.set(input.Item.pk, structuredClone(input.Item));
  };
  const client: DocClient = {
    send: (async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
      const { input } = cmd;
      switch (cmd.constructor.name) {
        case "GetCommand":
          return { Item: structuredClone(items.get(input.Key.pk)) };
        case "PutCommand":
          if (!ok(input)) throw conflict("conflict");
          put(input);
          return {};
        case "TransactWriteCommand": {
          const puts = input.TransactItems.map((t: any) => t.Put);
          if (!puts.every(ok)) throw new TransactionCanceledException({ message: "cancelled", $metadata: {} });
          puts.forEach(put);
          return {};
        }
        case "UpdateCommand": {
          const cur = items.get(input.Key.pk) ?? { pk: input.Key.pk, hits: 0 };
          cur.hits = (cur.hits as number) + input.ExpressionAttributeValues[":w"];
          items.set(input.Key.pk, cur);
          return { Attributes: { hits: cur.hits } };
        }
        default:
          throw new Error(`unexpected command ${cmd.constructor.name}`);
      }
    }) as DocClient["send"],
  };
  return { client, items };
}
