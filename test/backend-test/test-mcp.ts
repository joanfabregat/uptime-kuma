import { test } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { R } from "redbean-node";
import { auth } from "../../server/better-auth";
import { Settings } from "../../server/settings";
import * as checkVersion from "../../server/check-version";
import { DOWN, UP } from "../../src/util";
// @ts-ignore JavaScript module without types
import { UptimeCalculator } from "../../server/uptime-calculator";

// @ts-ignore
import TestDB from "../mock-testdb";

test("MCP", async (t) => {
    const testDb = new TestDB("./data/test-mcp");
    const userID = "mcp-test-user";
    let apiKey = "";
    let baseUrl = "";
    let httpServer: Server;

    /**
     * Send one JSON-RPC message to the MCP endpoint and parse the answer
     * @param {object} body JSON-RPC message
     * @param {object} headers Extra headers
     * @returns {Promise<object>} Status code and parsed JSON-RPC response
     */
    async function mcpRequest(body: object, headers: object = {}) {
        const response = await fetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                ...headers,
            },
            body: JSON.stringify(body),
        });
        const text = await response.text();
        const data = text
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .pop();

        return {
            status: response.status,
            body: data ? JSON.parse(data) : null,
            text,
        };
    }

    /**
     * Call one tool with the test API key
     * @param {string} name Tool name
     * @param {object} args Tool arguments
     * @returns {Promise<object>} Tool result: `isError`, the text and its parsed JSON when it is JSON
     */
    async function callTool(name: string, args: object = {}) {
        const result = await mcpRequest(
            {
                jsonrpc: "2.0",
                id: 10,
                method: "tools/call",
                params: { name, arguments: args },
            },
            { authorization: `Bearer ${apiKey}` }
        );

        assert.strictEqual(result.status, 200);
        const text = result.body.result.content[0].text;
        let json = null;
        try {
            json = JSON.parse(text);
        } catch {
            // An error result is plain text
        }

        return {
            isError: result.body.result.isError === true,
            text,
            json,
        };
    }

    /**
     * Store a monitor for one test
     * @param {object} fields Bean fields
     * @returns {Promise<object>} Stored monitor bean
     */
    async function storeMonitor(fields: Record<string, unknown>) {
        const monitor = R.dispense("monitor");
        monitor.type = "http";
        monitor.interval = 60;
        monitor.active = 1;
        Object.assign(monitor, fields);
        await R.store(monitor);
        return monitor;
    }

    t.before(async () => {
        try {
            fs.rmSync("./data/test-mcp", { recursive: true, force: true });
        } catch {
            console.warn("Unable to remove the old test database, reusing it.");
        }

        await testDb.create();
        await auth(true);
        await R.knex("better_auth_apikey").del();
        await R.knex("better_auth_user").del();
        await R.knex("better_auth_user").insert({
            id: userID,
            name: "admin",
            email: "admin@noreply.uptime-kuma.internal",
            emailVerified: 1,
            username: "admin",
            displayUsername: "admin",
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        const created = await auth().api.createApiKey({
            body: {
                name: "test key",
                userId: userID,
            },
        });

        apiKey = created.key;

        const { default: mcpRouter } = await import("../../server/routers/mcp-router");
        const app = express();
        app.use(express.json());
        app.use(mcpRouter);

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

    await t.test("POST /mcp rejects a request without an API key", async () => {
        await Settings.set("apiEnabled", true);

        const result = await mcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });

        assert.strictEqual(result.status, 401);
    });

    await t.test("POST /mcp rejects a request when the API is disabled", async () => {
        await Settings.set("apiEnabled", false);

        const result = await mcpRequest(
            { jsonrpc: "2.0", id: 1, method: "tools/list" },
            { authorization: `Bearer ${apiKey}` }
        );

        assert.strictEqual(result.status, 403);

        await Settings.set("apiEnabled", true);
    });

    await t.test("tools/list exposes every documented API reading", async () => {
        const result = await mcpRequest(
            { jsonrpc: "2.0", id: 1, method: "tools/list" },
            { authorization: `Bearer ${apiKey}` }
        );

        assert.strictEqual(result.status, 200);
        assert.deepStrictEqual(result.body.result.tools.map((tool: { name: string }) => tool.name).sort(), [
            "get_info",
            "get_monitor",
            "get_monitor_certificate",
            "get_monitor_heartbeats",
            "get_monitor_uptime",
            "get_monitors",
        ]);

        for (const tool of result.body.result.tools) {
            assert.strictEqual(tool.annotations.readOnlyHint, true, `${tool.name} is read-only`);
            assert.strictEqual(tool.inputSchema.type, "object");
        }
    });

    await t.test("tools/list derives the input schema from the route parameters", async () => {
        const result = await mcpRequest(
            { jsonrpc: "2.0", id: 1, method: "tools/list" },
            { authorization: `Bearer ${apiKey}` }
        );
        const tools = Object.fromEntries(result.body.result.tools.map((tool: { name: string }) => [tool.name, tool]));

        assert.deepStrictEqual(tools.get_info.inputSchema.properties ?? {}, {});

        const heartbeats = tools.get_monitor_heartbeats.inputSchema;
        assert.deepStrictEqual(Object.keys(heartbeats.properties).sort(), ["hours", "id", "important", "limit"]);
        assert.deepStrictEqual(heartbeats.required, ["id"]);
        assert.strictEqual(heartbeats.properties.id.type, "integer");
        assert.strictEqual(heartbeats.properties.id.description, "Monitor id");
        assert.strictEqual(heartbeats.properties.limit.maximum, 100);
        assert.strictEqual(heartbeats.properties.hours.maximum, 720);
        assert.strictEqual(heartbeats.properties.important.type, "boolean");

        assert.deepStrictEqual(tools.get_monitor_uptime.inputSchema.properties.period.enum, ["24h", "7d", "30d", "1y"]);
    });

    await t.test("tools/call rejects arguments that do not match the input schema", async () => {
        const missing = await callTool("get_monitor", {});
        const negative = await callTool("get_monitor", { id: -1 });
        const tooMany = await callTool("get_monitor_heartbeats", { id: 1, limit: 1000 });
        const badPeriod = await callTool("get_monitor_uptime", { id: 1, period: "5y" });

        for (const result of [missing, negative, tooMany, badPeriod]) {
            assert.strictEqual(result.isError, true);
            assert.match(result.text, /validation/i);
        }
    });

    await t.test("tools/call answers an unknown monitor id with a tool error", async () => {
        for (const name of ["get_monitor", "get_monitor_heartbeats", "get_monitor_uptime", "get_monitor_certificate"]) {
            const result = await callTool(name, { id: 999999 });

            assert.strictEqual(result.isError, true, name);
            assert.strictEqual(result.text, "Monitor not found");
        }
    });

    await t.test("tools/call get_info returns the server information", async () => {
        const result = await mcpRequest(
            {
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name: "get_info", arguments: {} },
            },
            { authorization: `Bearer ${apiKey}` }
        );

        assert.strictEqual(result.status, 200);
        const info = JSON.parse(result.body.result.content[0].text).info;
        assert.strictEqual(info.version, checkVersion.version);
        assert.ok(info.serverTimezone);
    });

    await t.test("tools/call get_monitors returns the compact monitor list", async () => {
        const monitor = R.dispense("monitor");
        monitor.name = "mcp-monitor";
        monitor.type = "http";
        monitor.url = "https://example.com";
        monitor.interval = 60;
        monitor.active = 1;
        await R.store(monitor);

        try {
            const result = await mcpRequest(
                {
                    jsonrpc: "2.0",
                    id: 3,
                    method: "tools/call",
                    params: { name: "get_monitors", arguments: {} },
                },
                { authorization: `Bearer ${apiKey}` }
            );

            assert.strictEqual(result.status, 200);
            const monitors = JSON.parse(result.body.result.content[0].text).monitors;
            const entry = monitors.find((item: { id: number }) => item.id === monitor.id);

            assert.strictEqual(entry.name, "mcp-monitor");
            assert.strictEqual(entry.active, true);
            assert.deepStrictEqual(entry.tags, []);
            assert.strictEqual("url" in entry, false);
        } finally {
            await R.trash(monitor);
        }
    });
    await t.test("tools/call get_monitor returns one monitor without secrets", async () => {
        const monitor = await storeMonitor({
            name: "mcp-detail",
            description: "Public website",
            url: "https://user:secret@example.com/health?token=abc#top",
            basic_auth_user: "user",
            basic_auth_pass: "secret",
            headers: '{"Authorization": "Bearer abc"}',
            maxretries: 2,
            retryInterval: 30,
        });
        const beat = R.dispense("heartbeat");
        beat.monitor_id = monitor.id;
        beat.status = UP;
        beat.msg = "200 - OK";
        beat.ping = 42;
        beat.important = 1;
        beat.time = "2026-01-01 00:00:00.000";
        await R.store(beat);

        try {
            const result = await callTool("get_monitor", { id: monitor.id });
            const entry = result.json.monitor;

            assert.strictEqual(result.isError, false);
            assert.strictEqual(entry.id, monitor.id);
            assert.strictEqual(entry.name, "mcp-detail");
            assert.strictEqual(entry.description, "Public website");
            assert.strictEqual(entry.active, true);
            assert.strictEqual(entry.interval, 60);
            assert.strictEqual(entry.maxretries, 2);
            assert.strictEqual(entry.retryInterval, 30);
            assert.strictEqual(entry.underMaintenance, false);
            assert.deepStrictEqual(entry.target, { url: "https://example.com/health", hostname: null, port: null });
            assert.strictEqual(entry.latestHeartbeat.statusName, "up");
            assert.strictEqual(entry.latestHeartbeat.ping, 42);
            assert.strictEqual(entry.latestHeartbeat.msg, "200 - OK");

            // No credential reaches the tool result, wherever it is stored
            assert.doesNotMatch(result.text, /secret|token=abc|Bearer abc/);
        } finally {
            await R.trash(monitor);
        }
    });

    await t.test("tools/call get_monitor_heartbeats returns recent heartbeats, newest first", async () => {
        const monitor = await storeMonitor({ name: "mcp-heartbeats" });
        const now = Date.now();
        const beats: [number, number, number][] = [
            // [status, important, minutes ago]
            [UP, 1, 600],
            [UP, 0, 120],
            [DOWN, 1, 30],
            [UP, 1, 5],
        ];

        for (const [status, important, minutesAgo] of beats) {
            const beat = R.dispense("heartbeat");
            beat.monitor_id = monitor.id;
            beat.status = status;
            beat.important = important;
            beat.msg = status === UP ? "OK" : "timeout";
            beat.ping = status === UP ? 10 : null;
            beat.time = new Date(now - minutesAgo * 60 * 1000).toISOString().replace("T", " ").replace("Z", "");
            await R.store(beat);
        }

        try {
            const all = (await callTool("get_monitor_heartbeats", { id: monitor.id })).json.heartbeats;
            assert.deepStrictEqual(
                all.map((beat: { statusName: string }) => beat.statusName),
                ["up", "down", "up", "up"]
            );
            assert.strictEqual(all[1].msg, "timeout");
            assert.strictEqual(all[1].important, true);
            assert.strictEqual("response" in all[0], false);

            const limited = (await callTool("get_monitor_heartbeats", { id: monitor.id, limit: 2 })).json.heartbeats;
            assert.strictEqual(limited.length, 2);

            const lastHours = (await callTool("get_monitor_heartbeats", { id: monitor.id, hours: 3 })).json.heartbeats;
            assert.strictEqual(lastHours.length, 3);

            const changes = (await callTool("get_monitor_heartbeats", { id: monitor.id, important: true })).json
                .heartbeats;
            assert.strictEqual(changes.length, 3);
            assert.ok(changes.every((beat: { important: boolean }) => beat.important));
        } finally {
            await R.trash(monitor);
        }
    });

    await t.test("tools/call get_monitor_uptime returns the uptime ratio and average response time", async () => {
        const monitor = await storeMonitor({ name: "mcp-uptime" });

        try {
            const calculator = await UptimeCalculator.getUptimeCalculator(monitor.id);
            await calculator.update(UP, 100);
            await calculator.update(UP, 200);
            await calculator.update(DOWN);

            const day = (await callTool("get_monitor_uptime", { id: monitor.id })).json.uptime;
            assert.strictEqual(day.period, "24h");
            assert.ok(Math.abs(day.uptime - 2 / 3) < 0.0001, `uptime ${day.uptime}`);
            assert.strictEqual(day.avgResponseTime, 150);

            const year = (await callTool("get_monitor_uptime", { id: monitor.id, period: "1y" })).json.uptime;
            assert.strictEqual(year.period, "1y");
            assert.ok(Math.abs(year.uptime - 2 / 3) < 0.0001, `uptime ${year.uptime}`);
        } finally {
            await UptimeCalculator.remove(monitor.id);
            await R.trash(monitor);
        }
    });

    await t.test("tools/call get_monitor_certificate returns the stored chain, or null", async () => {
        const monitor = await storeMonitor({ name: "mcp-certificate", url: "https://example.com" });
        const validTo = new Date(Date.now() + 10.5 * 24 * 60 * 60 * 1000);

        try {
            const none = await callTool("get_monitor_certificate", { id: monitor.id });
            assert.strictEqual(none.isError, false);
            assert.strictEqual(none.json.certificate, null);

            const tlsInfo = R.dispense("monitor_tls_info");
            tlsInfo.monitor_id = monitor.id;
            tlsInfo.info_json = JSON.stringify({
                valid: true,
                hostnameMatchMonitorUrl: true,
                certInfo: {
                    subject: { CN: "example.com" },
                    issuer: { CN: "Test CA" },
                    valid_from: "Jan  1 00:00:00 2026 GMT",
                    valid_to: validTo.toUTCString(),
                    validFor: ["example.com"],
                    serialNumber: "01",
                    fingerprint256: "AA:BB",
                    certType: "server",
                    // Stored by Node.js, must not reach the tool result
                    raw: { type: "Buffer", data: [1, 2, 3] },
                    pubkey: { type: "Buffer", data: [4, 5, 6] },
                    issuerCertificate: {
                        subject: { CN: "Test CA" },
                        issuer: { CN: "Test CA" },
                        valid_from: "Jan  1 00:00:00 2020 GMT",
                        valid_to: "Jan  1 00:00:00 2040 GMT",
                        certType: "root CA",
                        issuerCertificate: null,
                    },
                },
            });
            await R.store(tlsInfo);

            const result = await callTool("get_monitor_certificate", { id: monitor.id });
            const certificate = result.json.certificate;

            assert.strictEqual(certificate.valid, true);
            assert.strictEqual(certificate.hostnameMatchMonitorUrl, true);
            assert.strictEqual(certificate.daysRemaining, 10);
            assert.strictEqual(certificate.chain.length, 2);
            assert.deepStrictEqual(certificate.chain[0].subject, { CN: "example.com" });
            assert.strictEqual(certificate.chain[0].validFrom, "2026-01-01T00:00:00.000Z");
            assert.deepStrictEqual(certificate.chain[0].validFor, ["example.com"]);
            assert.strictEqual(certificate.chain[1].certType, "root CA");
            assert.strictEqual("raw" in certificate.chain[0], false);
            assert.strictEqual("pubkey" in certificate.chain[0], false);
        } finally {
            await R.trash(monitor);
        }
    });
});
