# SGH — Sistema de Gerenciamento Hidráulico

Sistema para **monitoramento de vazão de água em tempo real**, cálculo de consumo acumulado, estimativa financeira de custos e **detecção inteligente de vazamentos**, operando exclusivamente via **Wi-Fi** com microcontroladores **ESP32** integrados ao **Supabase (PostgreSQL + RLS + Realtime)**.

---

## 1. Arquitetura do Sistema (ESP32 → Wi-Fi → Supabase → Interface Web)

```
[ Sensor de Vazão YF-S201 / TF-S201 ]
        │ Pulsos por Efeito Hall (5V com Divisor Resistivo para 3.3V)
        ▼
[ ESP32 (GPIO 4 — Interrupção de Borda de Subida) ]
        │ Wi-Fi (HTTPS + NTP UTC + Fila Circular de Reenvio em RAM)
        ▼
[ Supabase PostgreSQL + Realtime + RPC ]
   ├── public.ingest_telemetria_wifi()  (Valida hash SHA-256 do DEVICE_INGEST_TOKEN)
   ├── Tabelas: dispositivos, leituras, alertas, configuracoes, eventos_sistema, users
   ├── Row Level Security (RLS)         (Leitura via JWT autenticado; users restrito ao servidor)
   └── Supabase Realtime                (postgres_changes automático no navegador)
        │
        ▼
[ Backend Node.js / Express + Frontend Web ]
   ├── Autenticação scrypt + HMAC + emissão de sessão JWT limitada para Realtime
   ├── Motor de Detecção de Vazamentos e Análise Hidráulica/Financeira
   ├── Painel de Monitoramento (dashboard.html)
   └── Central ESP32 Wi-Fi & Supabase (dispositivos.html)
```

---

## 2. Esquema Elétrico e Ligação do Sensor ao ESP32

O sensor de vazão (YF-S201 / TF-S201) opera tipicamente com alimentação de 5V. Como os pinos GPIO do ESP32 toleram no máximo 3.3V, utilize um divisor de tensão resistivo no fio de sinal:

| Sensor YF-S201 / TF-S201 | Pino no ESP32 DevKit | Função / Observação |
|---|---|---|
| **Fio Vermelho (VCC)** | **VIN** ou **5V** | Alimentação do sensor (5V) |
| **Fio Preto (GND)** | **GND** | Referência comum de terra |
| **Fio Amarelo (Sinal de Pulso)** | **GPIO 4** (via divisor) | Pulsos de onda quadrada por efeito Hall |

```
Sinal do Sensor (5V) ────[ R1: 1kΩ ou 10kΩ ]────┬────> GPIO 4 do ESP32
                                                │
                                       [ R2: 2kΩ ou 20kΩ ]
                                                │
                                               GND
```
*Tensão resultante no pino do ESP32:* `Vout = 5V × (2k / (1k + 2k)) = 3.33V`.

---

## 3. Configuração do Banco de Dados (Supabase)

1. Crie um projeto no **Supabase**.
2. Abra o **SQL Editor** do projeto e execute integralmente o script `supabase/schema.sql`.
   - Ele cria as tabelas `users`, `configuracoes`, `dispositivos`, `leituras`, `alertas` e `eventos_sistema`.
   - Ativa **RLS** em todas as tabelas e publica `dispositivos`, `leituras`, `alertas` e `configuracoes` no canal `supabase_realtime`.
   - Cria a função RPC `public.ingest_telemetria_wifi(...)` (`SECURITY DEFINER`) para ingestão direta e segura do ESP32 via Wi-Fi usando apenas a `SUPABASE_ANON_KEY` e o `DEVICE_INGEST_TOKEN`.

---

## 4. Variáveis de Ambiente

Copie `.env.example` para `.env` (ou configure diretamente no painel da Vercel):

```bash
cp .env.example .env
```

Variáveis principais:
- `SUPABASE_URL`: URL do projeto Supabase (`https://...supabase.co`)
- `SUPABASE_ANON_KEY`: chave pública `anon` do projeto (usada pelo navegador e pelo firmware junto à autenticação JWT / token de dispositivo)
- `SUPABASE_SECRET_KEY`: chave `service_role` do Supabase (**exclusiva do backend Node.js**, nunca exposta no frontend ou no ESP32)
- `SESSION_SECRET`: segredo aleatório forte para assinatura HMAC das sessões HTTP
- `DEVICE_INGEST_TOKEN`: token secreto compartilhado com os dispositivos ESP32 (armazenado como hash SHA-256 em `configuracoes`)
- `MASTER_RECOVERY_KEY`: chave mestra opcional para recuperação de senha na tela de login
- `DEVICE_OFFLINE_TIMEOUT_SEC`: janela máxima sem envio Wi-Fi (em segundos, padrão `20`) antes de marcar o ESP32 como desconectado

