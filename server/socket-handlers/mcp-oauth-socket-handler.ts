import type { Socket } from "socket.io";
import { log } from "../../src/util";
import { checkLogin, getMcpOAuthConfig } from "../better-auth";
import { listAuthorizedClients, revokeClient } from "../mcp-oauth";

type Callback = (result: Record<string, unknown>) => void;

/**
 * Handlers for the MCP clients a user has authorized through OAuth
 * @param socket Socket.io instance
 * @returns {void}
 */
export function mcpOAuthSocketHandler(socket: Socket) {
    socket.on("getMcpOAuthClients", async (callback: Callback) => {
        try {
            checkLogin(socket);
            // @ts-ignore Set at login
            const userID: string = socket.userID;

            callback({
                ok: true,
                active: !!getMcpOAuthConfig(),
                clients: await listAuthorizedClients(userID),
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as Error).message,
            });
        }
    });

    socket.on("revokeMcpOAuthClient", async (clientId: unknown, callback: Callback) => {
        try {
            checkLogin(socket);
            // @ts-ignore Set at login
            const userID: string = socket.userID;

            if (typeof clientId !== "string" || !clientId) {
                throw new Error("Invalid client id");
            }

            const revoked = await revokeClient(userID, clientId);
            log.info("mcp-oauth", `Revoked MCP client ${clientId}, consent found: ${revoked}`);

            callback({
                ok: true,
                msg: "mcpOAuthClientRevoked",
                msgi18n: true,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as Error).message,
            });
        }
    });
}
