/**
 * RemoteClaude 开机器（docs/14、协议文档 2.12）
 *
 * 一直通着电、连着家里的 Wi-Fi，经 WebSocket 连着 RemoteClaude 的信令服务器。
 * 手机上点"开机"时服务器发来 { type: "wake", req, host, macs }，这里在局域网里广播网络唤醒包（Wake-on-LAN 魔术包），
 * 回 { type: "wake-result", req, ok }。电脑开没开起来，看它的被控端什么时候上线。
 *
 * 第一次用（还没有令牌）时开一个 Wi-Fi 热点 RC-Waker-XXXX，手机连上后在弹出的页面里填家里的 Wi-Fi、服务器地址和配对码；
 * 连上服务器后用配对码换一个长期的令牌（pair → pair-ok），存在闪存里，之后用令牌连（auth）。
 *
 * 指示灯：快闪是配网模式（热点开着），慢闪是在连 Wi-Fi 或服务器，常亮是在线，闪两下停一下是出错停住了（看串口日志）。
 * 按键（板上的 BOOT 键）：运行中长按 5 秒回到配网模式（令牌留着，配对码不填就还用原来的）；
 * 通电时一直按着 5 秒是恢复出厂：忘掉 Wi-Fi、服务器和令牌。
 */
#include <Arduino.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <WiFiManager.h>
#include <WebSocketsClient.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <time.h>

#include "roots.h"

#ifndef WAKER_VERSION
#define WAKER_VERSION "dev"
#endif
#ifndef LED_PIN
#define LED_PIN -1
#endif
#ifndef LED_ACTIVE_LOW
#define LED_ACTIVE_LOW 0
#endif
#ifndef BUTTON_PIN
#define BUTTON_PIN 0
#endif
// WIFI_TX_POWER（可选）：Wi-Fi 发射功率上限，写 WIFI_POWER_8_5dBm 这样的名字（platformio.ini 里配）。不定义就是芯片默认的满功率
// WAKER_DEBUG（可选）：定义了就让 WiFiManager 往串口打它自己的日志（配网页的请求、连 Wi-Fi 的过程和结果），查问题时临时加；
// 还能从串口敲一个字符模拟掉线（见 debugCommand）
// WIFI_RETRY_MS、OFFLINE_RESTART_MS（可选）：下面两个兜底的时间，验证时可以改短
#ifndef WIFI_RETRY_MS
#define WIFI_RETRY_MS 30000UL  // Wi-Fi 一直没连上：每 30 秒主动重连一次（自带的自动重连有些断开原因不管）
#endif
#ifndef OFFLINE_RESTART_MS
#define OFFLINE_RESTART_MS (5UL * 60 * 1000)  // 连续 5 分钟没在线（开机起、或上次在线起）：重启
#endif

static const char *CLIENT = "esp32-waker/" WAKER_VERSION;
static const int PROTO = 2;
static const uint32_t RECONNECT_MS = 5000;
static const uint32_t LOCKED_RETRY_MS = 15UL * 60 * 1000;   // 服务器说这个 IP 失败太多被锁了：15 分钟后再试
static const uint32_t REPLACED_RETRY_MS = 60UL * 1000;      // 同一台开机器又从别处连上了：别和它抢，1 分钟后再试
static const uint32_t LONG_PRESS_MS = 5000;
static const uint32_t DISCONNECT_LOG_MS = 5000;             // 连不上 Wi-Fi 时断开一个接一个：同一个原因 5 秒内只打一行

enum class Mode { Portal, Connecting, Online, Stopped };

static Mode mode = Mode::Connecting;
static Preferences prefs;
static WiFiManager wm;
static WebSocketsClient ws;
static WiFiUDP udp;

// 存在闪存里的配置（Preferences 的 "waker" 命名空间）
static String server;   // 服务器地址，写法同手机 App 登录页：rc.example.com，本机测试 http://192.168.1.5:8787
static String token;    // 配对后服务器发的令牌
static String code;     // 还没用掉的配对码（配好就删）
static String name;     // 显示在手机上的名字

static String deviceId;      // esp32-<芯片 MAC>，同一块板子不变
static String apName;        // 配网热点的名字
static bool wsStarted = false;
static String portalNotice;  // 配网页上方的提示（配对码不对、被移除了……）
static bool portalWanted = false;  // 在回调里决定要回配网模式，到 loop 里再做

