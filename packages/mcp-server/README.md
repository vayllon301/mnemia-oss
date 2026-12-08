# `@mnemia/mcp-server`

Servidor MCP autoalojable de Mnemia. Conecta tus conversaciones con un asistente (Claude, ChatGPT, Gemini u otro cliente MCP) con tus cuadernos de repetición espaciada: propone ideas en la bandeja para que tú decidas cuáles aceptar o archivar, gestiona sesiones en ritmo ligero o profundo y programa cada idea con FSRS.

## Ejecución local

Por defecto guarda los datos en un archivo JSON local (`~/.mnemia/store.json`, configurable con `MNEMIA_DATA_FILE`) y habla MCP por entrada/salida estándar (`stdio`):

```bash
mnemia-mcp
```

También incluye un conector HTTP (`mnemia-mcp --http`) para uso local o detrás de un proxy.

## Repasos

- Una idea activa admite repasos; una en la bandeja, no. Una archivada solo admite los anteriores a cuándo se archivó, y solo si estaba activa al archivarla. Al recuperarla vuelve a donde estaba (bandeja o activa) y desde entonces se le aplica la regla de su situación.
- Una idea borrada no admite ningún repaso nuevo («No existe la idea»). Sus repasos ya guardados siguen contando para la racha y los totales.
- Repetir un repaso con el mismo `reviewId` y el mismo contenido no guarda nada y devuelve `duplicate: true` con el `reviewedAt` original; el `feedback` se calcula con el estado de la idea en ese momento y con el `bridge` de esa llamada. También si la idea se borró después de guardarlo: responde `duplicate: true`, sin `nextDue` y sin pedir que se repita. Un `reviewId` ya usado para otro repaso falla.

## Almacenamiento en archivo local y bloqueo

Varios procesos de la misma máquina (por ejemplo, dos clientes MCP con la ruta por defecto) pueden usar el mismo archivo de datos sin perder escrituras confirmadas:

- Cada escritura toma el bloqueo `<archivo>.lock`, que aparece ya escrito (se escribe un candidato y se enlaza con `link`) con el PID, un token y la fecha de creación; relee el archivo dentro del bloqueo, escribe a un temporal propio con `fsync`, comprueba que el bloqueo sigue siendo suyo y lo sustituye con `rename`. Las lecturas van directas al disco.
- El bloqueo de un proceso vivo nunca se quita, aunque esté pausado: los demás esperan hasta 5 s y fallan con un mensaje que nombra el `.lock`, el PID y cómo salir.
- Se retiran solos los bloqueos de un proceso muerto, los de contenido inválido y los que llevan el PID de este proceso pero se crearon antes de que arrancara (PID reutilizado). Otro almacén del mismo proceso creado después (otro hilo, otra copia del paquete) se espera como un proceso distinto.

Si un bloqueo se queda atascado, para los servidores de Mnemia que usen ese archivo y borra `<archivo>.lock`.

### Límites aceptados

- **Una sola máquina.** No vale para sistemas de archivos en red (NFS, SMB) ni carpetas sincronizadas entre equipos (iCloud Drive, Dropbox, OneDrive) con acceso a la vez. Tampoco para contenedores distintos que comparten el archivo por un volumen: cada uno ve sus propios PID y daría por abandonado el bloqueo vivo del otro.
- **Sistema de archivos local con enlaces duros** (APFS, HFS+, ext4, XFS, Btrfs, NTFS). En exFAT o FAT falla con un error claro.
- **Un bloqueo huérfano cuyo PID ya usa otro programa** no se retira solo; el mensaje de error dice cómo salir.
- **Un corte de luz** puede perder la última escritura, pero el archivo queda entero: la versión anterior o la nueva.
- **Sin conversión entre versiones.** El archivo lleva un número de versión; uno guardado por otra versión de Mnemia se rechaza con un mensaje claro y no se toca. Para empezar de cero, muévelo.
