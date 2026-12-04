import express from "express";
import type { NextFunction, Request, Response } from "express";
import { toNodeHandler } from "better-auth/node";
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { auth, getMcpOAuthConfig } from "../better-auth";
import { AUTH_BASE_PATH, MCP_PATH } from "../mcp-oauth";
import { log } from "../../src/util";

/**
 * Discovery documents are public and read by browser-based clients (e.g. MCP Inspector),
 * so any origin may read them, without credentials
 */
const discoveryHeaders = {
    "Access-Control-Allow-Origin": "*",
};

/**
 * Answer 404 while OAuth for MCP is off, so nothing hints that it exists
 * @param _request Express request
 * @param response Express response
 * @param next Next handler
 * @returns {void}
 */
function requireMcpOAuth(_request: Request, response: Response, next: NextFunction) {
    if (!getMcpOAuthConfig()) {
        response.status(404).json({
            ok: false,
            msg: "Not found",
        });
        return;
    }
    next();
}

/**
 * Run a Fetch API handler for an Express request
 * @param handler Takes a Request, answers a Response
 * @returns Express handler
 */
function fetchHandler(handler: (request: globalThis.Request) => Promise<globalThis.Response>) {
    return async (request: Request, response: Response) => {
        try {
            await toNodeHandler(handler)(request, response);
        } catch (e) {
            log.error("mcp-oauth", "Failed to serve the discovery document: " + (e as Error).message);
            if (!response.headersSent) {
                response.status(500).json({ ok: false, msg: "Internal server error" });
            }
        }
    };
}

const router = express.Router();

// RFC 9728 protected resource metadata of /mcp, served by the mcp() plugin through the better-auth handler
for (const path of ["/.well-known/oauth-protected-resource", `/.well-known/oauth-protected-resource${MCP_PATH}`]) {
    router.get(path, requireMcpOAuth, (request: Request, response: Response, next: NextFunction) => {
        response.set(discoveryHeaders);
        // The current instance, it is rebuilt when the settings change
        toNodeHandler(auth())(request, response).catch(next);
    });
}

// RFC 8414 authorization server metadata. The issuer has a path (/api/auth), so the document is at
// /.well-known/oauth-authorization-server/api/auth. The provider declares it server-only, it is served here.
router.get(
    `/.well-known/oauth-authorization-server${AUTH_BASE_PATH}`,
    requireMcpOAuth,
    fetchHandler((request) => oauthProviderAuthServerMetadata(auth(), { headers: discoveryHeaders })(request))
);

// OpenID Connect discovery, in both the path-insert and the path-append forms
for (const path of [
    `/.well-known/openid-configuration${AUTH_BASE_PATH}`,
    `${AUTH_BASE_PATH}/.well-known/openid-configuration`,
]) {
    router.get(
        path,
        requireMcpOAuth,
        fetchHandler((request) => oauthProviderOpenIdConfigMetadata(auth(), { headers: discoveryHeaders })(request))
    );
}

export default router;
