import { describe, test } from "node:test";
import assert from "node:assert";
import { z } from "zod";
import { ApiError, buildInputSchema, parseRequestInput, splitInput } from "../../server/api-operation";
import type { ApiOperation } from "../../server/api-operation";

/**
 * Operation with one path and two query parameters, like the monitor heartbeat route
 * @returns Operation
 */
function heartbeatOperation(): ApiOperation {
    return {
        operationId: "get_things",
        requestParams: {
            path: z.object({
                id: z.coerce.number().int().positive().meta({ description: "Thing id" }),
            }),
            query: z.object({
                limit: z.coerce.number().int().min(1).max(100).default(20),
                period: z.enum(["24h", "7d"]).optional(),
            }),
        },
        resolve: async () => ({}),
    };
}

describe("API operations", () => {
    test("buildInputSchema() returns an empty object schema without parameters", () => {
        const schema = buildInputSchema({ operationId: "get_info", resolve: async () => ({}) });
        const jsonSchema = z.toJSONSchema(schema, { io: "input" });

        assert.strictEqual(jsonSchema.type, "object");
        assert.deepStrictEqual(jsonSchema.properties, {});
        assert.strictEqual(jsonSchema.required, undefined);
    });

    test("buildInputSchema() merges path and query parameters into one JSON schema", () => {
        const jsonSchema = z.toJSONSchema(buildInputSchema(heartbeatOperation()), { io: "input" }) as {
            properties: Record<string, { type?: string; description?: string; enum?: string[]; default?: unknown }>;
            required: string[];
        };

        assert.deepStrictEqual(Object.keys(jsonSchema.properties).sort(), ["id", "limit", "period"]);
        assert.strictEqual(jsonSchema.properties.id.type, "integer");
        assert.strictEqual(jsonSchema.properties.id.description, "Thing id");
        assert.strictEqual(jsonSchema.properties.limit.default, 20);
        assert.deepStrictEqual(jsonSchema.properties.period.enum, ["24h", "7d"]);
        // Only the path parameter is required, query parameters have defaults or are optional
        assert.deepStrictEqual(jsonSchema.required, ["id"]);
    });

    test("buildInputSchema() refuses a name used by both a path and a query parameter", () => {
        const operation: ApiOperation = {
            operationId: "get_clash",
            requestParams: {
                path: z.object({ id: z.coerce.number() }),
                query: z.object({ id: z.string() }),
            },
            resolve: async () => ({}),
        };

        assert.throws(() => buildInputSchema(operation), /"id" is both a path and a query parameter/);
    });

    test("splitInput() hands path parameters to params and the rest to query", () => {
        const input = splitInput(heartbeatOperation(), { id: 4, limit: 10, period: "7d" });

        assert.deepStrictEqual(input, { params: { id: 4 }, query: { limit: 10, period: "7d" } });
        assert.deepStrictEqual(splitInput(heartbeatOperation()), { params: {}, query: {} });
    });

    test("parseRequestInput() coerces the strings of an HTTP request and applies defaults", () => {
        const input = parseRequestInput(heartbeatOperation(), {
            params: { id: "4" },
            query: { period: "24h", unknown: "dropped" },
        });

        assert.deepStrictEqual(input, { params: { id: 4 }, query: { limit: 20, period: "24h" } });
    });

    test("parseRequestInput() answers 400 with the field name for an invalid parameter", () => {
        for (const [request, field] of [
            [{ params: { id: "abc" }, query: {} }, "id"],
            [{ params: { id: "0" }, query: {} }, "id"],
            [{ params: { id: "1" }, query: { limit: "1000" } }, "limit"],
            [{ params: { id: "1" }, query: { period: "1y" } }, "period"],
        ] as const) {
            assert.throws(
                () => parseRequestInput(heartbeatOperation(), request),
                (error: unknown) =>
                    error instanceof ApiError && error.status === 400 && error.message.startsWith(`${field}: `)
            );
        }
    });

    test("parseRequestInput() leaves the input empty for an operation without parameters", () => {
        const input = parseRequestInput(
            { operationId: "get_info", resolve: async () => ({}) },
            { params: {}, query: { anything: "1" } }
        );

        assert.deepStrictEqual(input, { params: {}, query: {} });
    });
});
