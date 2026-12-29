# Raspcontrol v3 — Industrial IoT Edge Controller

Controlador de hardware y pasarela IoT (Edge Gateway) para **Raspberry Pi**, diseñado para la automatización, monitoreo energético y control climático en entornos industriales y comerciales.

---

## 🚀 Características Principales

- **Conectividad en Tiempo Real (WebSocket):** Comunicación bidireccional continua con el servidor central mediante WebSockets, con reconexión automática y algoritmo de retroceso exponencial (*exponential backoff*).
- **Operación Local Resiliente (100% Offline):** Guarda el manifiesto de dispositivos, estados y horarios en una base de datos local JSON (`db_store_v3.json`). La Raspberry Pi continúa operando sus cronogramas y lógica de control incluso si se pierde la conexión a internet.
- **Control de Clima Inteligente (HVAC):**
  - Manejo de compresor y ventilador.
  - Algoritmo de histéresis térmica configurable.
  - Protección de ciclo corto (*short-cycle protection*) para prolongar la vida útil de los compresores.
- **Monitoreo de Energía Modbus RTU / RS485:** Lectura periódica y estructurada de medidores de energía multifásicos Honeywell.
- **Sensores de Temperatura 1-Wire (DS18B20):** Lectura multi-muestreo con filtrado de ruido y rechazo de lecturas espurias.
- **Modos de Operación:**
  - `NATIVE`: Acceso directo al hardware real de la Raspberry Pi (GPIO, 1-Wire, Serial RS485).
  - `MOCK`: Modo de simulación completo para pruebas y desarrollo en cualquier PC o laptop.

---

## 📋 Requisitos del Sistema (Raspberry Pi)

1. **Hardware:**
   - Raspberry Pi 3B+, 4B, 5 o Compute Module 4.
   - Adaptador USB a RS485 (para medidores Modbus) o HAT RS485.
   - Sensores DS18B20 con resistencia pull-up de 4.7kΩ (en GPIO 4 / Pin 7).
2. **Software:**
   - Raspberry Pi OS (64-bit o 32-bit recomendado).
   - **Node.js:** Versión `>= 18.x` (LTS recomendada).
   - **NPM:** `>= 9.x`.
   - **PM2:** Para gestión de procesos y autoarranque.

---

## 🛠️ Instalación Rápida

### 1. Clonar el repositorio en la Raspberry Pi
```bash
git clone https://github.com/TU_USUARIO/raspcontrol-v3.git
cd raspcontrol-v3
```

### 2. Configuración y Dependencias Automatizadas
Puedes ejecutar el script de aprovisionamiento del módulo:
```bash
chmod +x *.sh
./setup.sh
```

O realizar la instalación manual:
```bash
# Si npm no está instalado en el sistema:
sudo apt update && sudo apt install -y nodejs npm build-essential

# O actualizar mediante el orchestrator first-run:
sudo ../first-run/first-run.sh update

# Instalar dependencias de Node
npm install
```

### 3. Configurar variables de entorno
Copia la plantilla de configuración y edita las variables:
```bash
cp .env.example .env
nano .env
```

Define tu `GATEWAY_ID`, `GATEWAY_TOKEN` y la URL del WebSocket de tu servidor central:
```env
GATEWAY_ID=gateway-planta-01
GATEWAY_TOKEN=clave-secreta-asignada
SERVER_WS_URL=wss://app.tudominio.com/api/device/control
HARDWARE_MODE=NATIVE
TIMEZONE=America/Mexico_City
LOG_LEVEL=info
```

---

## ⚡ Habilitar Interfaces de Hardware (Solo Raspberry Pi)

### 1-Wire (Sensores de Temperatura DS18B20):
Asegúrate de tener habilitada la interfaz 1-Wire:
```bash
sudo raspi-config
# Interface Options -> 1-Wire -> Enable
```
O agregando la siguiente línea en `/boot/firmware/config.txt` (o `/boot/config.txt`):
```ini
dtoverlay=w1-gpio
```
Reinicia la Raspberry Pi:
```bash
sudo reboot
```

---

## 🚦 Ejecución y Gestión con PM2 (Producción)

Se recomienda utilizar **PM2** para que el servicio se ejecute en segundo plano y se reinicie automáticamente ante fallos o reinicios de la Raspberry Pi:

```bash
# Instalar PM2 globalmente (si no lo tienes)
sudo npm install -g pm2

# Iniciar el controlador con la configuración optimizada
npm run pm2:start

# Ver logs en tiempo real
npm run pm2:logs

# Configurar autoarranque al encender el sistema
pm2 save
pm2 startup
# (Copia y ejecuta el comando sudo que PM2 te indique en pantalla)
```

### Comandos útiles de PM2:
- `npm run pm2:restart` — Reiniciar el servicio.
- `npm run pm2:stop` — Detener el servicio.
- `pm2 status` — Ver estado y consumo de memoria/CPU.

---

## 📂 Estructura del Código

