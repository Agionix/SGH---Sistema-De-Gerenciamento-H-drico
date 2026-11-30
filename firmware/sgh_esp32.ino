/**
 * ==============================================================================
 * SGH — Sistema de Gerenciamento Hidráulico
 * Firmware Oficial para ESP32 (100% Wi-Fi + Supabase, Sem Bluetooth / Sem USB)
 * ==============================================================================
 *
 * Arquitetura de Telemetria:
 *   Sensor YF-S201 (GPIO 4) -> ESP32 (Wi-Fi STA + HTTPS + NTP + Buffer Circular)
 *   -> Supabase RPC (public.ingest_telemetria_wifi) -> PostgreSQL + Realtime
 *
 * Pinout recomendado:
 *   - VCC (Vermelho) -> VIN / 5V
 *   - GND (Preto)    -> GND
 *   - Sinal (Amarelo)-> GPIO 4 (com divisor resistivo 5V -> 3.3V)
 *
 * Antes de compilar na Arduino IDE:
 *   1. Copie "config.example.h" para "config.h" na mesma pasta deste .ino.
 *   2. Preencha WIFI_SSID, WIFI_PASS, SUPABASE_URL, SUPABASE_ANON_KEY e DEVICE_INGEST_TOKEN.
 * ==============================================================================
 */

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <time.h>

#if __has_include("config.h")
  #include "config.h"
#else
  #error "Arquivo config.h nao encontrado! Copie firmware/config.example.h para firmware/config.h e configure suas credenciais."
#endif

#ifndef DEVICE_NAME
  #define DEVICE_NAME "Sensor Principal SGH"
#endif
#ifndef FIRMWARE_VERSION
  #define FIRMWARE_VERSION "2.0.0-wifi"
#endif
#ifndef SENSOR_PIN
  #define SENSOR_PIN 4
#endif
#ifndef CALIBRATION_FACTOR
  #define CALIBRATION_FACTOR 7.5f
#endif
#ifndef MAX_FLOW_ALERT_LMIN
  #define MAX_FLOW_ALERT_LMIN 30.0f
#endif
#ifndef SEND_INTERVAL_MS
  #define SEND_INTERVAL_MS 2000UL
#endif
#ifndef HEARTBEAT_INTERVAL_MS
  #define HEARTBEAT_INTERVAL_MS 5000UL
#endif

// ==============================================================================
// CONTAGEM DE PULSOS POR INTERRUPÇÃO (IRAM + SPINLOCK)
// ==============================================================================
volatile uint32_t pulseCounter = 0;
portMUX_TYPE pulseSpinlock = portMUX_INITIALIZER_UNLOCKED;

void IRAM_ATTR onFlowPulse() {
  portENTER_CRITICAL_ISR(&pulseSpinlock);
  pulseCounter++;
  portEXIT_CRITICAL_ISR(&pulseSpinlock);
}

// ==============================================================================
// FILA CIRCULAR EM RAM PARA REENVIO AUTOMÁTICO EM FALHAS DE REDE
// ==============================================================================
struct TelemetrySample {
  float flowRateLmin;
  float totalLiters;
  char status[24];
  char timestampIso[32];
  uint8_t retries;
};

static const size_t RETRY_QUEUE_CAPACITY = 60;
static TelemetrySample retryQueue[RETRY_QUEUE_CAPACITY];
static size_t queueHead = 0;
static size_t queueTail = 0;
static size_t queueCount = 0;

bool enqueueSample(const TelemetrySample& sample) {
  if (queueCount == RETRY_QUEUE_CAPACITY) {
    // Descarta a amostra mais antiga para preservar as medições mais recentes
    queueHead = (queueHead + 1) % RETRY_QUEUE_CAPACITY;
    queueCount--;
  }
  retryQueue[queueTail] = sample;
  queueTail = (queueTail + 1) % RETRY_QUEUE_CAPACITY;
  queueCount++;
  return true;
}

bool peekSample(TelemetrySample& out) {
  if (queueCount == 0) return false;
  out = retryQueue[queueHead];
  return true;
}

void popSample() {
  if (queueCount == 0) return;
  queueHead = (queueHead + 1) % RETRY_QUEUE_CAPACITY;
  queueCount--;
}

// ==============================================================================
// ESTADO WI-FI, RECONEXÃO NÃO-BLOQUEANTE E SINCRONIA NTP
// ==============================================================================
static char deviceMacId[24] = {0};
static float totalLitersAccumulated = 0.0f;
static unsigned long lastSampleMillis = 0;
static unsigned long lastSuccessfulSendMillis = 0;
static unsigned long lastWifiAttemptMillis = 0;
static unsigned long wifiRetryBackoffMs = 2000UL;
static bool wifiBeginCalled = false;
static bool ntpConfigured = false;
static wl_status_t lastLoggedWifiStatus = WL_IDLE_STATUS;

