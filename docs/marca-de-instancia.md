# Marca de la instancia

El núcleo es neutro: no lleva colores, tipografías, logotipos ni nombres de ninguna
institución. Cada despliegue aporta su marca desde fuera, en tiempo de ejecución,
sin recompilar.

## Carpeta de marca

`NUXT_BRAND_DIR` (frontend) apunta a una carpeta del servidor, normalmente un
volumen de solo lectura. El usuario del contenedor (uid 1001) debe poder leerla.

| Contenido de la carpeta | Se sirve en |
|---|---|
| Cualquier recurso (hoja de estilo, logotipos, fuentes…), también en subcarpetas | `/marca/<ruta>` |
| `favicon.ico`, `favicon-16x16.png`, `favicon-32x32.png`, `apple-touch-icon.png`, `android-chrome-192x192.png`, `android-chrome-512x512.png`, `site.webmanifest`, `og-default.png` | `/<nombre>` (si faltan, los neutros de Certo) y también `/marca/<nombre>` |

Todo lo que haya en la carpeta es **público**. Solo se entregan estas extensiones:
`avif`, `css`, `ico`, `jpg`, `jpeg`, `json`, `png`, `svg`, `txt`, `webmanifest`,
`webp`, `woff`, `woff2`. Se ignoran los archivos ocultos y los enlaces simbólicos
que salgan de la carpeta. Los nombres solo admiten letras sin acentos, cifras,
`.`, `_` y `-`.

La carpeta es de confianza: la administra quien opera la instancia. Hace falta el
servidor de Node (preset `node-server`, el del `Dockerfile`). En Netlify la función
no ve carpetas de la máquina de compilación, y una exportación estática
(`nuxt generate`) no incluye los iconos ni el manifiesto, tampoco los neutros: en
ambos casos sirve `/marca/*` y esos archivos desde el alojamiento.

Quien prefiera servir `/marca/*` y los iconos desde el proxy inverso puede hacerlo;
entonces no necesita `NUXT_BRAND_DIR`.

## Variables del frontend

| Variable | Uso | Por omisión |
|---|---|---|
| `NUXT_BRAND_DIR` | Carpeta de marca (ruta absoluta) | ninguna |
| `NUXT_PUBLIC_BRAND_STYLESHEET_URL` | Hoja de estilo de la instancia (`/marca/…` o `https:`) | ninguna |
| `NUXT_PUBLIC_BRAND_NAME` | Nombre corto; activa la marca | `Certo` |
| `NUXT_PUBLIC_BRAND_ORGANIZATION` | Organización sobre el título de la portada | no se muestra |
| `NUXT_PUBLIC_BRAND_LOGO_URL`, `…_LOGO_INVERSE_URL`, `…_EMBLEM_URL` | Logotipos | logotipo de Certo |
| `NUXT_PUBLIC_BRAND_PRIMARY_COLOR` | Color principal (`#rrggbb`) | verde de Certo |
| `NUXT_PUBLIC_BRAND_PARENT_NAME`, `…_PARENT_LOGO_URL`, `…_PARENT_URL` | Línea «Un servicio de …» en el pie: nombre, logotipo (`/…` o `https:`; un SVG que ya cambie con `prefers-color-scheme`) y enlace | no se muestra |
| `NUXT_PUBLIC_SKILLS_FRAMEWORK` | `targetFramework` con el que la instancia emite sus habilidades | `Habilidades` |
| `NUXT_PUBLIC_SKILLS_FRAMEWORKS_LEGACY` | Nombres anteriores, separados por comas, que se siguen leyendo | ninguno |
| `NUXT_PUBLIC_EXTERNAL_FONTS` | `false` evita cargar fuentes de terceros | `true` |

El nombre de la cartera y la marca de los correos tienen sus propias variables
(`NUXT_PUBLIC_WALLET_APP_NAME`; en el backend, `WALLET_APP_NAME`,
`EMAIL_BRAND_NAME`, `EMAIL_SUPPORT_ADDRESS`, `EMAIL_BRAND_COLOR`,
`EMAIL_LINKEDIN_ORG_ID` y `EMAIL_LOCALE`, `es` o `en`).

Un alignment con `targetType: "ceasn:Competency"` se lee como habilidad con
cualquier nombre de marco (salvo «Resultados de aprendizaje»). Los nombres
configurados solo hacen falta para los que no declaren ese tipo.

## Hoja de estilo

Redefine las variables `--mc-*` de
[`mc-tokens.css`](../src/frontend/app/assets/css/mc-tokens.css). Rigen con la marca
activa (`html[data-branded]`); el modo oscuro, en las pantallas con
`html[data-tema='b']`. Los valores del núcleo tienen especificidad cero, así que
no importa el orden de carga:

```css
@font-face { font-family: 'Titulos'; src: url('fonts/titulos.woff2') format('woff2'); }

html[data-branded] {
  --mc-navy: #223355;
  --mc-primario: #223355;
  --mc-fuente-titulos: 'Titulos', system-ui, sans-serif;
}

@media (prefers-color-scheme: dark) {
  html[data-branded][data-tema='b'] { --mc-primario: #ccd6f0; --mc-primario-texto: #223355; }
}
```

Si la hoja redefine un color solo en claro, ese valor también rige en oscuro:
conviene definir ambos.
