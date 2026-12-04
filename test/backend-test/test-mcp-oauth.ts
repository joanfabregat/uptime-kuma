import { test } from "node:test";
import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import http, { type Server } from "node:http";
import express from "express";
import { R } from "redbean-node";
import { importJWK, SignJWT } from "jose";
import { createOTP } from "@better-auth/utils/otp";
import { symmetricDecrypt } from "better-auth/crypto";
import { diffSchema, getExpectedSchema } from "@better-auth/core/db/internal";
import { auth, getAuthSecret, getMcpOAuthConfig, reloadAuth } from "../../server/better-auth";
import { listAuthorizedClients, normalizeBaseURL, revokeClient } from "../../server/mcp-oauth";
import { Settings } from "../../server/settings";

// @ts-ignore
import TestDB from "../mock-testdb";

const dataDir = "./data/test-mcp-oauth";
const username = "oauth-admin";
const password = "Kuma-Test-7Hq2mV4zP";
const redirectUri = "http://127.0.0.1:8976/callback";

/**
 * Read the cookies of a response as a request Cookie header
 * @param headers Response headers
 * @returns Cookie header value
 */
function cookieFrom(headers: Headers) {
    return headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0])
        .join("; ");
}

/**
 * A PKCE verifier and its S256 challenge
 * @returns Verifier and challenge
 */
function pkce() {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    return { verifier, challenge };
}