```text
raspcontrol-v3/
├── .env.example          # Plantilla de variables de entorno
├── .gitignore            # Archivos ignorados por Git
├── ecosystem.config.cjs  # Configuración de PM2 para producción
├── package.json          # Metadatos y scripts del proyecto
├── index.js              # Punto de entrada principal y bucles de control
├── config.js             # Gestor de configuración y variables de entorno
├── websocket.js          # Cliente WebSocket resiliente con backoff
├── controller.js         # Lógica de despacho de comandos y automatización
├── hardware.js           # Capa de abstracción de hardware (GPIO / 1-Wire / MOCK)
├── energy_meters.js      # Driver y recolector de métricas Modbus RTU
├── modbus_honeywell.js   # Mapeo de registros de medidores Honeywell
├── db.js                 # Manejador de persistencia JSON local resiliente
└── logger.js             # Módulo de registro de eventos con colores y marcas de tiempo
```

---

## 🔒 Licencia y Seguridad
Este proyecto está bajo la Licencia MIT.
**Nota de Seguridad:** Nunca agregues ni compartas tus archivos `.env` o tokens de producción en repositorios públicos.


## Operación sin conexión y recuperación

- El control local utiliza el último manifiesto válido. Un manifiesto incompleto se rechaza; cambios de asignación física de una salida existente requieren una transición de mantenimiento supervisada.
- El registro WebSocket tiene un tiempo límite independiente de la conexión; una falta de respuesta provoca reconexión, no el apagado del lazo local.
- `MAX_OFFLINE_TELEMETRY` limita el número de mensajes retenidos (2000 por defecto; rango 500–20000). Si se alcanza, se registra el descarte de los más antiguos. Ajustar el límite considerando la frecuencia de muestreo y almacenamiento; no equivale a retención indefinida. La escritura de cola está agrupada para limitar desgaste de SD, por lo que un corte brusco puede perder datos aún no guardados.
- Con un servidor que anuncia `telemetryAck`, cada registro identificado permanece en cola hasta un acuse de persistencia positivo. Si falta el acuse se reintenta con el mismo identificador (entrega al menos una vez: un acuse perdido puede causar duplicados). Con servidores anteriores se conserva el protocolo compatible y se registra que no existe confirmación de persistencia.
- Antes de actualizar equipos de producción, verificar la copia local y preservar `.env` y `db_store_v3.json`; probar sin carga física en banco, incluyendo modo offline, reinicio, reconexión y secuencias de relevadores.


### Resiliencia y evidencia de operación (2026-12-29)

- El enclavamiento acepta una salida del padre aplicada en el ciclo actual; cuando no hay entrada de retorno, esto no confirma que el equipo esté girando, bombeando o funcionando. No sustituye protecciones físicas.
- Los cambios de manifiesto y comandos se serializan con el lazo; las revisiones por sesión evitan aplicar manifiestos/comandos anteriores. El secuestro programado prevalece sobre manual normal. Remapeos y transferencias de pines exigen una transición de mantenimiento.
- `db_store_v3.json.bak` conserva configuración válida. Si las dos copias fallan, no se inventa un manifiesto; el equipo espera sincronización válida y requiere verificar su contingencia física. Fallar la persistencia rechaza la configuración nueva.
- `telemetry_rejected` permite trasladar un registro definitivamente rechazado a cuarentena local (`rejectedTelemetry`), que conserva hasta MAX_OFFLINE_TELEMETRY registros y registra la rotación. El acuse normal sigue confirmando persistencia, no estado físico; la entrega puede duplicar históricos ante pérdida de un acuse.
- La telemetría identifica `stateEvidence` como `output_applied`, `simulated` o `unknown`; `physicalConfirmed` continúa nulo sin una señal real. Temporizadores nuevos usan `expiresAt` UTC. Probar servidor y gateway coordinados, en banco antes de actualizar equipos instalados.

### Contención de excepciones de dependencias (2026-12-29)

- En NATIVE, una librería Modbus/SerialPort ausente no se convierte en éxito ni en valores simulados. TCP puede operar sin SerialPort; RTU requiere ambos módulos. La simulación explícita conserva su propósito de desarrollo.
- TCP/RTU requieren el eco de dirección y valor del registro escrito. Esto acredita la respuesta del protocolo, no movimiento ni funcionamiento físico. Los errores tardíos de transporte tienen listeners aun durante el retiro de la conexión. Apertura/conexión: 4 s; petición: 3 s; cierre serial: 2 s. Los temporizadores se limpian y el puerto serial se cierra después de cada operación del termostato para liberar el bus compartido.
- Los medidores descartan bloques con registros incompletos o floats no finitos; cero válido se conserva. Una apertura tardía de un puerto retirado se cierra. Los ciclos periódicos no se acumulan mientras una lectura anterior sigue en curso. No se garantiza que un driver nativo bloqueado en el kernel sea interrumpible por JavaScript.
- Una falla del disco conserva el estado en memoria, queda marcada como persistencia pendiente y se reintenta en ciclos posteriores. El acuse de comando puede ser persistence_failed; no significa que la salida física no se haya aplicado. Una orden OFF no se inhibe por una falla de disco. Una caída de alimentación antes de recuperar la escritura aún puede perder cambios volátiles.
- En equipo sin retorno, physicalConfirmed sigue nulo. Verificar protecciones físicas, compatibilidad de registros y tiempos del bus RS-485 en banco; las simulaciones no certifican el hardware.
