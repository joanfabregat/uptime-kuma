import type { Knex } from "knex";
import { R } from "redbean-node";
import { jwt } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { log } from "../src/util";
import { Settings } from "./settings";

/** Setting that turns OAuth sign-in for MCP clients on, off by default */
export const MCP_OAUTH_SETTING = "mcpOAuthEnabled";

/** Path of the MCP endpoint, the protected resource */
export const MCP_PATH = "/mcp";

/** Path of the better-auth routes, the issuer is the base URL plus this path */
export const AUTH_BASE_PATH = "/api/auth";

/** Scopes clients can request. All MCP tools only read, so there is no resource scope yet. */
export const MCP_OAUTH_SCOPES = ["openid", "profile", "offline_access"];

/** Pages of the frontend the provider redirects to */
export const LOGIN_PAGE = "/oauth/login";
export const CONSENT_PAGE = "/oauth/consent";

/**
 * Where OAuth for MCP lives, derived from the Primary Base URL
 */
export interface McpOAuthConfig {
    /** e.g. https://kuma.example.com */
    baseURL: string;
    /** e.g. https://kuma.example.com/mcp */
    resource: string;
    /** e.g. https://kuma.example.com/api/auth */
    issuer: string;
}

/**
 * Check the Primary Base URL for use as the OAuth issuer: https, or http on a loopback host,
 * without credentials, query or fragment.
 * @param value Primary Base URL setting
 * @returns The URL without a trailing slash, or null when it cannot be used
 */
export function normalizeBaseURL(value: unknown): string | null {
    if (typeof value !== "string" || !value.trim()) {
        return null;
    }

    let url: URL;
    try {
        url = new URL(value.trim());
    } catch {
        return null;
    }

    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
        return null;
    }

    if (url.username || url.password || url.search || url.hash) {
        return null;
    }

    return url.toString().replace(/\/+$/, "");
}

/**
 * Build the configuration from a base URL
 * @param baseURL Normalized base URL
 * @returns OAuth configuration
 */
export function configFromBaseURL(baseURL: string): McpOAuthConfig {
    return {
        baseURL,
        resource: baseURL + MCP_PATH,
        issuer: baseURL + AUTH_BASE_PATH,
    };
}

/**
 * Read the settings and decide whether OAuth for MCP is on
 * @returns The configuration, or null when the setting is off or the Primary Base URL cannot be used
 */
export async function loadMcpOAuthConfig(): Promise<McpOAuthConfig | null> {
    if (!(await Settings.get(MCP_OAUTH_SETTING))) {
        return null;
    }

    const baseURL = normalizeBaseURL(await Settings.get("primaryBaseURL"));
    if (!baseURL) {
        log.warn(
            "mcp-oauth",
            "OAuth for MCP is enabled, but the Primary Base URL is not set or is not https, so it stays off."
        );
        return null;
    }

    return configFromBaseURL(baseURL);
}

/** better-auth model names of the plugin tables, see the 2026-12-04 migration */
const oauthSchema = {
    oauthClient: { modelName: "better_auth_oauth_client" },
    oauthResource: { modelName: "better_auth_oauth_resource" },
    oauthClientResource: { modelName: "better_auth_oauth_client_resource" },
    oauthRefreshToken: { modelName: "better_auth_oauth_refresh_token" },
    oauthAccessToken: { modelName: "better_auth_oauth_access_token" },
    oauthConsent: { modelName: "better_auth_oauth_consent" },
    oauthClientAssertion: { modelName: "better_auth_oauth_client_assertion" },
};

/**
 * The better-auth plugins that make Uptime Kuma the authorization server of its MCP endpoint
 * @param config OAuth configuration
 * @returns Plugins to add to the better-auth instance
 */
