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

- Cada escritura crea de forma atómica un archivo de bloqueo `<archivo>.lock` con el PID y el nombre de la máquina, relee el archivo dentro del bloqueo, escribe a un archivo temporal único con `fsync`, comprueba que sigue siendo dueño del bloqueo antes del `rename` y sustituye el archivo de forma atómica.
- Un bloqueo de un proceso local vivo **nunca se roba por antigüedad** (ni aunque el proceso quede pausado o el equipo entre en reposo). Si el plazo expira, la operación falla con un mensaje claro indicando la ruta del bloqueo y el PID.
- Un bloqueo dejado por un proceso local que ya murió se limpia de forma segura, junto con los archivos temporales huérfanos que hubiera dejado ese proceso.
- Un bloqueo creado desde otra máquina nunca se retira automáticamente porque no se puede comprobar si ese proceso sigue activo.

### Sistemas de archivos en red no soportados

El almacenamiento en archivo JSON local (`jsonFileStore`) **solo está diseñado para sistemas de archivos locales en una misma máquina**. No coloques el archivo de datos en sistemas de archivos en red (NFS, SMB/CIFS) ni en carpetas sincronizadas entre equipos distintos (iCloud Drive, Dropbox, OneDrive) con acceso concurrente: el bloqueo por archivo y la comprobación de PID solo son válidos dentro del mismo sistema operativo.