test("OAuth for MCP", async (t) => {
    const testDb = new TestDB(dataDir);
    let httpServer: Server;
    let baseUrl = "";
    let apiKey = "";
    let userID = "";
    let clientId = "";
    let accessToken = "";
    let refreshToken = "";
    let browserCount = 0;

    /**
     * Send a request to the test server
     * @param path Path and query
     * @param init Fetch options
     * @returns Response
     */
    function request(path: string, init: RequestInit = {}) {
        return fetch(baseUrl + path, { redirect: "manual", ...init });
    }

    /**
     * GET a page as a browser navigation. Node's fetch always sends `sec-fetch-mode: cors`,
     * which makes the provider answer with JSON instead of the redirect a browser gets.
     * @param path Path and query
     * @param cookie Cookie header, none when empty
     * @returns Status and Location header
     */
    function navigate(path: string, cookie = ""): Promise<{ status: number; location: string }> {
        return new Promise((resolve, reject) => {
            const headers: Record<string, string> = { accept: "text/html", "sec-fetch-mode": "navigate" };
            if (cookie) {
                headers.cookie = cookie;
            }
            http.get(baseUrl + path, { headers }, (response) => {
                response.resume();
                resolve({ status: response.statusCode as number, location: response.headers.location as string });
            }).on("error", reject);
        });
    }

    /**
     * POST a JSON body to a better-auth endpoint as the browser does
     * @param path Path under /api/auth
     * @param body JSON body
     * @param cookie Cookie header
     * @returns Response
     */
    function postAuth(path: string, body: object, cookie = "") {
        return request(`/api/auth${path}`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                origin: baseUrl,
                // better-auth allows 3 sign-ins per 10 seconds per address, each call is a different browser
                "x-forwarded-for": `192.0.2.${++browserCount}`,
                ...(cookie ? { cookie } : {}),
            },
            body: JSON.stringify(body),
        });
    }

    /**
     * POST a form to the token endpoint
     * @param params Form parameters
     * @returns Response
     */
    function postToken(params: Record<string, string>) {
        return request("/api/auth/oauth2/token", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams(params),
        });
    }

    /**
     * Send `tools/list` to /mcp
     * @param authorization Authorization header, none when empty
     * @returns Response
     */
    function mcpToolsList(authorization = "") {
        return request("/mcp", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                ...(authorization ? { authorization } : {}),
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
    }

    /**
     * Start an authorization request, as the MCP client opens it in the browser
     * @param challenge PKCE challenge
     * @param cookie Cookie header of a signed-in browser, none for a new one
     * @returns The redirect location, relative to the server
     */
    async function authorize(challenge: string, cookie = "") {
        const query = new URLSearchParams({
            response_type: "code",
            client_id: clientId,
            redirect_uri: redirectUri,
            code_challenge: challenge,
            code_challenge_method: "S256",
            state: "state-1",
            scope: "openid profile offline_access",
            resource: `${baseUrl}/mcp`,
        });
        const response = await navigate(`/api/auth/oauth2/authorize?${query}`, cookie);
        assert.strictEqual(response.status, 302);
        return response.location;
    }

    /**
     * Run the browser part of the flow up to the code: sign in, then approve.
     * Once the user approved the client, the consent page is skipped.
     * @param challenge PKCE challenge
     * @param consentGiven Whether the user already approved the client
     * @returns The authorization code
     */
    async function signInAndApprove(challenge: string, consentGiven = false) {
        const loginLocation = await authorize(challenge);
        assert.ok(loginLocation.startsWith("/oauth/login?"), loginLocation);
        const oauthQuery = loginLocation.slice("/oauth/login?".length);

        const signIn = await postAuth("/sign-in/username", { username, password, oauth_query: oauthQuery });
        assert.strictEqual(signIn.status, 200);
        const cookie = cookieFrom(signIn.headers);
        const next = await signIn.json();
        assert.strictEqual(next.redirect, true);

        let url = next.url;
        if (url.startsWith("/oauth/consent?")) {
            const approved = await postAuth(
                "/oauth2/consent",
                { accept: true, oauth_query: url.slice("/oauth/consent?".length) },
                cookie
            );
            assert.strictEqual(approved.status, 200);
            url = (await approved.json()).url;
        } else {
            assert.ok(consentGiven, `consent page expected, got ${url}`);
        }
        const redirect = new URL(url);
        assert.strictEqual(redirect.origin + redirect.pathname, redirectUri);
        assert.strictEqual(redirect.searchParams.get("state"), "state-1");
        assert.strictEqual(redirect.searchParams.get("iss"), `${baseUrl}/api/auth`);
        return redirect.searchParams.get("code") as string;
    }

    /**
     * Turn OAuth for MCP on or off, as saving the settings does
     * @param enabled New value of the setting
     * @returns {Promise<void>}
     */
    async function setOAuth(enabled: boolean) {
        await Settings.set("mcpOAuthEnabled", enabled);
        await reloadAuth();
    }

    t.before(async () => {
        fs.rmSync(dataDir, { recursive: true, force: true });
        await testDb.create();
        await Settings.set("apiEnabled", true);
        // Lets postAuth() set the client address, see the rate limit there
        await Settings.set("trustProxy", true);
        await reloadAuth();

        const created = await auth().api.createUser({
            body: {
                name: "admin",
                email: "admin@noreply.uptime-kuma.internal",
                password,
                role: "admin",
                data: { username },
            },
        });
        userID = created.user.id;
        apiKey = (await auth().api.createApiKey({ body: { name: "test key", userId: userID } })).key;

        const { default: mcpOAuthRouter } = await import("../../server/routers/mcp-oauth-router");
        const { default: mcpRouter } = await import("../../server/routers/mcp-router");
        const { createBetterAuthRouter } = await import("../../server/routers/better-auth-router");

        // The same order as server.js
        const app = express();
        app.use(express.json());
        app.use(mcpOAuthRouter);
        app.use(mcpRouter);
        app.use(await createBetterAuthRouter());

        httpServer = app.listen(0, "127.0.0.1");
        await new Promise((resolve) => httpServer.once("listening", resolve));
        baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
    });

    t.after(async () => {
        await new Promise((resolve) => {
            httpServer.close(() => resolve(null));
            httpServer.closeAllConnections();
        });
        await testDb.destroy();
    });

    await t.test("normalizeBaseURL() only accepts https, or http on a loopback host", () => {
        assert.strictEqual(normalizeBaseURL("https://kuma.example.com/"), "https://kuma.example.com");
        assert.strictEqual(normalizeBaseURL(" https://kuma.example.com "), "https://kuma.example.com");
        assert.strictEqual(normalizeBaseURL("http://localhost:3001"), "http://localhost:3001");
        assert.strictEqual(normalizeBaseURL("http://127.0.0.1:3001/"), "http://127.0.0.1:3001");
        assert.strictEqual(normalizeBaseURL("http://kuma.example.com"), null);
        assert.strictEqual(normalizeBaseURL("https://user:pass@kuma.example.com"), null);
        assert.strictEqual(normalizeBaseURL("https://kuma.example.com/?a=1"), null);
        assert.strictEqual(normalizeBaseURL(""), null);
        assert.strictEqual(normalizeBaseURL(null), null);
        assert.strictEqual(normalizeBaseURL("not a url"), null);
    });

    await t.test("off by default: no discovery, /mcp answers as before", async () => {
        assert.strictEqual(getMcpOAuthConfig(), null);

        for (const path of [
            "/.well-known/oauth-protected-resource/mcp",
            "/.well-known/oauth-authorization-server/api/auth",
            "/.well-known/openid-configuration/api/auth",
        ]) {
            assert.strictEqual((await request(path)).status, 404, path);
        }

        const response = await mcpToolsList();
        assert.strictEqual(response.status, 401);
        assert.strictEqual(response.headers.get("www-authenticate"), null);
        assert.deepStrictEqual(await response.json(), { ok: false, msg: "Missing API key" });
    });

    await t.test("stays off when enabled without a usable Primary Base URL", async () => {
        await Settings.set("primaryBaseURL", "http://kuma.example.com");
        await setOAuth(true);
        assert.strictEqual(getMcpOAuthConfig(), null);

        await Settings.set("primaryBaseURL", baseUrl);
        await reloadAuth();
        assert.strictEqual(getMcpOAuthConfig()?.resource, `${baseUrl}/mcp`);
    });

    await t.test("the migrated tables match what better-auth expects", async () => {
        const columns = await R.getAll(
            `SELECT m.name AS table_name, c.name AS column_name, c."notnull" AS not_null, c.dflt_value AS column_default
             FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table'`
        );
        const storedTables: { name: string; columns: object[] }[] = [];
        for (const column of columns) {
            let table = storedTables.find((candidate) => candidate.name === column.table_name);
            if (!table) {
                table = { name: column.table_name, columns: [] };
                storedTables.push(table);
            }
            table.columns.push({
                name: column.column_name,
                nullable: !column.not_null,
                hasDefault: column.column_default !== null,
            });
        }

        assert.deepStrictEqual(diffSchema(getExpectedSchema(auth().options), storedTables), []);
    });

    await t.test("discovery documents describe /mcp and its authorization server", async () => {
        const resource = await request("/.well-known/oauth-protected-resource/mcp");
        assert.strictEqual(resource.status, 200);
        assert.strictEqual(resource.headers.get("access-control-allow-origin"), "*");
        const resourceMetadata = await resource.json();
        assert.strictEqual(resourceMetadata.resource, `${baseUrl}/mcp`);
        assert.deepStrictEqual(resourceMetadata.authorization_servers, [`${baseUrl}/api/auth`]);

        const server = await request("/.well-known/oauth-authorization-server/api/auth");
        assert.strictEqual(server.status, 200);
        assert.strictEqual(server.headers.get("access-control-allow-origin"), "*");
        const metadata = await server.json();
        assert.strictEqual(metadata.issuer, `${baseUrl}/api/auth`);
        assert.strictEqual(metadata.authorization_endpoint, `${baseUrl}/api/auth/oauth2/authorize`);
        assert.strictEqual(metadata.token_endpoint, `${baseUrl}/api/auth/oauth2/token`);
        assert.strictEqual(metadata.registration_endpoint, `${baseUrl}/api/auth/oauth2/register`);
        assert.deepStrictEqual(metadata.code_challenge_methods_supported, ["S256"]);
        assert.strictEqual(metadata.client_id_metadata_document_supported, true);
        assert.ok(metadata.grant_types_supported.includes("refresh_token"));

        for (const path of [
            "/.well-known/openid-configuration/api/auth",
            "/api/auth/.well-known/openid-configuration",
        ]) {
            const openid = await request(path);
            assert.strictEqual(openid.status, 200, path);
            assert.strictEqual((await openid.json()).issuer, `${baseUrl}/api/auth`, path);
        }
    });

    await t.test("/mcp without a token answers 401 with the resource metadata challenge", async () => {
        const response = await mcpToolsList();

        assert.strictEqual(response.status, 401);
        assert.strictEqual(
            response.headers.get("www-authenticate"),
            `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp"`
        );
    });

    await t.test("a client registers itself (dynamic client registration)", async () => {
        const response = await request("/api/auth/oauth2/register", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                client_name: "Test MCP client",
                redirect_uris: [redirectUri],
                token_endpoint_auth_method: "none",
                application_type: "native",
                grant_types: ["authorization_code", "refresh_token"],
                response_types: ["code"],
            }),
        });

        assert.strictEqual(response.status, 201);
        const client = await response.json();
        assert.ok(client.client_id);
        assert.strictEqual(client.client_secret, undefined, "a public client has no secret");
        clientId = client.client_id;
    });

    await t.test("an authorization request without PKCE is refused", async () => {
        const query = new URLSearchParams({
            response_type: "code",
            client_id: clientId,
            redirect_uri: redirectUri,
            state: "state-1",
            resource: `${baseUrl}/mcp`,
        });
        const response = await navigate(`/api/auth/oauth2/authorize?${query}`);
        const location = new URL(response.location, baseUrl);

        assert.strictEqual(response.status, 302);
        assert.ok(location.searchParams.get("error"), location.toString());
        assert.strictEqual(location.searchParams.get("code"), null);
    });

    await t.test("code + PKCE: sign in, approve, exchange the code for audience-bound tokens", async () => {
        const { verifier, challenge } = pkce();
        const code = await signInAndApprove(challenge);

        const wrongVerifier = await postToken({
            grant_type: "authorization_code",
            code,
            redirect_uri: redirectUri,
            client_id: clientId,
            code_verifier: pkce().verifier,
            resource: `${baseUrl}/mcp`,
        });
        assert.strictEqual(wrongVerifier.status, 400, "a wrong verifier must not get a token");

        // A failed exchange burns the code, so start again
        const secondCode = await signInAndApprove(challenge, true);
        const response = await postToken({
            grant_type: "authorization_code",
            code: secondCode,
            redirect_uri: redirectUri,
            client_id: clientId,
            code_verifier: verifier,
            resource: `${baseUrl}/mcp`,
        });
        assert.strictEqual(response.status, 200);
        const tokens = await response.json();

        accessToken = tokens.access_token;
        refreshToken = tokens.refresh_token;
        assert.ok(refreshToken, "offline_access gives a refresh token");

        const claims = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString());
        assert.ok(claims.aud.includes(`${baseUrl}/mcp`), "the token is bound to /mcp");
        assert.strictEqual(claims.iss, `${baseUrl}/api/auth`);
        assert.strictEqual(claims.azp, clientId);
        assert.strictEqual(claims.sub, userID);
    });

    await t.test("/mcp accepts the OAuth access token", async () => {
        const response = await mcpToolsList(`Bearer ${accessToken}`);
        const text = await response.text();

        assert.strictEqual(response.status, 200, text);
        assert.match(text, /get_monitors/);
    });

    await t.test("/mcp still accepts an API key while OAuth is on", async () => {
        const response = await mcpToolsList(`Bearer ${apiKey}`);
        assert.strictEqual(response.status, 200);

        const invalid = await mcpToolsList("Bearer uk1_invalid");
        assert.strictEqual(invalid.status, 401);
        assert.deepStrictEqual(await invalid.json(), { ok: false, msg: "Invalid API key" });
    });

    await t.test("/mcp rejects a tampered or expired access token", async () => {
        const [header, payload, signature] = accessToken.split(".");
        const tampered = JSON.parse(Buffer.from(payload, "base64url").toString());
        tampered.sub = "someone-else";
        const tamperedToken = [header, Buffer.from(JSON.stringify(tampered)).toString("base64url"), signature].join(
            "."
        );
        assert.strictEqual((await mcpToolsList(`Bearer ${tamperedToken}`)).status, 401);

        // Sign an expired token with the server's own key, everything else valid
        const key = await R.getRow("SELECT * FROM better_auth_jwks LIMIT 1");
        const privateJwk = JSON.parse(
            await symmetricDecrypt({ key: getAuthSecret(), data: JSON.parse(key.privateKey) })
        );
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
        const now = Math.floor(Date.now() / 1000);
        const expired = await new SignJWT({ ...claims, iat: now - 7200, exp: now - 3600 })
            .setProtectedHeader({ alg: key.alg || "EdDSA", kid: key.id, typ: "at+jwt" })
            .sign(await importJWK(privateJwk, key.alg || "EdDSA"));

        const response = await mcpToolsList(`Bearer ${expired}`);
        assert.strictEqual(response.status, 401);
        assert.match(response.headers.get("www-authenticate") as string, /invalid_token/);
    });

    await t.test("a refresh token gets a new access token and is rotated", async () => {
        const response = await postToken({
            grant_type: "refresh_token",
            refresh_token: refreshToken,
            client_id: clientId,
            resource: `${baseUrl}/mcp`,
        });
        assert.strictEqual(response.status, 200);
        const tokens = await response.json();
        assert.notStrictEqual(tokens.refresh_token, refreshToken);

        const reused = await postToken({
            grant_type: "refresh_token",
            refresh_token: refreshToken,
            client_id: clientId,
            resource: `${baseUrl}/mcp`,
        });
        assert.strictEqual(reused.status, 400, "a rotated refresh token is not accepted again");

        accessToken = tokens.access_token;
        refreshToken = tokens.refresh_token;
    });

    await t.test("the settings page lists the authorized client", async () => {
        const clients = await listAuthorizedClients(userID);

        assert.strictEqual(clients.length, 1);
        assert.strictEqual(clients[0].clientId, clientId);
        assert.strictEqual(clients[0].name, "Test MCP client");
        assert.strictEqual(clients[0].registration, "dynamic");
        assert.deepStrictEqual(clients[0].redirectHosts, ["127.0.0.1:8976"]);
        assert.deepStrictEqual(clients[0].scopes.sort(), ["offline_access", "openid", "profile"]);
    });

    await t.test("revoking the client rejects its access token at once and its refresh token", async () => {
        assert.strictEqual(await revokeClient(userID, clientId), true);

        const response = await mcpToolsList(`Bearer ${accessToken}`);
        assert.strictEqual(response.status, 401);
        assert.match(response.headers.get("www-authenticate") as string, /error="invalid_token"/);
        assert.match(response.headers.get("www-authenticate") as string, /resource_metadata=/);

        const refresh = await postToken({
            grant_type: "refresh_token",
            refresh_token: refreshToken,
            client_id: clientId,
            resource: `${baseUrl}/mcp`,
        });
        assert.strictEqual(refresh.status, 400);
        assert.deepStrictEqual(await listAuthorizedClients(userID), []);
    });

    await t.test("denying consent sends the client access_denied", async () => {
        const loginLocation = await authorize(pkce().challenge);
        const signIn = await postAuth("/sign-in/username", {
            username,
            password,
            oauth_query: loginLocation.slice("/oauth/login?".length),
        });
        const consent = await signIn.json();

        const denied = await postAuth(
            "/oauth2/consent",
            { accept: false, oauth_query: consent.url.slice("/oauth/consent?".length) },
            cookieFrom(signIn.headers)
        );
        const redirect = new URL((await denied.json()).url);

        assert.strictEqual(redirect.searchParams.get("error"), "access_denied");
        assert.strictEqual(redirect.searchParams.get("code"), null);
    });

    await t.test("with 2FA, the code comes after the TOTP check", async () => {
        // Sign in without OAuth to enable 2FA
        const signIn = await auth().api.signInUsername({ body: { username, password }, returnHeaders: true });
        const headers = new Headers({ cookie: cookieFrom(signIn.headers) });
        await auth().api.enableTwoFactor({ body: { password, issuer: "Uptime Kuma" }, headers });
        const row = await R.getRow("SELECT secret FROM better_auth_twofactor WHERE userId = ?", [userID]);
        const totpSecret = await symmetricDecrypt({ key: getAuthSecret(), data: row.secret });
        await auth().api.verifyTOTP({ body: { code: await createOTP(totpSecret).totp() }, headers });

        const { verifier, challenge } = pkce();
        const loginLocation = await authorize(challenge);
        const oauthQuery = loginLocation.slice("/oauth/login?".length);

        const passwordStep = await postAuth("/sign-in/username", { username, password, oauth_query: oauthQuery });
        const passwordBody = await passwordStep.json();
        assert.strictEqual(passwordBody.twoFactorRedirect, true, JSON.stringify(passwordBody));

        // The login page sends the same oauth_query with the TOTP code
        const totpStep = await postAuth(
            "/two-factor/verify-totp",
            { code: await createOTP(totpSecret).totp(), oauth_query: oauthQuery },
            cookieFrom(passwordStep.headers)
        );
        assert.strictEqual(totpStep.status, 200);
        const consent = await totpStep.json();
        assert.ok(consent.url.startsWith("/oauth/consent?"), consent.url);

        const approved = await postAuth(
            "/oauth2/consent",
            { accept: true, oauth_query: consent.url.slice("/oauth/consent?".length) },
            cookieFrom(totpStep.headers)
        );
        const code = new URL((await approved.json()).url).searchParams.get("code") as string;
        const tokens = await (
            await postToken({
                grant_type: "authorization_code",
                code,
                redirect_uri: redirectUri,
                client_id: clientId,
                code_verifier: verifier,
                resource: `${baseUrl}/mcp`,
            })
        ).json();

        assert.strictEqual((await mcpToolsList(`Bearer ${tokens.access_token}`)).status, 200);
        accessToken = tokens.access_token;
    });

    await t.test("turning OAuth off removes discovery and stops accepting access tokens", async () => {
        await setOAuth(false);
        assert.strictEqual(getMcpOAuthConfig(), null);

        assert.strictEqual((await request("/.well-known/oauth-protected-resource/mcp")).status, 404);
        assert.strictEqual((await request("/.well-known/oauth-authorization-server/api/auth")).status, 404);

        const response = await mcpToolsList(`Bearer ${accessToken}`);
        assert.strictEqual(response.status, 401);
        assert.deepStrictEqual(await response.json(), { ok: false, msg: "Invalid API key" });

        // API keys are not affected
        assert.strictEqual((await mcpToolsList(`Bearer ${apiKey}`)).status, 200);
    });
});
