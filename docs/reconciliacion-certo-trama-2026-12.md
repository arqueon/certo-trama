# Reconciliación de `arqueon/certo` y `arqueon/certo-trama` (diciembre de 2026)

**Fecha:** 3 de diciembre de 2026. **Motivo:** Rubén decidió reconciliar los dos
repositorios antes de la verificación `ecdsa-sd-2023` (ADR 0029 en UDGPlus,
decisión 0012 en Potencia Común), para que ese cambio entre en el núcleo una
vez y baje limpio a Trama.

**Regla aplicada:** el núcleo va sin marca (decisión 0011). Las mejoras
transversales suben a `certo` y bajan a `certo-trama`. Lo propio de una
instancia (marca, datos, decisiones de gobierno) se queda en su repositorio.

## Punto de partida

- Base común: `cf6796f` (merge de arqueon/certo#37, hoja de estilo externa).
- `certo/main` en `8d2b1c1` (merge de arqueon/certo#39); `certo-trama/main` en
  `e52ffa6` (merge de arqueon/certo-trama#2).
- Equivalencias por patch-id (`git cherry`): `c6d9944` (Trama) = `405424a`
  (certo, traído en #39). Ningún otro commit tiene equivalente.
- Commits sin merge: 4 en `certo` que no están en Trama; 8 en Trama que no están
  en `certo` (uno de ellos, el equivalente de arriba).

## Clasificación

| Commit | Repo | Autor, fecha | Resumen | Clasificación | Motivo |
|---|---|---|---|---|---|
| `5e7fcb9` | certo | arqueon, 2026-12-03 | Marca fuera del núcleo: tokens neutros `mc-*`, `NUXT_BRAND_DIR`, fuera logotipos, iconos y Montserrat de la UdeG | **núcleo** | Es la separación de marca de la decisión 0011. Baja a Trama |
| `e68b9da` | certo | arqueon, 2026-12-03 | Carpeta de marca: ajustes de la revisión cruzada (oscuro, CSP de SVG, enlaces simbólicos) | **núcleo** | Seguridad y corrección de la carpeta de marca. Baja a Trama |
| `405424a` | certo | arqueon, 2026-11-17 | test(data-portability): restaurar con la opción de rol de servicio | **núcleo** (ya en ambos) | Equivale por patch-id a `c6d9944` de Trama |
| `c8edcc9` | certo | arqueon, 2026-12-02 | `AGENTS.md` y `CLAUDE.md` para Orca | **solo UDGPlus** (documentación del repo) | Describe el papel de `certo` y sus reglas. No es código; Trama tiene el suyo (`ac4c1f7`). `CLAUDE.md` es idéntico en los dos |
| `c6d9944` | Trama | arqueon, 2026-11-17 | test(data-portability): restaurar con la opción de rol de servicio | **núcleo** (ya en ambos) | Equivale a `405424a` |
| `a475986` | Trama | arqueon, 2026-11-17 | Correos al titular: `EMAIL_LOCALE` (es/en), HTML escapado, sin id de LinkedIn de terceros | **núcleo** → sube a certo | Escapa valores del emisor en el HTML del correo (seguridad), quita un id de organización ajeno y un píxel remoto. Todo configurable; por omisión, el texto inglés de siempre |
| `ee1027f` | Trama | arqueon, 2026-11-08 | Portal: «firmada con una identidad digital del emisor, publicada en el dominio …» | **núcleo** → sube a certo | La frase nueva es cierta con una DID de plataforma (UDGPlus) y con DID por organización (Trama). La anterior («que administra el emisor») solo valía para el primer caso |
| `c985672` | Trama | arqueon, 2026-11-17 | Pie: línea opcional «Un servicio de …» (`NUXT_PUBLIC_BRAND_PARENT_*`) | **núcleo** → sube a certo | Función neutra por variables; sin valor no se muestra. El nombre y el logotipo de Potencia Común viven en la configuración de Trama |
| `983cfdd` | Trama | arqueon, 2026-11-17 | El logotipo de la organización madre conserva sus colores en el pie oscuro (`.mc-pie__matriz`) | **núcleo** → sube a certo | Regla estructural del pie. En Trama tocaba `udg-componentes.css`; en certo cae en `mc-componentes.css` (Git sigue el cambio de nombre) |
| `01120f7` | Trama | arqueon, 2026-11-08 | DID por organización `did:web:<host>:org:<slug>` (decisión 0005) | **solo Trama** | Decisión de gobierno de Trama (multiorganización). La decisión 0011, actualizada en `0beec36`, la deja en `certo-trama`. Sin `didSlug` no cambia nada, así que técnicamente podría subir; ver «Riesgos» |
| `433393c` | Trama | arqueon, 2026-11-17 | La DID de la plataforma solo firma avales; se cierra `GET /profiles/:id/keys` (decisión 0005) | **solo Trama** | Depende de `01120f7`. Parte de la misma decisión 0005. Ver «Riesgos» sobre la ruta cerrada |
| `ac4c1f7` | Trama | arqueon, 2026-12-02 | `AGENTS.md` y `CLAUDE.md` para Orca | **solo Trama** (documentación del repo) | Describe el papel de `certo-trama` |

**Resumen:** 7 de núcleo (2 de certo que bajan, 4 de Trama que suben, 1 par
equivalente que ya estaba en los dos), 3 solo Trama, 1 solo UDGPlus, 0 mixtos.
`983cfdd` es el único que necesitó adaptarse (cambio de nombre del archivo CSS),
y Git lo resolvió solo; no hubo que separar núcleo de instancia en ningún commit.

## Qué cambia en cada repositorio

**`arqueon/certo`, rama `nucleo/reconciliar-trama`:**

- `a475986`, `ee1027f`, `c985672`, `983cfdd` con `cherry-pick -x`.
- Documentación: las variables nuevas en
  [`marca-de-instancia.md`](./marca-de-instancia.md) y `src/backend/.env.example`
  (`NUXT_PUBLIC_BRAND_PARENT_*`, `EMAIL_LOCALE`, `EMAIL_BRAND_COLOR`,
  `EMAIL_LINKEDIN_ORG_ID`). Los ejemplos de `.env.example` dejan de nombrar a
  la Universidad de Guadalajara y a un dominio real.
- Esta tabla.

**`arqueon/certo-trama`, rama `nucleo/reconciliar-certo`:** un merge de la rama
de arriba sobre `certo-trama/main`. Trae #39 y esta documentación; los cuatro
commits que nacieron en Trama vuelven idénticos y no cambian nada. Único
conflicto: `AGENTS.md`, que conserva el de Trama.

**Orden de fusión:** primero el PR de `certo`, después el de `certo-trama`. Si
el de `certo` cambia en la revisión, se vuelve a hacer el merge en Trama.

## Diferencia que queda a propósito

Después de los dos PR, `git diff certo/main certo-trama/main` toca solo esto:

- `AGENTS.md`: cada repositorio describe su propio papel.
- Decisión 0005 de Trama (`01120f7`, `433393c`): `issuer-did.ts`,
  `data-integrity.ts`, `ob3-metadata.ts`, los servicios de credencial,
  verificación, oferta a cartera y listas de revocación, el campo `didSlug` del
  perfil, la ruta `/api/issuer/org/:slug/did.json` (y su espejo en el frontend),
  la retirada de `GET /profiles/:id/keys` y sus pruebas.

La marca no aparece en la diferencia porque ninguno de los dos repositorios la
lleva dentro: la de UDGPlus vive en `udgplus-microcredenciales/diseno/certo-marca/`
y la de Trama en `credenciales-comunitarias/marca/`, y cada despliegue la monta
con `NUXT_BRAND_DIR` y `NUXT_PUBLIC_BRAND_*`.

## Pendientes y avisos

- **Trama al desplegar este merge:** se pierden de `public/` los iconos, el
  manifiesto y `og-default.png` que el repositorio traía (eran los de la UdeG). Sin
  `NUXT_BRAND_DIR`, Trama mostraría los iconos neutros de Certo. La carpeta de
  marca de Trama y las variables del compose son trabajo de mc-trama
  (`derivar-de-udgplus.py`); este cambio no toca ese guion.
- **Residuos de UDGPlus que siguen en el núcleo, fuera del código que se
  ejecuta:** los scripts de QA del frontend y del backend
  (`qa-portal.mjs`, `qa-portal-config.mjs`, `qa-metadata.mjs`,
  `scripts/qa/metadata-http.cjs`) esperan textos de la UdeG, y varios documentos
  históricos (`docs/patches/0016-…`, `docs/metadatos-0023.md`,
  `docs/guardar-en-wallet.md`, `docs/portal-institucional.md`) la citan como
  ejemplo. Quedan para otro cambio.

## Riesgos para el PR de `ecdsa-sd-2023`

- **Conflictos en Trama.** La decisión 0005 toca los mismos archivos que tocará
  la verificación de credenciales externas: `utils/data-integrity.ts`,
  `utils/issuer-did.ts`, `services/verification.ts`. Al bajar `ecdsa-sd-2023` a
  Trama habrá que resolver a mano esas zonas. Si se quiere evitarlo, la opción es
  subir la DID por organización al núcleo como función inactiva sin `didSlug`
  (no cambia nada para UDGPlus), pero eso contradice la decisión 0011 vigente y
  la decide Rubén.
- **Resolución de DID.** En Trama, `isLocalDid` reconoce también
  `did:web:<host>:org:<slug>`. Un verificador de credenciales externas que
  distinga «local» de «externa» por la DID debe usar esa función y no comparar
  con la DID de la plataforma, o en Trama tratará como externas las credenciales
  de sus propias organizaciones.
- **`GET /profiles/:id/keys`** ya no existe en Trama. Si `ecdsa-sd-2023` añade
  llaves P-256 y las publica, debe hacerlo en el documento DID (o en
  `/profiles/:id/keys/:keyId`), no en esa ruta.
- **Correos.** Si el PR toca los correos de emisión, los textos ya están en
  `email-i18n.ts` y los valores del emisor deben pasar por el escape.
