#ifndef SGH_CONFIG_H
#define SGH_CONFIG_H

/**
 * ==============================================================================
 * SGH — Configuração do Firmware ESP32 (Wi-Fi + Supabase)
 * ==============================================================================
 * Copie este arquivo para "config.h" na mesma pasta do sketch "sgh_esp32.ino"
 * e preencha com os dados reais da sua rede Wi-Fi e do seu projeto Supabase.
 *
 * IMPORTANTE DE SEGURANÇA:
 *   - Nunca utilize a chave "service_role" / SUPABASE_SECRET_KEY no ESP32.
 *   - Utilize apenas a chave pública "anon" (SUPABASE_ANON_KEY) combinada com
 *     o token de dispositivo (DEVICE_INGEST_TOKEN) gerado no SGH.
 *   - Nunca versione o arquivo "config.h" com senhas reais no Git.
 * ==============================================================================
 */

// 1. Credenciais da rede Wi-Fi
#define WIFI_SSID "SEU_SSID_WIFI"
#define WIFI_PASS "SUA_SENHA_WIFI"

// 2. Endpoint e chave pública (anon) do projeto Supabase
// Exemplo SUPABASE_URL: "https://seu-projeto.supabase.co" (sem barra no final)
#define SUPABASE_URL "https://SEU_PROJETO.supabase.co"
#define SUPABASE_ANON_KEY "SUA_SUPABASE_ANON_KEY"

// 3. Token secreto de ingestão do dispositivo (gerado na Central Wi-Fi do SGH ou .env)
#define DEVICE_INGEST_TOKEN "SEU_DEVICE_INGEST_TOKEN"

// 4. Identificação amigável do dispositivo (o ID único é lido dinamicamente do MAC Wi-Fi)
#define DEVICE_NAME "Sensor Principal SGH"
#define FIRMWARE_VERSION "2.0.0-wifi"

// 5. Configuração de hardware e intervalos (sem bloqueio)
#define SENSOR_PIN 4
#define CALIBRATION_FACTOR 7.5f
#define MAX_FLOW_ALERT_LMIN 30.0f
#define SEND_INTERVAL_MS 2000UL
#define HEARTBEAT_INTERVAL_MS 5000UL

#endif
