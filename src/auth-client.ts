import { createAuthClient } from "better-auth/vue";
import { twoFactorClient, usernameClient } from "better-auth/client/plugins";
import { apiKeyClient } from "@better-auth/api-key/client";
import { oauthProviderClient } from "@better-auth/oauth-provider/client";
import { reconnectSocket } from "./mixins/socket";

export const baseURL =
    process.env.NODE_ENV === "development" || localStorage.dev === "dev"
        ? location.protocol + "//" + location.hostname + ":3001"
        : "";

export const authClient = createAuthClient({
    baseURL,
    // oauthProviderClient() adds the signed authorization request of the /oauth/* pages to the sign-in,
    // 2FA and consent requests; on other pages it does nothing
    plugins: [usernameClient(), twoFactorClient(), apiKeyClient(), oauthProviderClient()],
});

/**
 * During an OAuth sign-in, the server answers with where the browser goes next:
 * the consent page, or the MCP client's redirect URI
 * @param data Response of the sign-in or 2FA request
 * @returns True when the browser is being sent there
 */
function followOAuthRedirect(data: unknown): boolean {
    if (data && typeof data === "object" && "redirect" in data && data.redirect && "url" in data) {
        window.location.href = String(data.url);
        return true;
    }
    return false;
}
/**
 * @returns Check if the user is logged in
 */
export async function isLoggedIn() {
    const session = await authClient.getSession();
    return session.data !== null;
}

/**
 * @param username Username
 * @param password Password
 * @param remember Remember Me
 * @returns "twoFactorRequired", "oauthRedirect" while the browser leaves for the OAuth flow, or nothing
 */
export async function login(username: string, password: string, remember: boolean = true) {
    const { data, error } = await authClient.signIn.username({
        username,
        password,
        rememberMe: remember,
    });

    if (error) {
        throw new Error(error.message);
    }

    if ("twoFactorRedirect" in data) {
        return "twoFactorRequired";
    }

    if (followOAuthRedirect(data)) {
        return "oauthRedirect";
    }

    reconnectSocket();
}

/**
 * @param token Token
 * @returns "oauthRedirect" while the browser leaves for the OAuth flow, or nothing
 */
export async function verifyTotp(token: string) {
    const { data, error } = await authClient.twoFactor.verifyTotp({
        code: token,
    });

    if (error) {
        throw new Error(error.message);
    }

    if (followOAuthRedirect(data)) {
        return "oauthRedirect";
    }

    reconnectSocket();
}

/**
 * @param onSuccess
 */
export async function logout(onSuccess = () => {}) {
    await authClient.signOut({
        fetchOptions: {
            onSuccess,
        },
    });
}
