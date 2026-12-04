<template>
    <div class="oauth-page">
        <div class="consent">
            <div class="heading">
                <object width="64" height="64" data="/icon.svg" />
                <div class="product">Uptime Kuma</div>
            </div>

            <div v-if="error" class="alert alert-danger mt-4" role="alert">
                {{ error }}
            </div>

            <template v-else-if="client">
                <h1 class="client-name mt-4">{{ client.client_name || clientId }}</h1>
                <p>{{ $t("mcpOAuthConsentMsg") }}</p>

                <dl class="details">
                    <template v-if="clientIdURL">
                        <dt>{{ $t("mcpOAuthClientId") }}</dt>
                        <dd>{{ clientIdURL }}</dd>
                    </template>
                    <template v-else>
                        <dt>{{ $t("mcpOAuthRegistration") }}</dt>
                        <dd>{{ $t("mcpOAuthSelfRegistered") }}</dd>
                    </template>

                    <template v-if="clientURI">
                        <dt>{{ $t("mcpOAuthWebsite") }}</dt>
                        <dd>
                            <a :href="clientURI" target="_blank" rel="noopener noreferrer">{{ clientURI }}</a>
                        </dd>
                    </template>

                    <dt>{{ $t("mcpOAuthRedirectHost") }}</dt>
                    <dd>{{ redirectHost }}</dd>

                    <dt>{{ $t("mcpOAuthAccess") }}</dt>
                    <dd>
                        <ul class="mb-0 ps-3">
                            <li>{{ $t("mcpOAuthAccessRead") }}</li>
                            <li v-if="scopes.includes('offline_access')">{{ $t("mcpOAuthAccessOffline") }}</li>
                        </ul>
                    </dd>
                </dl>

                <div class="d-flex gap-2 mt-4">
                    <button
                        class="btn btn-secondary flex-fill"
                        type="button"
                        :disabled="processing"
                        @click="answer(false)"
                    >
                        {{ $t("Deny") }}
                    </button>
                    <button
                        class="btn btn-primary flex-fill"
                        type="button"
                        :disabled="processing"
                        @click="answer(true)"
                    >
                        {{ $t("Allow") }}
                    </button>
                </div>
            </template>
        </div>
    </div>
</template>

<script>
import { authClient } from "../auth-client";

/**
 * A URL that may be shown as a link: http or https only, the client chose it
 * @param {string|undefined} value URL
 * @returns {string|null} The URL, or null
 */
function httpURL(value) {
    try {
        const url = new URL(value);
        return ["http:", "https:"].includes(url.protocol) ? url.toString() : null;
    } catch {
        return null;
    }
}

export default {
    data() {
        const query = new URLSearchParams(window.location.search);
        return {
            clientId: query.get("client_id") || "",
            redirectURI: query.get("redirect_uri") || "",
            scopes: (query.get("scope") || "").split(" ").filter(Boolean),
            client: null,
            error: null,
            processing: false,
        };
    },

    computed: {
        /**
         * A client identified by its metadata document has an https URL as its id: the domain vouches for it
         * @returns {string|null} The client id when it is a URL
         */
        clientIdURL() {
            return this.clientId.startsWith("https://") ? httpURL(this.clientId) : null;
        },

        clientURI() {
            return httpURL(this.client?.client_uri);
        },

        redirectHost() {
            try {
                const url = new URL(this.redirectURI);
                return url.host || url.protocol;
            } catch {
                return this.redirectURI;
            }
        },
    },

    async mounted() {
        document.title = "Uptime Kuma - " + this.$t("mcpOAuthConsentTitle");

        if (!this.clientId) {
            this.error = this.$t("mcpOAuthInvalidRequest");
            return;
        }

        const { data, error } = await authClient.$fetch("/oauth2/public-client", {
            method: "GET",
            query: { client_id: this.clientId },
        });
        if (error) {
            this.error = error.status === 401 ? this.$t("mcpOAuthSessionExpired") : error.message || error.statusText;
            return;
        }
        this.client = data;
    },

    methods: {
        /**
         * Allow or deny the client. The server answers with the client's redirect URI,
         * carrying the code or access_denied.
         * @param {boolean} accept True to allow
         * @returns {Promise<void>}
         */
        async answer(accept) {
            this.processing = true;
            // oauthProviderClient() adds the signed request from the page URL
            const { data, error } = await authClient.$fetch("/oauth2/consent", {
                method: "POST",
                body: { accept },
            });

            if (error || !data?.url) {
                this.error = error?.message || error?.statusText || this.$t("mcpOAuthInvalidRequest");
                this.processing = false;
                return;
            }

            window.location.href = data.url;
        },
    },
};
</script>

<style lang="scss" scoped>
.oauth-page {
    padding-top: 60px;
    padding-bottom: 40px;
}

.consent {
    max-width: 420px;
    padding: 15px;
    margin: auto;
}

.heading {
    text-align: center;

    .product {
        font-size: 28px;
        font-weight: bold;
        margin-top: 5px;
    }
}

.client-name {
    font-size: 22px;
    font-weight: bold;
    word-break: break-word;
}

.details {
    dt {
        font-size: 13px;
        opacity: 0.7;
        margin-top: 12px;
    }

    dd {
        margin-bottom: 0;
        overflow-wrap: anywhere;
    }
}
</style>