// 掉线兜底（都只在 loop 和它调的回调里读写）
static uint32_t offlineSince = 0;    // 不在线计时的起点：在线、配网模式时每圈刷新；开机、服务器让等时也重置
static uint32_t offlineExtraMs = 0;  // 服务器让等（locked、replaced）时多给的时间，auth-ok 后清零
static bool wifiDown = false;        // 上一圈 Wi-Fi 没连着
static uint32_t wifiDownSince = 0;   // 这次 Wi-Fi 断开是从什么时候起
static uint32_t wifiRetryAt = 0;     // 上次主动重连（或发现断开）的时间
#ifdef WAKER_DEBUG
static bool debugNoWifi = false;     // 调试命令 W：断开 Wi-Fi 后不让它连回来，等到期重启
#endif

// 配网页上的输入框。WiFiManager 只存指针，这几个对象要一直活着。
// 页面上方的提示是一段自定义 HTML：WiFiManager 存的是 noticeBuf 的地址、出页面时才读，改 noticeBuf 的内容就行。
// 放得下一行红字（出错时，服务器地址最长 120 字节也算上）加一行灰字的填写说明，中文一个字占 3 字节
static char noticeBuf[640];
// SSID 一栏空着就点 Save 时，WiFiManager 页面照样显示 Saved，其实什么也没做（一直留在配网模式）。
// 用户真机上（2026-12-10）点列表里的 Wi-Fi 没能把名字填进 SSID 框，要手动输入
static const char PORTAL_HINT[] =
    "SSID 一栏要有家里 Wi-Fi 的名字：点上面的列表会自动填，没填上就手动输入（只能连 2.4G）。再填 Wi-Fi 密码和下面三项，最后点 Save";
static WiFiManagerParameter noticeHtml(noticeBuf);
static WiFiManagerParameter pServer("server", "服务器地址（和手机 App 登录页填的一样，如 rc.example.com）", "", 120);
static WiFiManagerParameter pCode("code", "配对码（手机 App 或网页：设置 → 开机器 → 添加）", "", 12);
static WiFiManagerParameter pName("name", "名字（显示在手机上）", "", 32);

// ---------------------------------------------------------------- 指示灯和按键

static void ledWrite(bool on) {
  if (LED_PIN < 0) return;
  digitalWrite(LED_PIN, (on != (LED_ACTIVE_LOW != 0)) ? HIGH : LOW);
}

static uint32_t flashUntil = 0;  // 发唤醒包时灭一下

static void updateLed() {
  const uint32_t t = millis();
  if (t < flashUntil) return ledWrite(false);
  switch (mode) {
    case Mode::Portal: return ledWrite((t / 150) % 2);
    case Mode::Connecting: return ledWrite((t / 700) % 2);
    case Mode::Online: return ledWrite(true);
    case Mode::Stopped: {
      const uint32_t p = t % 1600;
      return ledWrite(p < 150 || (p >= 300 && p < 450));
    }
  }
}

static bool buttonDown() { return digitalRead(BUTTON_PIN) == LOW; }

// ---------------------------------------------------------------- Wi-Fi 事件

/**
 * Wi-Fi 事件：连上、断开（带原因码）、拿到地址都打到串口，连不上时看原因。
 * 在 arduino_events 任务里调，不在 loop 里；下面几个计数只在这里读写。
 * 定义了 WIFI_TX_POWER 时，每次 STA、热点启动都把发射功率压下来：WiFiManager 会自己切换模式、重启驱动，重启后功率回到默认
 */
static int lastReason = -1;        // 上一行打出来的断开原因
static uint32_t lastReasonAt = 0;  // 打那一行的时间
static uint32_t skippedReasons = 0;  // 之后同样原因的断开没打的次数

