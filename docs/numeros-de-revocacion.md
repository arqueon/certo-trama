# Números de revocación repetidos

Cada credencial tiene un número en la lista de estado de su emisor
(`credentialStatus.statusListIndex`). Quien verifica desde fuera solo mira ese
número: si dos credenciales lo comparten, revocar una revoca las dos.

Las versiones anteriores lo asignaban sin candado, así que las emisiones
simultáneas, como las de un lote, podían recibir el mismo.

## Cómo funciona ahora

- El número se toma con una sola sentencia (`UPDATE … RETURNING`) y no se
  devuelve aunque la emisión falle. Requiere PostgreSQL o SQLite.
- Si el contador quedó atrás por una versión anterior, se saltan los números en uso.
- Cada organización tiene su propia lista, firmada con su DID. Dos organizaciones
  pueden usar el mismo número: el freno solo compara dentro de la misma lista.
- Una lista tiene 131 072 números. Al llenarse se crea otra para el mismo emisor.
- Revocar bloquea la lista mientras la lee y la escribe.
- **No se corrige lo ya emitido:** el número está dentro del documento firmado.
  `POST /api/credentials/:id/revoke` contesta `400` con
  `error.details.sharedStatusListIndex: true`, sin escribir nada, si otra
  credencial no revocada comparte el número. Para retirar una de ellas hay que
  decidir antes qué pasa con las demás, por ejemplo volver a emitirlas.

Al actualizar, detén el proceso anterior antes de arrancar el nuevo: mientras
convivan, el anterior sigue asignando sin candado.

## Cuántos hay

Consulta de solo lectura para PostgreSQL. No muestra nombres, correos ni
identificadores; `lista` es un número de orden.

```sql
WITH numeros AS (
  SELECT l.revocation_list_id AS lista_interna,
         c.status_list_index AS numero,
         count(DISTINCT c.credential_id) AS credenciales,
         count(DISTINCT c.credential_id) FILTER (WHERE c.revoked) AS revocadas
  FROM credentials c
  JOIN credentials_status_list_lnk l ON l.credential_id = c.id
  WHERE c.status_list_index IS NOT NULL
  GROUP BY l.revocation_list_id, c.status_list_index
)
SELECT row_number() OVER (ORDER BY lista_interna) AS lista,
       sum(credenciales) AS credenciales,
       count(*) FILTER (WHERE credenciales > 1) AS numeros_repetidos,
       coalesce(sum(credenciales) FILTER (WHERE credenciales > 1), 0) AS credenciales_afectadas,
       max(credenciales) AS mayor_grupo,
       coalesce(sum(credenciales - revocadas) FILTER (WHERE revocadas > 0), 0) AS vigentes_con_numero_revocado
FROM numeros
GROUP BY lista_interna
ORDER BY lista_interna;
```

- `numeros_repetidos` debe ser 0. Si no, `credenciales_afectadas` son las que no
  se pueden revocar por separado.
- `vigentes_con_numero_revocado`: no están revocadas aquí, pero otros
  verificadores ya las rechazan porque se revocó otra con el mismo número.
