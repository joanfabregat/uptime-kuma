/*
 * Tables of the better-auth plugins behind OAuth for MCP:
 * - jwt (better-auth/plugins): signing keys of the access tokens
 * - @better-auth/oauth-provider, through @better-auth/mcp: clients, resources, tokens, consents
 * - @better-auth/cimd stores its clients in the oauth client table, it has no table of its own
 *
 * Columns follow `getExpectedSchema()` of better-auth 1.7 for these plugins: `string[]` and `json`
 * fields are stored as text (the Kysely adapter serializes them), `date` as timestamp.
 * Table names are lower case with the better_auth_ prefix, like the other better-auth tables (#8205).
 */
exports.up = async function (knex) {
    await knex.schema.createTable("better_auth_jwks", (t) => {
        t.string("id").primary();
        t.text("publicKey").notNullable();
        t.text("privateKey").notNullable();
        t.timestamp("createdAt").notNullable();
        t.timestamp("expiresAt");
        t.string("alg");
        t.string("crv");
    });

    await knex.schema.createTable("better_auth_oauth_client", (t) => {
        t.string("id").primary();
        t.string("clientId").notNullable().unique();
        t.text("clientSecret");
        t.string("clientDiscoveryId");
        t.boolean("disabled").defaultTo(false);
        t.boolean("skipConsent");
        t.boolean("enableEndSession");
        t.string("subjectType");
        t.text("scopes");
        t.text("clientCredentialsScopes");
        t.string("userId").index().references("id").inTable("better_auth_user").onDelete("CASCADE").onUpdate("CASCADE");
        t.timestamp("createdAt");
        t.timestamp("updatedAt");
        t.text("name");
        t.text("uri");
        t.text("icon");
        t.text("contacts");
        t.text("tos");
        t.text("policy");
        t.string("softwareId");
        t.string("softwareVersion");
        t.text("softwareStatement");
        t.text("redirectUris").notNullable();
        t.text("postLogoutRedirectUris");
        t.text("backchannelLogoutUri");
        t.boolean("backchannelLogoutSessionRequired");
        t.string("tokenEndpointAuthMethod");
        t.string("applicationType");
        t.text("jwks");
        t.text("jwksUri");
        t.text("grantTypes");
        t.text("responseTypes");
        t.boolean("requirePKCE");
        t.boolean("dpopBoundAccessTokens").defaultTo(false);
        t.string("referenceId");
        t.text("metadata");
    });

    await knex.schema.createTable("better_auth_oauth_resource", (t) => {
        t.string("id").primary();
        t.string("identifier").notNullable().unique();
        t.text("name").notNullable();
        t.integer("accessTokenTtl");
        t.integer("refreshTokenTtl");
        t.string("signingAlgorithm");
        t.string("signingKeyId");
        t.text("allowedScopes");
        t.text("customClaims");
        t.boolean("dpopBoundAccessTokensRequired").defaultTo(false);
        t.boolean("disabled").defaultTo(false);
        t.timestamp("createdAt");
        t.timestamp("updatedAt");
        t.integer("policyVersion").defaultTo(1);
        t.text("metadata");
    });

    await knex.schema.createTable("better_auth_oauth_client_resource", (t) => {
        t.string("id").primary();
        t.string("clientId")
            .notNullable()
            .index()
            .references("clientId")
            .inTable("better_auth_oauth_client")
            .onDelete("CASCADE")
            .onUpdate("CASCADE");
        t.string("resourceId")
            .notNullable()
            .index()
            .references("identifier")
            .inTable("better_auth_oauth_resource")
            .onDelete("CASCADE")
            .onUpdate("CASCADE");
        t.text("metadata");
        t.timestamp("createdAt");
        t.unique(["clientId", "resourceId"]);
    });

    await knex.schema.createTable("better_auth_oauth_refresh_token", (t) => {
        t.string("id").primary();
        t.string("token").notNullable().unique();
        t.string("clientId")
            .notNullable()
            .index()
            .references("clientId")
            .inTable("better_auth_oauth_client")
            .onDelete("CASCADE")
            .onUpdate("CASCADE");
        t.string("sessionId")
            .index()
            .references("id")
            .inTable("better_auth_session")
            .onDelete("SET NULL")
            .onUpdate("CASCADE");
        t.string("userId")
            .notNullable()
            .index()
            .references("id")
            .inTable("better_auth_user")
            .onDelete("CASCADE")
            .onUpdate("CASCADE");
        t.string("referenceId");
        t.string("authorizationCodeId").index();
        t.text("resources");
        t.text("requestedUserInfoClaims");
        t.timestamp("expiresAt");
        t.timestamp("createdAt");
        t.timestamp("revoked");
        t.timestamp("rotatedAt");
        t.text("rotationReplayResponse");
        t.timestamp("rotationReplayExpiresAt");
        t.timestamp("authTime");
        t.text("confirmation");
        t.text("scopes").notNullable();
    });

    await knex.schema.createTable("better_auth_oauth_access_token", (t) => {
        t.string("id").primary();
        t.string("token").unique();
        t.string("clientId")
            .notNullable()
            .index()
            .references("clientId")
            .inTable("better_auth_oauth_client")
            .onDelete("CASCADE")
            .onUpdate("CASCADE");
        t.string("sessionId")
            .index()
            .references("id")
            .inTable("better_auth_session")
            .onDelete("SET NULL")
            .onUpdate("CASCADE");
        t.string("userId").index().references("id").inTable("better_auth_user").onDelete("CASCADE").onUpdate("CASCADE");
        t.string("referenceId");
        t.string("authorizationCodeId").index();
        t.text("resources");
        t.text("requestedUserInfoClaims");
        t.string("refreshId")
            .index()
            .references("id")
            .inTable("better_auth_oauth_refresh_token")
            .onDelete("CASCADE")
            .onUpdate("CASCADE");
        t.timestamp("expiresAt");
        t.timestamp("createdAt");
        t.timestamp("revoked");
        t.text("confirmation");
        t.text("scopes").notNullable();
    });

    await knex.schema.createTable("better_auth_oauth_consent", (t) => {
        t.string("id").primary();
        t.string("clientId")
            .notNullable()
            .index()
            .references("clientId")
            .inTable("better_auth_oauth_client")
            .onDelete("CASCADE")
            .onUpdate("CASCADE");
        t.string("userId").index().references("id").inTable("better_auth_user").onDelete("CASCADE").onUpdate("CASCADE");
        t.string("referenceId");
        t.text("resources");
        t.text("requestedUserInfoClaims");
        t.text("scopes").notNullable();
        t.timestamp("createdAt");
        t.timestamp("updatedAt");
    });

    await knex.schema.createTable("better_auth_oauth_client_assertion", (t) => {
        t.string("id").primary();
        t.timestamp("expiresAt").notNullable();
    });
};

exports.down = async function (knex) {
    for (const table of [
        "better_auth_oauth_client_assertion",
        "better_auth_oauth_consent",
        "better_auth_oauth_access_token",
        "better_auth_oauth_refresh_token",
        "better_auth_oauth_client_resource",
        "better_auth_oauth_resource",
        "better_auth_oauth_client",
        "better_auth_jwks",
    ]) {
        await knex.schema.dropTableIfExists(table);
    }
};
