# `@mnemia/mcp-server`

Servidor MCP autoalojable de Mnemia. Conecta tus conversaciones con un asistente (Claude, ChatGPT, Gemini u otro cliente MCP) con tus cuadernos de repetición espaciada: propone ideas en la bandeja para que tú decidas cuáles aceptar o archivar, gestiona sesiones en ritmo ligero o profundo y programa cada idea con FSRS.

## Ejecución local

Por defecto guarda los datos en un archivo JSON local (`~/.mnemia/store.json`, configurable con `MNEMIA_DATA_FILE`) y habla MCP por entrada/salida estándar (`stdio`):

```bash
mnemia-mcp
```

También incluye un conector HTTP (`mnemia-mcp --http`) para uso local o detrás de un proxy.

## Almacenamiento en archivo local y bloqueo

`jsonFileStore` coordina varios procesos locales que accedan al mismo archivo de datos:

- Cada escritura crea de forma atómica un archivo de bloqueo `<archivo>.lock` mediante enlace duro (`link`) con el PID, un token único y el nombre de la máquina, relee el archivo dentro del bloqueo, escribe a un archivo temporal único con `fsync`, comprueba que sigue siendo dueño del bloqueo antes del `rename`, sustituye el archivo de forma atómica y sincroniza el directorio padre como mejor esfuerzo.
- Un bloqueo de otro proceso local vivo de este arranque **nunca se roba por antigüedad** (ni aunque el proceso quede pausado o el equipo entre en reposo). Si el plazo expira, la operación falla indicando la ruta exacta del bloqueo y el PID.
- Se retiran automáticamente los bloqueos abandonados: los dejados por procesos locales muertos, los creados antes del último arranque de la máquina, los que llevan el propio PID del servidor pero se crearon antes de que este arrancara (PID reutilizado, p. ej. tras reiniciar o en contenedores) y los archivos `.lock` con contenido inválido o vacío, junto con los archivos temporales huérfanos.
- Un bloqueo creado desde otra máquina nunca se retira automáticamente porque no se puede comprobar si ese proceso sigue activo.

### Cómo salir de un bloqueo atascado

Si un bloqueo queda atascado —por ejemplo, porque agotó las generaciones de limpieza, porque el nombre del equipo cambió en la red (habitual en macOS al cambiar de red Wi-Fi o DHCP) y el bloqueo figura con el nombre anterior, o porque otro proceso local ajeno reutilizó un bloqueo—:

1. Para todos los servidores de Mnemia (clientes MCP locales) que apunten a ese archivo de datos.
2. Borra el archivo `<archivo>.lock` (y, si existen, los testigos `<archivo>.lock.reap.*`).
3. Vuelve a iniciar el servidor.

### Requisitos del sistema de archivos

- **Hace falta un sistema de archivos local con soporte de enlaces duros** (como APFS, HFS+, ext4, XFS, Btrfs o NTFS). Los volúmenes **exFAT o FAT** no admiten enlaces duros y fallan con un error claro al intentar escribir.
- Varios almacenes sobre el mismo archivo dentro de un mismo proceso (hilos de trabajo, o dos copias del paquete) se esperan entre sí como procesos distintos. Si uno de ellos muere sin soltar el bloqueo mientras el proceso sigue vivo, el bloqueo no se retira solo: para el servidor y borra el `.lock`.
- **No está pensado para sistemas de archivos en red** (NFS, SMB/CIFS) ni carpetas sincronizadas entre equipos distintos (iCloud Drive, Dropbox, OneDrive) con acceso concurrente: el bloqueo por archivo y la comprobación de PID solo valen dentro de una misma máquina.

### Qué garantiza (y qué no) ante un corte de luz

- **Qué garantiza**: el archivo temporal se vacía a disco (`fsync`) antes del `rename` atómico y después se sincroniza el directorio padre como mejor esfuerzo. En sistemas de archivos POSIX locales con barreras de escritura reales, un fallo de proceso o corte de luz deja o bien la versión anterior íntegra o bien la nueva íntegra, evitando archivos JSON truncados o a medias.
- **Qué no garantiza**: si el sistema operativo o la caché de escritura del disco ignora `fsync` o la sincronización de directorios (por ejemplo, discos externos con caché volátil o sistemas que no implementan sincronización de directorio), la última escritura confirmada justo antes de un corte de luz podría perderse al volver a arrancar. Haz copias periódicas de tu archivo de datos si es valioso.
