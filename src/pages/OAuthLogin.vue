<template>
    <div class="oauth-page">
        <div class="heading">
            <object width="64" height="64" data="/icon.svg" />
            <div class="product">Uptime Kuma</div>
            <p class="mt-3 mb-0">{{ $t("mcpOAuthLoginMsg") }}</p>
        </div>

        <!-- The same form as the dashboard, 2FA included. After the sign-in, the server sends the browser to the consent page. -->
        <Login />
    </div>
</template>

<script>
import Login from "../components/Login.vue";

export default {
    components: {
        Login,
    },
};
</script>

<style lang="scss" scoped>
.oauth-page {
    padding-top: 60px;
}

.heading {
    max-width: 330px;
    margin: auto;
    text-align: center;

    .product {
        font-size: 28px;
        font-weight: bold;
        margin-top: 5px;
    }
}
</style>