void formatUtcTimestamp(char* buffer, size_t len) {
  struct tm timeinfo;
  if (getLocalTime(&timeinfo, 10) && timeinfo.tm_year >= (2024 - 1900)) {
    strftime(buffer, len, "%Y-%m-%dT%H:%M:%SZ", &timeinfo);
  } else {
    buffer[0] = '\0';
  }
}

void sanitizeJsonString(const char* src, char* dst, size_t dstLen) {
  size_t j = 0;
  if (!src || dstLen == 0) return;
  for (size_t i = 0; src[i] != '\0' && j + 1 < dstLen; i++) {
    char c = src[i];
    if (c == '"' || c == '\\' || (uint8_t)c < 0x20) {
      dst[j++] = '_';
    } else {
      dst[j++] = c;
    }
  }
  dst[j] = '\0';
}

void manageWifiConnection(unsigned long nowMs) {
  wl_status_t status = WiFi.status();

  if (status != lastLoggedWifiStatus) {
    lastLoggedWifiStatus = status;
    if (status == WL_CONNECTED) {
      wifiRetryBackoffMs = 2000UL;
      Serial.printf("[SGH-WIFI] Conectado em \"%s\" | IP: %s | RSSI: %d dBm | ID: %s\n",
                    WiFi.SSID().c_str(),
                    WiFi.localIP().toString().c_str(),
                    WiFi.RSSI(),
                    deviceMacId);
      if (!ntpConfigured) {
        configTime(0, 0, "pool.ntp.org", "time.nist.gov");
        ntpConfigured = true;
      }
    } else if (wifiBeginCalled) {
      Serial.printf("[SGH-WIFI] Conexao Wi-Fi perdida (status=%d). Reconexao automatica agendada...\n", (int)status);
    }
  }

  if (status == WL_CONNECTED) {
    return;
  }

  if (!wifiBeginCalled || (nowMs - lastWifiAttemptMillis) >= wifiRetryBackoffMs) {
    lastWifiAttemptMillis = nowMs;
    wifiBeginCalled = true;
    Serial.printf("[SGH-WIFI] Conectando a rede \"%s\" (backoff %lu ms)...\n", WIFI_SSID, wifiRetryBackoffMs);
    WiFi.disconnect(false, false);
    WiFi.begin(WIFI_SSID, WIFI_PASS);

    if (wifiRetryBackoffMs < 30000UL) {
      wifiRetryBackoffMs = min(30000UL, wifiRetryBackoffMs * 2UL);
    }
  }
}

// ==============================================================================
// ENVIO HTTPS PARA SUPABASE RPC (SEM BLOQUEAR CONTAGEM DE PULSOS)
// ==============================================================================
enum SendOutcome {
  SEND_OK,
  SEND_RETRY,
  SEND_DROP
};

SendOutcome sendSampleToSupabase(const TelemetrySample& sample) {
  if (WiFi.status() != WL_CONNECTED) {
    return SEND_RETRY;
  }

  char cleanSsid[64];
  char cleanName[80];
  char cleanIp[32];
  char cleanToken[128];
  char cleanFirmware[32];
  sanitizeJsonString(WiFi.SSID().c_str(), cleanSsid, sizeof(cleanSsid));
  sanitizeJsonString(DEVICE_NAME, cleanName, sizeof(cleanName));
  sanitizeJsonString(WiFi.localIP().toString().c_str(), cleanIp, sizeof(cleanIp));
  sanitizeJsonString(DEVICE_INGEST_TOKEN, cleanToken, sizeof(cleanToken));
  sanitizeJsonString(FIRMWARE_VERSION, cleanFirmware, sizeof(cleanFirmware));

  char baseUrl[192];
  snprintf(baseUrl, sizeof(baseUrl), "%s", SUPABASE_URL);
  size_t urlLen = strlen(baseUrl);
  while (urlLen > 0 && baseUrl[urlLen - 1] == '/') {
    baseUrl[--urlLen] = '\0';
  }

  char endpoint[256];
  snprintf(endpoint, sizeof(endpoint), "%s/rest/v1/rpc/ingest_telemetria_wifi", baseUrl);

  char tsJsonField[56];
  if (sample.timestampIso[0] != '\0') {
    snprintf(tsJsonField, sizeof(tsJsonField), "\"%s\"", sample.timestampIso);
  } else {
    snprintf(tsJsonField, sizeof(tsJsonField), "null");
  }

  char payload[768];
  snprintf(
    payload,
    sizeof(payload),
    "{\"p_device_token\":\"%s\",\"p_device_id\":\"%s\",\"p_device_name\":\"%s\","
    "\"p_vazao_lmin\":%.2f,\"p_litros_totais\":%.2f,\"p_status\":\"%s\","
    "\"p_ssid\":\"%s\",\"p_rssi\":%d,\"p_ip_local\":\"%s\","
    "\"p_firmware\":\"%s\",\"p_timestamp\":%s}",
    cleanToken,
    deviceMacId,
    cleanName,
    sample.flowRateLmin,
    sample.totalLiters,
    sample.status,
    cleanSsid,
    WiFi.RSSI(),
    cleanIp,
    cleanFirmware,
    tsJsonField
  );

  WiFiClientSecure client;
  client.setInsecure();

  HTTPClient http;
  http.setConnectTimeout(4000);
  http.setTimeout(5000);

  if (!http.begin(client, endpoint)) {
    Serial.println("[SGH-SUPABASE] Falha ao iniciar sessao HTTPS.");
    return SEND_RETRY;
  }

  http.addHeader("Content-Type", "application/json");
  http.addHeader("apikey", SUPABASE_ANON_KEY);
  http.addHeader("Authorization", String("Bearer ") + SUPABASE_ANON_KEY);

  int httpCode = http.POST((uint8_t*)payload, strlen(payload));
  String responseBody = http.getString();
  http.end();

  if (httpCode >= 200 && httpCode < 300) {
    lastSuccessfulSendMillis = millis();
    Serial.printf("[SGH-SUPABASE] Sync OK (HTTP %d) | Vazao: %.2f L/min | Total: %.2f L | Fila: %u\n",
                  httpCode, sample.flowRateLmin, sample.totalLiters, (unsigned int)queueCount);
    return SEND_OK;
  }

  if (httpCode == 400 || httpCode == 401 || httpCode == 403 || httpCode == 404) {
    Serial.printf("[SGH-SUPABASE] Erro permanente HTTP %d: %s\n", httpCode, responseBody.c_str());
    return SEND_DROP;
  }

  Serial.printf("[SGH-SUPABASE] Falha temporaria (HTTP %d: %s). Amostra mantida na fila.\n",
                httpCode, http.errorToString(httpCode).c_str());
  return SEND_RETRY;
}

