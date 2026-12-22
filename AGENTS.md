# Guía para agentes — `certo-trama` (emisor/portal de Potencia Común / Trama)

## Rol en el ecosistema
`arqueon/certo-trama` es el fork de Certo desplegado en `potenciacomun.org` (`nas-btb`) para **Potencia Común / Trama** (multi-organización, donde cada organización firma con su propio DID `did:web:potenciacomun.org:org:<slug>` y la plataforma solo firma avales, ADR 0005).

## Reglas obligatorias
- **Separación de marca (Decisión 0011):** la identidad visual de Trama y Potencia Común vive en `~/Projects/credenciales-comunitarias/marca/` (hoja de estilo externa). Recordatorio CSS: el logo madre en pie oscuro lleva `.mc-pie__matriz` para quedar fuera de la conversión a silueta blanca.
- **Sincronía con el núcleo compartido:** las mejoras técnicas generales (como verificación de credenciales externas con `ecdsa-sd-2023` y `verifier-core`, ADR 0012 / 0029) deben plantearse o mantenerse alineadas con `arqueon/certo`, evitando divergencia innecesaria respecto a UDGPlus.
- **Despliegue exclusivo a Trama:** se despliega únicamente en `nas-btb` a través de `~/Projects/credenciales-comunitarias/despliegue/nas-btb/` con VoBo previo. Nunca tocar `vm-microcredenciales` ni `cursos.barbiestesteadoras.org`.

## Flujo en Orca y memoria
- **Hindsight:** consultar y retener en `arq-agentes` y `arq-infra` (sin secretos).
- **Git / `repos`:** trabajar en rama propia y hacer commit + push al terminar.
- **Puertos por worktree:** `orca.yaml` + `scripts/orca-worktree.sh` reservan puertos únicos (Nuxt 3500-3599, Strapi 1600-1699); usa `bash scripts/orca-worktree.sh info`.
