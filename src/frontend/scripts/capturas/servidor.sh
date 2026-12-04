#!/usr/bin/env bash
# Levanta `nuxt dev` con una instancia de ejemplo y una API ficticia
# (127.0.0.1:3399, que intercepta Playwright en capturas.mjs). Sin backend real:
# solo para revisar la interfaz.
# Para revisar la marca de una instancia, define antes sus variables y su
# carpeta (NUXT_BRAND_DIR; ver docs/marca-de-instancia.md): lo ya definido manda.
# Uso (desde src/frontend): scripts/capturas/servidor.sh [puerto]
set -euo pipefail
cd "$(dirname "$0")/../.."
export NUXT_PUBLIC_API_URL=http://127.0.0.1:3399
export NUXT_PUBLIC_WEBSITE_URL="${NUXT_PUBLIC_WEBSITE_URL:-https://credenciales.example.org}"
export NUXT_PUBLIC_BRAND_NAME="${NUXT_PUBLIC_BRAND_NAME:-Ejemplo}"
export NUXT_PUBLIC_OAUTH_PROVIDERS=keycloak
export NUXT_PUBLIC_DEFAULT_LOCALE=es
export NUXT_PUBLIC_DETECT_BROWSER_LOCALE=false
export NUXT_PUBLIC_PORTAL_TITULAR_ENABLED=true
export NUXT_PUBLIC_WALLET_APP_NAME="${NUXT_PUBLIC_WALLET_APP_NAME:-Cartera de ejemplo}"
export NUXT_PUBLIC_WALLET_APP_URL="${NUXT_PUBLIC_WALLET_APP_URL:-https://cartera.example.org}"
export NUXT_PUBLIC_CATALOG_URL="${NUXT_PUBLIC_CATALOG_URL:-https://catalogo.example.org/publico/catalogo}"
export NUXT_PUBLIC_ACCOUNT_URL="${NUXT_PUBLIC_ACCOUNT_URL:-https://acceso.example.org/realms/ejemplo/account}"
exec npx nuxt dev --host 127.0.0.1 --port "${1:-3311}"