void flushRetryQueue() {
  if (WiFi.status() != WL_CONNECTED || queueCount == 0) {
    return;
  }

  // Envia no máximo 3 amostras pendentes por ciclo para manter loop responsivo
  for (int i = 0; i < 3 && queueCount > 0; i++) {
    TelemetrySample pending;
    if (!peekSample(pending)) break;

    SendOutcome outcome = sendSampleToSupabase(pending);
    if (outcome == SEND_OK || outcome == SEND_DROP) {
      popSample();
    } else {
      retryQueue[queueHead].retries++;
      if (retryQueue[queueHead].retries >= 10) {
        popSample();
      }
      break;
    }
  }
}

// ==============================================================================
// SETUP E LOOP PRINCIPAL
// ==============================================================================
void setup() {
  Serial.begin(115200);
  delay(100);

  WiFi.mode(WIFI_STA);
  WiFi.persistent(false);
  WiFi.setAutoReconnect(true);

  String mac = WiFi.macAddress();
  snprintf(deviceMacId, sizeof(deviceMacId), "%s", mac.c_str());

  pinMode(SENSOR_PIN, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(SENSOR_PIN), onFlowPulse, FALLING);

  lastSampleMillis = millis();
  lastSuccessfulSendMillis = millis();

  Serial.println("\n[SGH] ESP32 Wi-Fi + Supabase inicializado.");
  Serial.printf("[SGH] Device ID (MAC): %s\n", deviceMacId);
  manageWifiConnection(millis());
}

void loop() {
  unsigned long nowMs = millis();

  // Mantém Wi-Fi conectado sem travar o loop
  manageWifiConnection(nowMs);

  unsigned long elapsedMs = nowMs - lastSampleMillis;
  if (elapsedMs >= SEND_INTERVAL_MS) {
    uint32_t pulses = 0;
    portENTER_CRITICAL(&pulseSpinlock);
    pulses = pulseCounter;
    pulseCounter = 0;
    portEXIT_CRITICAL(&pulseSpinlock);

    lastSampleMillis = nowMs;

    float deltaSec = (float)elapsedMs / 1000.0f;
    float freqHz = deltaSec > 0.0f ? ((float)pulses / deltaSec) : 0.0f;
    float flowRateLmin = freqHz > 0.0f ? (freqHz / CALIBRATION_FACTOR) : 0.0f;

    // Filtro contra 1 pulso espúrio residual
    if (pulses <= 1 && flowRateLmin < 0.15f) {
      flowRateLmin = 0.0f;
    }

    float incLiters = (flowRateLmin / 60.0f) * deltaSec;
    totalLitersAccumulated += incLiters;

    bool hasActiveFlow = flowRateLmin > 0.05f;
    bool heartbeatDue = (nowMs - lastSuccessfulSendMillis) >= HEARTBEAT_INTERVAL_MS;

    if (hasActiveFlow || heartbeatDue) {
      TelemetrySample sample;
      sample.flowRateLmin = flowRateLmin;
      sample.totalLiters = totalLitersAccumulated;
      snprintf(sample.status, sizeof(sample.status), "%s",
               flowRateLmin > MAX_FLOW_ALERT_LMIN ? "alerta_fluxo_alto" : "normal");
      formatUtcTimestamp(sample.timestampIso, sizeof(sample.timestampIso));
      sample.retries = 0;

      enqueueSample(sample);
      flushRetryQueue();
    } else if (queueCount > 0) {
      flushRetryQueue();
    }
  }
}
