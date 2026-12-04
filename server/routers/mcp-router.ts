import express from "express";
import type { Request, Response } from "express";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { requireApiKey } from "../auth";
import * as checkVersion from "../check-version";
import { log } from "../../src/util";
import { ApiError, buildInputSchema, splitInput } from "../api-operation";
import type { ApiOperation } from "../api-operation";
// Load the API routes first, the tools are built from the operations they register
import apiRouter from "./api-router";

/**
 * Wrap a payload as the single JSON text block of a tool result
 * @param payload Data returned by the tool
 * @returns MCP tool result
 */
function jsonResult(payload: Record<string, unknown>) {
    return {
        content: [
            {
                type: "text" as const,
                text: JSON.stringify(payload, null, 2),
            },
        ],
    };
}

/**
 * Wrap an error message as a tool result the model can read and act on
 * @param message Message for the caller
 * @returns MCP tool error result
 */
function errorResult(message: string) {
    return {
        isError: true,
        content: [
            {
                type: "text" as const,
                text: message,
            },
        ],
    };
}

/**
 * Run an operation for a tool call, with the same error answers as the HTTP route
 * @param operation Documented operation
 * @param args Tool arguments, already checked against the input schema
 * @returns MCP tool result
 */
async function callOperation(operation: ApiOperation, args: Record<string, unknown> | undefined) {
    try {
        return jsonResult(await operation.resolve(splitInput(operation, args)));
    } catch (e) {
        if (e instanceof ApiError) {
            return errorResult(e.message);
        }
        log.error("mcp", `Failed to run ${operation.operationId}: ` + (e as Error).message);
        return errorResult(operation.errorMessage || "Internal server error");
    }
}

/**
 * Build a fresh MCP server, the handler calls it once per request so no state is shared
 * @returns MCP server with one read-only tool per documented GET route
 */
function createServer() {
    const mcpServer = new McpServer({
        name: "uptime-kuma",
        version: checkVersion.version,
    });

    const operations: { method: string; path: string; operation: ApiOperation }[] = apiRouter.apiOperations;

    for (const { method, operation } of operations) {
        // Tools only read, a route that changes something is not bridged
        if (method !== "get") {
            continue;
        }

        mcpServer.registerTool(
            operation.operationId,
            {
                description: operation.description || operation.summary,
                inputSchema: buildInputSchema(operation),
                annotations: {
                    readOnlyHint: true,
                    openWorldHint: false,
                },
            },
            async (args: Record<string, unknown>) => callOperation(operation, args)
        );
    }

    return mcpServer;
}

const handler = createMcpHandler(createServer);
const nodeHandler = toNodeHandler(handler, {
    onerror: (error) => log.error("mcp", "MCP handler failed: " + error.message),
});

const router = express.Router();

router.all("/mcp", requireApiKey, async (request: Request, response: Response) => {
    try {
        // express.json() already parsed the body, hand it over to avoid re-reading the stream
        await nodeHandler(request, response, request.body);
    } catch (e) {
        log.error("mcp", "Failed to handle the MCP request: " + (e as Error).message);
        if (!response.headersSent) {
            response.status(500).json({
                ok: false,
                msg: "Failed to handle the MCP request",
            });
        }
    }
});

export default router;