static void onWifiEvent(arduino_event_id_t event, arduino_event_info_t info) {
  switch (event) {
#ifdef WIFI_TX_POWER
    case ARDUINO_EVENT_WIFI_STA_START:
    case ARDUINO_EVENT_WIFI_AP_START:
      if (!WiFi.setTxPower((wifi_power_t)WIFI_TX_POWER)) Serial.println("[waker] 设 Wi-Fi 发射功率失败");
      break;
#endif
    case ARDUINO_EVENT_WIFI_STA_CONNECTED: {
      const wifi_event_sta_connected_t &c = info.wifi_sta_connected;
      if (skippedReasons)
        Serial.printf("[waker] Wi-Fi 连上 %.*s，信道 %u（之前同样原因的断开另有 %u 次没打）\n", (int)c.ssid_len,
                      (const char *)c.ssid, (unsigned)c.channel, (unsigned)skippedReasons);
      else Serial.printf("[waker] Wi-Fi 连上 %.*s，信道 %u\n", (int)c.ssid_len, (const char *)c.ssid, (unsigned)c.channel);
      lastReason = -1;  // 连上过，下次断开不管什么原因都打
      skippedReasons = 0;
      break;
    }
    case ARDUINO_EVENT_WIFI_STA_DISCONNECTED: {
      const wifi_event_sta_disconnected_t &d = info.wifi_sta_disconnected;
      const uint32_t now = millis();
      if (d.reason == lastReason && now - lastReasonAt < DISCONNECT_LOG_MS) {
        skippedReasons++;
        break;
      }
      const char *reasonName = WiFi.disconnectReasonName((wifi_err_reason_t)d.reason);
      if (!*reasonName) reasonName = "未知";
      if (skippedReasons)
        Serial.printf("[waker] Wi-Fi 断开 %.*s：原因 %u %s（上一行之后同样的断开另有 %u 次没打）\n", (int)d.ssid_len,
                      (const char *)d.ssid, (unsigned)d.reason, reasonName, (unsigned)skippedReasons);
      else Serial.printf("[waker] Wi-Fi 断开 %.*s：原因 %u %s\n", (int)d.ssid_len, (const char *)d.ssid, (unsigned)d.reason, reasonName);
      lastReason = d.reason;
      lastReasonAt = now;
      skippedReasons = 0;
      break;
    }
    case ARDUINO_EVENT_WIFI_STA_GOT_IP:
      Serial.printf("[waker] Wi-Fi 拿到地址 %s，网关 %s，信号 %d dBm\n", IPAddress(info.got_ip.ip_info.ip.addr).toString().c_str(),
                    IPAddress(info.got_ip.ip_info.gw.addr).toString().c_str(), (int)WiFi.RSSI());
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------- 配置

static void loadSettings() {
  prefs.begin("waker", true);
  server = prefs.getString("server", "");
  token = prefs.getString("token", "");
  code = prefs.getString("code", "");
  name = prefs.getString("name", "");
  prefs.end();
}

static void saveString(const char *key, const String &value) {
  prefs.begin("waker", false);
  if (value.length()) prefs.putString(key, value);
  else prefs.remove(key);
  prefs.end();
}

static void factoryReset() {
  Serial.println("[waker] 恢复出厂：忘掉 Wi-Fi、服务器和令牌");
  prefs.begin("waker", false);
  prefs.clear();
  prefs.end();
  wm.resetSettings();
  delay(300);
  ESP.restart();
}

// ---------------------------------------------------------------- 配网

static void startPortal(const String &notice) {
  if (wsStarted) {
    ws.disconnect();
    wsStarted = false;
  }
  mode = Mode::Portal;
  portalWanted = false;
  // 出错时先一行红字；填写说明每次都有（回到配网页后也得重新点 Wi-Fi、填密码，Save 才算数）
  if (notice.length())
    snprintf(noticeBuf, sizeof noticeBuf, "<p style='color:#c0392b'>%s</p><p style='color:#666'>%s</p>", notice.c_str(),
             PORTAL_HINT);
  else snprintf(noticeBuf, sizeof noticeBuf, "<p style='color:#666'>%s</p>", PORTAL_HINT);
  pServer.setValue(server.c_str(), 120);
  pCode.setValue("", 12);
  pName.setValue(name.c_str(), 32);
  Serial.printf("[waker] 配网模式：连热点 %s，打开 192.168.4.1。%s\n", apName.c_str(), notice.c_str());
  wm.startConfigPortal(apName.c_str());
}

/** 配网页保存、连上了 Wi-Fi */
static void portalDone() {
  String s = String(pServer.getValue());
  s.trim();
  String c = String(pCode.getValue());
  c.trim();
  String n = String(pName.getValue());
  n.trim();
  // 填了新配对码，或者换了服务器：原来的令牌不要了，下次连上用配对码换新的。
  // 不然会先拿旧令牌去鉴权，失败后清掉令牌又回到配网页，得再填一遍
  if ((c.length() || (s.length() && s != server)) && token.length()) {
    token = "";
    saveString("token", "");
    Serial.println("[waker] 换了服务器或填了配对码：旧令牌不用了");
  }
  if (s.length()) {
    server = s;
    saveString("server", server);
  }
  if (n.length()) {
    name = n;
    saveString("name", name);
  }
  if (c.length()) {
    code = c;
    saveString("code", code);
  }
  Serial.printf("[waker] 配网完成：Wi-Fi %s，服务器 %s，%s\n", WiFi.SSID().c_str(), server.c_str(),
                c.length() ? "填了配对码" : (token.length() ? "沿用原来的令牌" : "没填配对码"));
  if (!server.length()) return startPortal("请填服务器地址");
  if (!token.length() && !code.length()) return startPortal("还没配对：请填手机上拿到的配对码");
  mode = Mode::Connecting;
}

// ---------------------------------------------------------------- 网络唤醒

static bool parseMac(const char *s, uint8_t mac[6]) {
  if (!s) return false;
  unsigned v[6];
  if (sscanf(s, "%2x:%2x:%2x:%2x:%2x:%2x", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]) != 6) return false;
  for (int i = 0; i < 6; i++) mac[i] = (uint8_t)v[i];
  return true;
}

/** 魔术包：6 个 0xFF，再把网卡地址重复 16 遍。发给全网广播和本网段广播，端口 9 和 7，各发 3 次 */
static bool sendMagic(const uint8_t mac[6]) {
  uint8_t pkt[102];
  memset(pkt, 0xFF, 6);
  for (int i = 0; i < 16; i++) memcpy(pkt + 6 + i * 6, mac, 6);
  const IPAddress targets[2] = {IPAddress(255, 255, 255, 255), WiFi.broadcastIP()};
  const uint16_t ports[2] = {9, 7};
  bool ok = false;
  for (int round = 0; round < 3; round++) {
    for (const IPAddress &ip : targets) {
      for (uint16_t port : ports) {
        if (udp.beginPacket(ip, port)) {
          udp.write(pkt, sizeof pkt);
          if (udp.endPacket()) ok = true;
        }
      }
    }
    delay(30);
  }
  return ok;
}

// ---------------------------------------------------------------- 信令

static void sendJson(JsonDocument &doc) {
  String s;
  serializeJson(doc, s);
  ws.sendTXT(s);
}

/** 连上服务器：有令牌就鉴权，没有就用配对码换 */
static void sendHello() {
  JsonDocument doc;
  if (token.length()) {
    doc["type"] = "auth";
    doc["role"] = "waker";
    doc["token"] = token;
  } else {
    doc["type"] = "pair";
    doc["code"] = code;
    doc["deviceId"] = deviceId;
    doc["deviceName"] = name;
  }
  doc["proto"] = PROTO;
  doc["client"] = CLIENT;
  sendJson(doc);
}

static void onWake(JsonDocument &doc) {
  const char *req = doc["req"] | "";
  int sent = 0;
  int count = 0;
  for (JsonVariant v : doc["macs"].as<JsonArray>()) {
    uint8_t mac[6];
    if (!parseMac(v.as<const char *>(), mac)) continue;
    count++;
    if (sendMagic(mac)) sent++;
  }
  flashUntil = millis() + 400;
  Serial.printf("[waker] 开机：%d 个网卡地址，发出 %d 个\n", count, sent);
  JsonDocument out;
  out["type"] = "wake-result";
  out["req"] = req;
  out["ok"] = sent > 0;
  if (!sent) out["code"] = count ? "send-failed" : "no-mac";
  sendJson(out);
}

static void onText(uint8_t *payload, size_t length) {
  JsonDocument doc;
  if (deserializeJson(doc, payload, length)) return;
  const String type = doc["type"] | "";

  if (type == "wake") return onWake(doc);

  if (type == "pair-ok") {
    token = doc["token"] | "";
    const char *n = doc["name"] | "";
    if (*n) name = n;
    code = "";
    saveString("token", token);
    saveString("code", "");
    saveString("name", name);
    Serial.printf("[waker] 配对成功：%s\n", name.c_str());
    return;
  }

  if (type == "auth-ok") {
    mode = Mode::Online;
    offlineExtraMs = 0;
    ws.setReconnectInterval(RECONNECT_MS);
    Serial.printf("[waker] 已上线：%s\n", (const char *)(doc["name"] | ""));
    return;
  }

  if (type == "pair-fail" || type == "auth-fail") {
    const String reason = doc["reason"] | "";
    Serial.printf("[waker] %s：%s\n", type.c_str(), reason.c_str());
    if (reason == "locked") {
      // 这个 IP 失败太多被服务器锁了：等 15 分钟，别越试越久
      ws.setReconnectInterval(LOCKED_RETRY_MS);
      // 等的这段不算掉线：从现在起再过 15 分钟 + 5 分钟还没上线才重启
      offlineSince = millis();
      offlineExtraMs = LOCKED_RETRY_MS;
      return;
    }
    if (reason == "bad-proto" || reason == "unsupported") {
      Serial.println("[waker] 服务器版本和固件对不上，停住。升级服务器或固件后重新通电");
      mode = Mode::Stopped;
      return;
    }
    if (type == "pair-fail") {
      code = "";
      saveString("code", "");
      portalNotice = reason == "bad-code" ? String("配对码不对或过期了：在手机上重新拿一个") : String("配对失败（") + reason + "）";
    } else {
      // 令牌作废了：在手机上被移除、账号重置了密码，或者同一块板子又配了一次
      token = "";
      saveString("token", "");
      portalNotice = "这台开机器已被移除或要重新配对：在手机上拿一个新的配对码";
    }
    portalWanted = true;
    return;
  }

  if (type == "replaced") {
    Serial.println("[waker] 同一台开机器又从别处连上了，1 分钟后再试");
    ws.setReconnectInterval(REPLACED_RETRY_MS);
    offlineSince = millis();
    offlineExtraMs = REPLACED_RETRY_MS;
    return;
  }
}

static void onWsEvent(WStype_t type, uint8_t *payload, size_t length) {
  switch (type) {
    case WStype_CONNECTED:
      Serial.println("[waker] 连上服务器");
      sendHello();
      break;
    case WStype_DISCONNECTED:
      if (mode == Mode::Online) {
        mode = Mode::Connecting;
        Serial.println("[waker] 和服务器断开了，稍后重连");
      }
      break;
    case WStype_TEXT:
      onText(payload, length);
      break;
    default:
      break;
  }
}

/** 服务器地址：rc.example.com、https://rc.example.com、wss://…/ws 都算加密连接（443）；http://、ws:// 开头的不加密 */
static bool parseServer(String s, bool &secure, String &host, uint16_t &port) {
  s.trim();
  secure = true;
  const int p = s.indexOf("://");
  if (p >= 0) {
    String scheme = s.substring(0, p);
    scheme.toLowerCase();
    if (scheme == "http" || scheme == "ws") secure = false;
    else if (scheme != "https" && scheme != "wss") return false;
    s = s.substring(p + 3);
  }
  const int slash = s.indexOf('/');
  if (slash >= 0) s = s.substring(0, slash);
  port = secure ? 443 : 80;
  const int colon = s.lastIndexOf(':');
  if (colon > 0) {
    port = (uint16_t)s.substring(colon + 1).toInt();
    s = s.substring(0, colon);
  }
  host = s;
  return host.length() > 0 && port > 0;
}

/** 校验证书前先对时：mbedTLS 开了有效期检查时，没对时的芯片以为现在是 1970 年 */
static void syncTime() {
  configTime(0, 0, "ntp.aliyun.com", "pool.ntp.org", "time.cloudflare.com");
  const uint32_t start = millis();
  while (time(nullptr) < 1700000000 && millis() - start < 10000) delay(200);
  Serial.printf("[waker] 对时%s\n", time(nullptr) >= 1700000000 ? "完成" : "没成功，先照样连");
}

static void startWs() {
  bool secure;
  String host;
  uint16_t port;
  if (!parseServer(server, secure, host, port)) {
    startPortal("服务器地址看不懂：" + server);
    return;
  }
  if (secure) syncTime();
  Serial.printf("[waker] 连服务器 %s://%s:%u/ws\n", secure ? "wss" : "ws", host.c_str(), port);
  if (secure) ws.beginSslWithCA(host.c_str(), port, "/ws", ROOT_CAS, "");
  else ws.begin(host.c_str(), port, "/ws", "");
  ws.onEvent(onWsEvent);
  ws.setReconnectInterval(RECONNECT_MS);
  // 服务器每 30 秒 ping 一次；这边也 ping，断网后最多一分钟发现、重连
  ws.enableHeartbeat(20000, 10000, 3);
  wsStarted = true;
  mode = Mode::Connecting;
}

// ---------------------------------------------------------------- 掉线兜底

/** 连续 OFFLINE_RESTART_MS（服务器让等时再加上等的时间）没在线就重启。在线时每圈刷新起点，不会触发 */
static void checkOffline() {
  const uint32_t now = millis();
  if (mode == Mode::Online) {
    offlineSince = now;
    return;
  }
  if (now - offlineSince < OFFLINE_RESTART_MS + offlineExtraMs) return;
  Serial.printf("[waker] %u 秒没在线（Wi-Fi %s），重启\n", (unsigned)((now - offlineSince) / 1000),
                WiFi.status() == WL_CONNECTED ? "连着" : "没连上");
  Serial.flush();
  delay(100);
  ESP.restart();
}

/** Wi-Fi 一直没连上：每 WIFI_RETRY_MS 主动重连一次。刚断开、刚重连的那 WIFI_RETRY_MS 内不动它，免得打断正在进行的连接 */
static void retryWifi() {
  const uint32_t now = millis();
  if (!wifiDown) {
    wifiDown = true;
    wifiDownSince = now;
    wifiRetryAt = now;
    return;
  }
  if (now - wifiRetryAt < WIFI_RETRY_MS) return;
  wifiRetryAt = now;
#ifdef WAKER_DEBUG
  if (debugNoWifi) {
    Serial.printf("[waker] 调试：Wi-Fi 断开 %u 秒，不重连，等到期重启\n", (unsigned)((now - wifiDownSince) / 1000));
    return;
  }
#endif
  Serial.printf("[waker] Wi-Fi 断开 %u 秒还没连上，主动重连\n", (unsigned)((now - wifiDownSince) / 1000));
  // reconnect 只是断开再连（不动存着的配置）；STA 没开着时它会失败，再用 begin（会把 STA 打开）
  if (!WiFi.reconnect()) WiFi.begin();
}

#ifdef WAKER_DEBUG
/** 调试用：串口敲一个字符模拟掉线。w 断 Wi-Fi 一次，W 断 Wi-Fi 且不让连回来，s 只断服务器，? 看状态 */
static void debugCommand() {
  while (Serial.available()) {
    const int c = Serial.read();
    if (c == '?') {
      Serial.printf("[waker] 调试：模式 %d（0 配网 1 连接中 2 在线 3 停住），Wi-Fi %s，%u 秒没在线，到 %u 秒重启\n", (int)mode,
                    WiFi.status() == WL_CONNECTED ? "连着" : "没连上",
                    mode == Mode::Online ? 0u : (unsigned)((millis() - offlineSince) / 1000),
                    (unsigned)((OFFLINE_RESTART_MS + offlineExtraMs) / 1000));
      continue;
    }
    if (c != 'w' && c != 'W' && c != 's') continue;
    if (mode == Mode::Portal || mode == Mode::Stopped) {
      Serial.println("[waker] 调试：配网模式或停住时不做");
      continue;
    }
    if (c == 's') {
      Serial.println("[waker] 调试：断开服务器连接（应该过几秒自己重连）");
      if (wsStarted) ws.disconnect();
      continue;
    }
    debugNoWifi = c == 'W';
    Serial.println(debugNoWifi ? "[waker] 调试：断开 Wi-Fi，不再重连（应该到期自己重启）"
                               : "[waker] 调试：断开 Wi-Fi 一次（应该过一会儿主动重连）");
    // 主动断开（原因 ASSOC_LEAVE），自带的自动重连不管这种，只能靠 retryWifi
    WiFi.disconnect();
  }
}
#endif

// ---------------------------------------------------------------- 主流程

void setup() {
  Serial.begin(115200);
  delay(200);
  if (LED_PIN >= 0) pinMode(LED_PIN, OUTPUT);
  pinMode(BUTTON_PIN, INPUT_PULLUP);
  ledWrite(false);

  // 要在第一次 WiFi.mode() 之前注册：STA 启动事件来得早，晚了发射功率就漏设了
  WiFi.onEvent(onWifiEvent);
  WiFi.mode(WIFI_STA);
  const uint64_t m = ESP.getEfuseMac();
  char id[24];
  snprintf(id, sizeof id, "esp32-%02x%02x%02x%02x%02x%02x", (uint8_t)m, (uint8_t)(m >> 8), (uint8_t)(m >> 16),
           (uint8_t)(m >> 24), (uint8_t)(m >> 32), (uint8_t)(m >> 40));
  deviceId = id;
  apName = "RC-Waker-" + deviceId.substring(deviceId.length() - 4);
  Serial.printf("\n[waker] %s 启动，编号 %s\n", CLIENT, deviceId.c_str());
#ifdef WIFI_TX_POWER
  Serial.printf("[waker] Wi-Fi 发射功率限制在 %.1f dBm\n", (int)WIFI_TX_POWER / 4.0);
#endif

  // 通电时一直按着 BOOT 键 5 秒：恢复出厂
  if (buttonDown()) {
    const uint32_t start = millis();
    while (buttonDown() && millis() - start < LONG_PRESS_MS) {
      ledWrite((millis() / 80) % 2);
      delay(10);
    }
    if (buttonDown()) factoryReset();
  }

  loadSettings();
  if (!name.length()) name = "开机器 " + deviceId.substring(deviceId.length() - 4);

#ifdef WAKER_DEBUG
  // 详细一级才有"连 Wi-Fi 的结果是什么状态"那一行（默认一级只说成功、失败）
  wm.setDebugOutput(true, WM_DEBUG_VERBOSE);
#else
  wm.setDebugOutput(false);
#endif
  wm.setTitle("RemoteClaude 开机器");
  wm.setConfigPortalBlocking(false);
  // Wi-Fi 密码填错时配网页留着，让用户再填（不设 setBreakAfterConfig）
  wm.setConnectTimeout(30);
  // 不放"exit"：它会关掉热点，可这边还停在配网模式（灯快闪），只能长按键或重新通电才回得来
  std::vector<const char *> menu = {"wifi"};
  wm.setMenu(menu);
  wm.addParameter(&noticeHtml);
  wm.addParameter(&pServer);
  wm.addParameter(&pCode);
  wm.addParameter(&pName);

  WiFi.setHostname(apName.c_str());
  WiFi.setAutoReconnect(true);
  if (!wm.getWiFiIsSaved() || !server.length() || (!token.length() && !code.length())) {
    startPortal("");
    return;
  }
  WiFi.begin();
  mode = Mode::Connecting;
  offlineSince = millis();
}

void loop() {
  updateLed();
#ifdef WAKER_DEBUG
  debugCommand();
#endif

  // 运行中长按 BOOT 键 5 秒：回到配网模式
  static uint32_t pressedAt = 0;
  if (buttonDown()) {
    if (!pressedAt) pressedAt = millis();
    if (millis() - pressedAt >= LONG_PRESS_MS && mode != Mode::Portal) {
      pressedAt = 0;
      startPortal("");
      return;
    }
  } else {
    pressedAt = 0;
  }

  if (mode == Mode::Portal) {
    // 配网模式不算掉线：离开时从头计时，Wi-Fi 断开也从头算
    offlineSince = millis();
    wifiDown = false;
    if (wm.process()) portalDone();
    return;
  }
  if (portalWanted) {
    startPortal(portalNotice);
    return;
  }
  if (mode == Mode::Stopped) return;
  checkOffline();
  if (WiFi.status() != WL_CONNECTED) {
    if (mode == Mode::Online) mode = Mode::Connecting;
    retryWifi();
    return;
  }
  wifiDown = false;
  if (!wsStarted) startWs();
  ws.loop();
}