> **Nota de segurança:** Não há usuários padrão com senha fixa no código. Quando o banco estiver vazio, o primeiro usuário criado na tela `Criar conta` recebe automaticamente o perfil `admin` (ou defina `ADMIN_USERNAME` e `ADMIN_PASSWORD_DEFAULT` no ambiente).

---

## 5. Configuração e Gravação do Firmware ESP32 (Wi-Fi)

1. Copie `firmware/config.example.h` para `firmware/config.h`:
   - `WIFI_SSID` e `WIFI_PASSWORD`
   - `SUPABASE_URL`, `SUPABASE_ANON_KEY` e `SGH_DEVICE_TOKEN` (ou `SGH_BACKEND_INGEST_URL` apontando para `/api/telemetria/leitura`)
   - `CALIBRATION_FACTOR` (padrão `7.5` para YF-S201) e `DEVICE_ALIAS`
2. Abra `firmware/sgh_esp32.ino` na **Arduino IDE 2.x** (com o pacote `esp32` da Espressif instalado).
3. Carregue na placa **ESP32 Dev Module**.
4. Recursos embutidos no firmware:
   - Identificador único dinâmico via endereço MAC (`WiFi.macAddress()`).
   - Reconexão Wi-Fi não bloqueante via máquina de estados (`millis()`) com backoff exponencial.
   - Sincronização de horário UTC via NTP para timestamps reais.
   - Fila circular em RAM (`60` posições) para reenvio automático em caso de perda temporária de Wi-Fi.

---

## 6. Execução e Testes

Instale as dependências e inicie o servidor:

```bash
npm install
npm run dev
```

Para executar a suíte de testes automatizados e validação de tipos:

```bash
npm test
npm run lint
npm run build
```

---

## 7. Endpoints da API REST

| Método | Endpoint | Autenticação | Descrição |
|---|---|---|---|
| `GET` | `/api/saude` | Pública | Estado do backend e conectividade com o Supabase |
| `GET` | `/api/config/public` | Pública | Retorna apenas `supabaseUrl` e `supabaseAnonKey` |
| `POST` | `/api/login` | Pública | Autenticação com rate limiting contra força bruta |
| `POST` | `/api/registro` | Pública | Criação de conta (`admin` para o primeiro usuário do sistema) |
| `POST` | `/api/recuperar-conta` | Pública | Redefinição via `MASTER_RECOVERY_KEY` (rate limited) |
| `GET` | `/api/sessao` | Sessão HTTP | Valida sessão e emite tokens JWT para Supabase Realtime |
| `POST` | `/api/logout` | Sessão HTTP | Encerra sessão do usuário |
| `POST` | `/api/telemetria/leitura` | `X-Device-Token` | Ingestão alternativa de leitura Wi-Fi do ESP32 pelo backend |
| `GET` | `/api/status` | Sessão HTTP | Vazão, volume acumulado, custo, dispositivo Wi-Fi e sincronização |
| `GET` | `/api/historico` | Sessão HTTP | Histórico paginado de leituras persistidas no Supabase |
| `GET` | `/api/alertas` | Sessão HTTP | Alertas ativos e histórico de incidentes |
| `POST` | `/api/alertas/:id/reconhecer` | Sessão HTTP | Marca alerta como reconhecido ou resolvido |
| `GET` | `/api/dispositivos` | Sessão HTTP | Lista dispositivos ESP32 registrados com estado Wi-Fi real |
| `PATCH` | `/api/dispositivos/:id` | Admin | Renomeia dispositivo ESP32 |
| `DELETE` | `/api/dispositivos/:id` | Admin | Remove registro de dispositivo |
| `POST` | `/api/dispositivos/token` | Admin | Gera e rotaciona novo `DEVICE_INGEST_TOKEN` (salvo como SHA-256) |
| `GET` | `/api/configuracoes` | Sessão HTTP | Parâmetros hidráulicos, tarifa e timeout de conexão Wi-Fi |
| `PUT` | `/api/configuracoes` | Admin | Atualiza configurações no Supabase |
| `POST` | `/api/backup` | Admin | Exporta snapshot JSON completo do Supabase |