export function mcpOAuthPlugins(config: McpOAuthConfig) {
    return [
        // Signs the access tokens, the keys are stored encrypted with the auth secret
        jwt({
            // No JWT in the session responses, only OAuth access tokens are signed
            disableSettingJwtHeader: true,
            schema: {
                jwks: { modelName: "better_auth_jwks" },
            },
        }),
        mcp({
            resource: config.resource,
            loginPage: LOGIN_PAGE,
            consentPage: CONSENT_PAGE,
            scopes: MCP_OAUTH_SCOPES,
            // MCP clients without a Client ID Metadata Document register themselves (RFC 7591).
            // A registered client gets nothing until a user signs in and approves it.
            allowDynamicClientRegistration: true,
            allowUnauthenticatedClientRegistration: true,
            // A rotated refresh token is never accepted again
            refreshTokenReuseInterval: 0,
            // @ts-ignore The schema option is typed for the default model names only
            schema: oauthSchema,
        }),
        cimd({
            fetchClientMetadataResource,
            metadataProfile: "mcp-2026-07-28",
        }),
    ];
}

/**
 * Whether a bearer token is a JWT, i.e. an OAuth access token rather than an API key
 * @param token Bearer token
 * @returns True for three dot-separated parts
 */
export function looksLikeJwt(token: string | null | undefined): boolean {
    return typeof token === "string" && token.split(".").length === 3;
}

/**
 * Whether the user still allows the client: the consent exists and the client is not disabled.
 * JWT access tokens cannot be revoked, so this check is what makes a revocation immediate.
 * @param userId Token subject
 * @param clientId Token `azp`
 * @returns True when the token may be used
 */
export async function isClientAuthorized(userId: unknown, clientId: unknown): Promise<boolean> {
    if (typeof userId !== "string" || typeof clientId !== "string" || !userId || !clientId) {
        return false;
    }

    const row = await R.knex("better_auth_oauth_consent as consent")
        .join("better_auth_oauth_client as client", "client.clientId", "consent.clientId")
        .where("consent.userId", userId)
        .andWhere("consent.clientId", clientId)
        .select("client.disabled")
        .first();

    return !!row && !row.disabled;
}

/**
 * Parse a string array the adapter stored as JSON text
 * @param value Stored value
 * @returns Array of strings
 */
function parseStringArray(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value.map(String);
    }
    if (typeof value !== "string" || !value) {
        return [];
    }
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
        return [];
    }
}

/**
 * Clients the user has approved, for the settings page
 * @param userId User id
 * @returns Approved clients, most recent first
 */
export async function listAuthorizedClients(userId: string) {
    const rows = await R.knex("better_auth_oauth_consent as consent")
        .join("better_auth_oauth_client as client", "client.clientId", "consent.clientId")
        .where("consent.userId", userId)
        .select(
            "consent.clientId",
            "consent.scopes",
            "consent.createdAt",
            "consent.updatedAt",
            "client.name",
            "client.uri",
            "client.clientDiscoveryId",
            "client.redirectUris"
        )
        .orderBy("consent.updatedAt", "desc");

    return rows.map((row: Record<string, unknown>) => ({
        clientId: row.clientId,
        name: row.name || null,
        uri: row.uri || null,
        registration: row.clientDiscoveryId === "cimd" ? "metadata-document" : "dynamic",
        redirectHosts: [
            ...new Set(
                parseStringArray(row.redirectUris).map((uri) => {
                    try {
                        return new URL(uri).host;
                    } catch {
                        return uri;
                    }
                })
            ),
        ],
        scopes: parseStringArray(row.scopes),
        approvedAt: row.createdAt,
        updatedAt: row.updatedAt,
    }));
}

/**
 * Revoke a client for a user: delete the consent and every token the client holds for the user.
 * The client row stays, so its metadata document or registration can be reused; it gets nothing
 * until the user approves it again.
 * @param userId User id
 * @param clientId Client id
 * @returns True when the user had approved the client
 */
export async function revokeClient(userId: string, clientId: string): Promise<boolean> {
    return await R.knex.transaction(async (trx: Knex.Transaction) => {
        const consents = await trx("better_auth_oauth_consent").where({ userId, clientId }).del();
        await trx("better_auth_oauth_access_token").where({ userId, clientId }).del();
        await trx("better_auth_oauth_refresh_token").where({ userId, clientId }).del();
        return consents > 0;
    });
}
