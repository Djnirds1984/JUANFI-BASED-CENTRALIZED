// pisonet_nodemcu - the PisoNet coin slot: a coin acceptor's pulse wire, read
// by a NodeMCU and handed to the PC as one byte per coin on the USB serial port.
//
// This folder is the PisoNet firmware and nothing else. It is deliberately not
// part of aircoins-nodemcu (the vendo that talks to the panel over WiFi) or
// JuanFi-nodemcu (the hotspot): a coin reader that depended on the shop network
// would stop selling coins the moment the router or the panel went down.
//
// Why a board instead of the motherboard COM port: a coin acceptor switches its
// pulse output to ground at 5 V or 12 V, and a PC's RS-232 input expects -12 V
// to +12 V. The board costs less than the level-shifting parts, holds the wire
// at 3.3 V with a pull-up, debounces in an interrupt, and needs nothing but the
// USB cable it is powered from. The Windows agent then listens on that COM port
// with "Serial data byte" in the Coin tab - the same setting a USB coin adapter
// uses.
//
// Wiring (through an optocoupler - never put 12 V on a GPIO):
//
//   acceptor PULSE ----[1k]---- PC817 pin 1 (anode)
//   acceptor +12V  ----------- PC817 pin 2 (cathode)      <-- or the acceptor's
//   PC817 pin 4 (collector) -- NodeMCU GPIO (D5 = pin 14)     own +5V, see below
//   PC817 pin 3 (emitter)   -- NodeMCU GND
//   NodeMCU GND --------------- acceptor GND (only if the acceptor's supply
//                               shares the board's ground; with a separate 12 V
//                               supply keep the two grounds apart and let the
//                               optocoupler do the isolation)
//
// The GPIO is INPUT_PULLUP, so the line rests HIGH and a coin pulls it LOW -
// the shop default, "falling". If the acceptor is wired pull-up style instead,
// the board's "rising" or "either" setting covers it without rewiring.
//
// Settings live on the board's own access point (CoinPulse-xxxx, password
// "coinpulse"): it opens for ten minutes after power-up and again on a short
// press of the FLASH button, then the radio switches off and the board only
// counts. There is no shop WiFi login and no panel address, so the coin slot
// keeps working while the router or the panel is down.
//
// Serial output: nothing at all except cfg.pulseByte, one per coin. The PC
// agent matches that byte, so keep COIN_DEBUG at 0 in a shop - any printed text
// would be read as coins.
//
// This is plain C++ rather than an .ino: the Arduino IDE's prototype pass turned
// the page below into errors, and the source has to be one copy, buildable.
// PlatformIO supplies main() and calls setup() and loop() as usual.
#include <Arduino.h>
#include <EEPROM.h>
#include <ESP8266WebServer.h>
#include <ESP8266WiFi.h>

#define FIRMWARE_NAME "CoinPulse"
#define FIRMWARE_VERSION "1.0.0"

// 1 only on the bench. Prints go to the same wire the PC reads.
#define COIN_DEBUG 0

// A second edge inside this window is the same coin bouncing.
#define DEBOUNCE_DEFAULT 60
#define DEBOUNCE_MAX 2000

// Time the access point stays open after power-up or a FLASH tap.
#define CONFIG_WINDOW_MS (10UL * 60UL * 1000UL)

#define AP_PREFIX "CoinPulse-"
#define AP_PASS_DEFAULT "coinpulse"
#define AP_PASS_MIN 8
#define AP_PASS_MAX 16

#define CONFIG_MAGIC 0x434F494EUL // "COIN"
#define CONFIG_SLOT 128
#define BAUD_DEFAULT 9600
#define BYTE_DEFAULT 1

// ---------------------------------------------------------------- the settings

struct Settings
{
  uint32_t magic;
  uint8_t pin;       // GPIO the pulse wire lands on
  uint8_t edge;      // 0 falling, 1 rising, 2 either
  uint16_t debounce; // ms
  uint8_t pulseByte; // byte written to the USB serial port per coin
  uint32_t baud;
  char apPass[AP_PASS_MAX + 1];
};

// The pins offered on the page. GPIO16 (D0) has no interrupt, GPIO15 (D8) must
// be low at boot, D4 carries the onboard LED and D9/D10 are the USB serial, so
// none of those are here. Keep this list in step with the <select> in PAGE_.
struct PinOption
{
  uint8_t gpio;
  const char *name;
  const char *note;
};

const PinOption PINS[] = {
  {14, "D5", "GPIO14 - free, the shop default"},
  {4,  "D2", "GPIO4 - free on every NodeMCU"},
  {5,  "D1", "GPIO5 - free on every NodeMCU"},
  {12, "D6", "GPIO12 - free"},
  {13, "D7", "GPIO13 - free"},
  {0,  "D3", "GPIO0 - also the FLASH button, so a tap counts as a coin"},
};
const uint8_t PIN_COUNT = sizeof(PINS) / sizeof(PINS[0]);

const char *EDGE_NAMES[] = {"fall", "rise", "either"};
const int EDGE_MODES[] = {FALLING, RISING, CHANGE};

Settings cfg;

// ---------------------------------------------------------------- the counter

volatile uint32_t edgePulses = 0; // coins seen by the interrupt, not yet sent
volatile uint32_t bounceSkips = 0;
volatile uint32_t lastEdgeUs = 0;
volatile uint32_t debounceUs = (uint32_t)DEBOUNCE_DEFAULT * 1000UL;

uint32_t coinsSent = 0; // coins handed to the PC since power-up

ESP8266WebServer server(80);
bool apOn = false;
uint32_t apUntil = 0;
bool buttonDown = false;
uint32_t buttonAt = 0;

// ------------------------------------------------------------------ the store

uint16_t crcOf(const uint8_t *data, size_t len)
{
  uint16_t crc = 0xFFFF;
  for (size_t i = 0; i < len; i++)
  {
    crc ^= (uint16_t)data[i] << 8;
    for (uint8_t bit = 0; bit < 8; bit++)
      crc = (crc & 0x8000) ? (uint16_t)((crc << 1) ^ 0x1021) : (uint16_t)(crc << 1);
  }
  return crc;
}

int pinIndex(uint8_t gpio)
{
  for (uint8_t i = 0; i < PIN_COUNT; i++)
    if (PINS[i].gpio == gpio) return i;
  return -1;
}

bool baudAllowed(uint32_t baud)
{
  return baud == 9600 || baud == 19200 || baud == 57600 || baud == 115200;
}

bool passUsable(const char *pass)
{
  size_t len = strlen(pass);
  return len >= AP_PASS_MIN && len <= AP_PASS_MAX;
}

bool sane()
{
  return pinIndex(cfg.pin) >= 0 && cfg.edge <= 2 && cfg.debounce <= DEBOUNCE_MAX &&
         cfg.pulseByte >= 1 && baudAllowed(cfg.baud) && passUsable(cfg.apPass);
}

void defaults()
{
  cfg.magic = CONFIG_MAGIC;
  cfg.pin = PINS[0].gpio;
  cfg.edge = 0;
  cfg.debounce = DEBOUNCE_DEFAULT;
  cfg.pulseByte = BYTE_DEFAULT;
  cfg.baud = BAUD_DEFAULT;
  strncpy(cfg.apPass, AP_PASS_DEFAULT, AP_PASS_MAX);
  cfg.apPass[AP_PASS_MAX] = 0;
}

void saveConfig()
{
  cfg.magic = CONFIG_MAGIC;
  EEPROM.put(0, cfg);
  uint16_t crc = crcOf((const uint8_t *)&cfg, sizeof(cfg));
  EEPROM.put(sizeof(cfg), crc);
  EEPROM.commit();
}

void loadConfig()
{
  EEPROM.begin(CONFIG_SLOT);
  cfg.magic = 0;
  EEPROM.get(0, cfg);
  uint16_t crc = 0;
  EEPROM.get(sizeof(cfg), crc);
  // A board straight from the bag has 0xFF in every byte; so does one whose
  // struct changed between builds. Either way it starts from the shop default.
  if (cfg.magic != CONFIG_MAGIC || crc != crcOf((const uint8_t *)&cfg, sizeof(cfg)) || !sane())
  {
    defaults();
    saveConfig();
  }
  debounceUs = (uint32_t)cfg.debounce * 1000UL;
}

// ------------------------------------------------------------------ the pulse

IRAM_ATTR void onPulseEdge()
{
  uint32_t now = micros();
  if (now - lastEdgeUs < debounceUs)
  {
    bounceSkips++;
    return;
  }
  lastEdgeUs = now;
  edgePulses++;
}

void armPin()
{
  pinMode(cfg.pin, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt((uint8_t)cfg.pin), onPulseEdge, EDGE_MODES[cfg.edge]);
  // Whatever the wire was doing while the board booted is not a coin.
  lastEdgeUs = micros();
}

/// The only thing this board ever writes to the PC: one byte per coin, so the
/// agent's Coin tab matches a single value and cannot mistake text for money.
void sendPulses()
{
  if (edgePulses == 0) return;
  noInterrupts();
  uint32_t count = edgePulses;
  edgePulses = 0;
  interrupts();
  for (uint32_t i = 0; i < count; i++) Serial.write((uint8_t)cfg.pulseByte);
  coinsSent += count;
#if COIN_DEBUG
  Serial.printf("# %lu coin(s), %lu total\r\n", (unsigned long)count, (unsigned long)coinsSent);
#endif
}

// ---------------------------------------------------------------- the radio

void openConfigWindow()
{
  if (!apOn)
  {
    char suffix[5];
    snprintf(suffix, sizeof(suffix), "%04X", (unsigned)(ESP.getChipId() & 0xFFFF));
    String ssid = String(AP_PREFIX) + suffix;
    WiFi.persistent(false);
    WiFi.mode(WIFI_AP);
    delay(50);
    WiFi.softAP(ssid.c_str(), cfg.apPass);
    apOn = true;
  }
  apUntil = millis() + CONFIG_WINDOW_MS;
}

void watchWindow()
{
  if (!apOn) return;
  if ((int32_t)(millis() - apUntil) < 0) return;
  // Off, not just idle: an access point nobody is using is a way in nobody
  // asked for. A FLASH tap or a power cycle brings it back.
  apOn = false;
  WiFi.softAPdisconnect(true);
  WiFi.mode(WIFI_OFF);
}

/// D3 doubles as the FLASH button, so it cannot be both. When the pulse wire is
/// on GPIO0 the coin itself opens nothing.
void watchButton()
{
  if (cfg.pin == 0) return;
  bool down = digitalRead(0) == LOW;
  if (down && !buttonDown) buttonAt = millis();
  if (!down && buttonDown)
  {
    uint32_t held = millis() - buttonAt;
    if (held >= 30 && held < 3000) openConfigWindow();
  }
  buttonDown = down;
}

// ------------------------------------------------------------------ the page

static const char PAGE[] PROGMEM = R"HTML(<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Coin pulse reader</title>
<style>
body{margin:0;padding:18px;background:#111829;color:#e8eefc;font:15px/1.45 Segoe UI,Roboto,sans-serif}
h1{margin:0 0 2px;font-size:19px;color:#ffb020;letter-spacing:.5px}
.sub{color:#96a3bc;font-size:12px;margin-bottom:16px}
.card{background:#1a2236;border:1px solid #26314d;border-radius:10px;padding:14px;margin-bottom:12px}
.big{font-size:46px;font-weight:700;line-height:1}
.row{display:flex;justify-content:space-between;align-items:center;padding:5px 0;border-bottom:1px solid #222c44}
.row:last-child{border:0}
.k{color:#96a3bc}
.v{font-weight:600}
.dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:7px}
label{display:block;color:#96a3bc;font-size:12px;margin:12px 0 4px}
select,input{width:100%;box-sizing:border-box;background:#111829;color:#e8eefc;border:1px solid #2c3a5a;border-radius:7px;padding:10px;font-size:15px}
button{width:100%;padding:13px;margin-top:14px;border:0;border-radius:8px;font-size:15px;font-weight:600;color:#fff;background:#24406a}
.ok{background:#ffb020;color:#1a1a1a}
.note{color:#96a3bc;font-size:12px;margin-top:12px}
.msg{margin-top:10px;font-size:13px;color:#ffb020;min-height:18px}
</style></head><body>
<h1>COIN PULSE READER</h1>
<div class="sub" id="build">connecting...</div>

<div class="card">
  <div class="big"><span id="coins">0</span> <span class="sub">coins sent</span></div>
  <div class="row" style="margin-top:12px"><span class="k">Pulse wire</span><span class="v" id="line"><span class="dot" id="dot"></span>-</span></div>
  <div class="row"><span class="k">Bounced edges ignored</span><span class="v" id="skipped">0</span></div>
  <div class="row"><span class="k">Config window</span><span class="v" id="ap">-</span></div>
</div>

<div class="card">
  <label>Pulse wire is on</label>
  <select id="pin">
    <option value="0">D5 - GPIO14 (shop default)</option>
    <option value="1">D2 - GPIO4</option>
    <option value="2">D1 - GPIO5</option>
    <option value="3">D6 - GPIO12</option>
    <option value="4">D7 - GPIO13</option>
    <option value="5">D3 - GPIO0 (also the FLASH button)</option>
  </select>

  <label>Which edge is a coin</label>
  <select id="edge">
    <option value="0">Falling - the pulse pulls the line to ground (usual)</option>
    <option value="1">Rising</option>
    <option value="2">Either edge</option>
  </select>

  <label>Ignore repeats within (ms)</label>
  <input id="debounce" type="number" min="0" max="2000" step="5">

  <label>Byte sent per coin (put the same number in the app's Coin tab)</label>
  <input id="byte" type="number" min="1" max="255">

  <label>Serial speed (must match the app's Coin tab)</label>
  <select id="baud">
    <option value="9600">9600</option>
    <option value="19200">19200</option>
    <option value="57600">57600</option>
    <option value="115200">115200</option>
  </select>

  <label>Access point password (8-16 characters, leave blank to keep)</label>
  <input id="pass" type="text" maxlength="16" autocomplete="new-password">

  <button class="ok" id="save">Save and restart the board</button>
  <button id="zero">Zero the counter</button>
  <div class="msg" id="msg"></div>
  <div class="note">Green line = wire at rest. If a coin does not turn it red, the
  wire is on the wrong pin, the optocoupler is backwards, or the acceptor is set
  to a different pulse output.</div>
</div>

<script>
var loaded = false;
function show(s) {
  document.getElementById('build').textContent = s.build + ' - ' + s.pinName + ', ' + s.edgeName;
  document.getElementById('coins').textContent = s.coins;
  document.getElementById('skipped').textContent = s.skipped;
  var up = s.level == 1;
  document.getElementById('line').innerHTML =
    '<span class="dot" style="background:' + (up ? '#41d07a' : '#ff5a5a') + '"></span>' +
    (up ? 'HIGH at rest' : 'LOW - coin or short');
  document.getElementById('ap').textContent = s.ap > 0
    ? 'open ' + Math.floor(s.ap / 60) + ' min (tap FLASH to extend)'
    : 'closed - tap FLASH to open';
  if (!loaded) {
    loaded = true;
    document.getElementById('pin').value = s.pin;
    document.getElementById('edge').value = s.edge;
    document.getElementById('debounce').value = s.debounce;
    document.getElementById('byte').value = s.byte;
    document.getElementById('baud').value = s.baud;
  }
}
function poll() {
  fetch('/api/status').then(function (r) { return r.json(); }).then(show).catch(function () {});
}
function send(url, body) {
  var msg = document.getElementById('msg');
  msg.textContent = 'saving...';
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body })
    .then(function (r) { return r.text(); })
    .then(function (t) { msg.textContent = t; setTimeout(poll, 1500); })
    .catch(function () { msg.textContent = 'board is restarting - rejoining CoinPulse shortly'; });
}
document.getElementById('save').onclick = function () {
  send('/api/save', 'pin=' + document.getElementById('pin').value +
    '&edge=' + document.getElementById('edge').value +
    '&debounce=' + document.getElementById('debounce').value +
    '&byte=' + document.getElementById('byte').value +
    '&baud=' + document.getElementById('baud').value +
    '&pass=' + encodeURIComponent(document.getElementById('pass').value));
};
document.getElementById('zero').onclick = function () { send('/api/zero', ''); };
setInterval(poll, 700);
poll();
</script>
</body></html>)HTML";

void sendStatus()
{
  char body[384];
  const PinOption &option = PINS[pinIndex(cfg.pin) >= 0 ? pinIndex(cfg.pin) : 0];
  long apLeft = apOn ? (long)((apUntil - millis()) / 1000UL) : 0;
  snprintf(body, sizeof(body),
           "{\"build\":\"%s %s\",\"pin\":%u,\"pinName\":\"%s\",\"edge\":%u,\"edgeName\":\"%s\","
           "\"debounce\":%u,\"byte\":%u,\"baud\":%lu,\"level\":%u,\"coins\":%lu,"
           "\"skipped\":%lu,\"ap\":%ld}",
           FIRMWARE_NAME, FIRMWARE_VERSION, (unsigned)pinIndex(cfg.pin),
           option.name, (unsigned)cfg.edge, EDGE_NAMES[cfg.edge],
           (unsigned)cfg.debounce, (unsigned)cfg.pulseByte, (unsigned long)cfg.baud,
           (unsigned)digitalRead(cfg.pin), (unsigned long)coinsSent,
           (unsigned long)bounceSkips, apLeft);
  server.send(200, "application/json", body);
}

void handleSave()
{
  int pin = server.arg("pin").toInt();
  int edge = server.arg("edge").toInt();
  long debounce = server.arg("debounce").toInt();
  long byteValue = server.arg("byte").toInt();
  long baud = server.arg("baud").toInt();
  String pass = server.arg("pass");

  String complaint = "";
  if (pin < 0 || pin >= (int)PIN_COUNT) complaint = "that pin is not one this board offers";
  else if (edge < 0 || edge > 2) complaint = "that edge is not one this board offers";
  else if (byteValue < 1 || byteValue > 255) complaint = "the pulse byte must be 1-255";
  else if (!baudAllowed((uint32_t)baud)) complaint = "that serial speed is not one this board offers";
  else if (pass.length() > 0 && (pass.length() < AP_PASS_MIN || pass.length() > AP_PASS_MAX))
    complaint = "the password must be 8-16 characters";

  if (complaint.length() > 0)
  {
    server.send(200, "text/plain", complaint);
    return;
  }

  cfg.pin = PINS[pin].gpio;
  cfg.edge = (uint8_t)edge;
  cfg.debounce = (uint16_t)constrain(debounce, 0, DEBOUNCE_MAX);
  cfg.pulseByte = (uint8_t)byteValue;
  cfg.baud = (uint32_t)baud;
  if (pass.length() > 0)
  {
    memset(cfg.apPass, 0, sizeof(cfg.apPass));
    strncpy(cfg.apPass, pass.c_str(), AP_PASS_MAX);
  }
  saveConfig();
  server.send(200, "text/plain", "saved - the board restarts with the new setting");
  delay(500);
  ESP.restart();
}

void handleZero()
{
  noInterrupts();
  edgePulses = 0;
  bounceSkips = 0;
  interrupts();
  coinsSent = 0;
  server.send(200, "text/plain", "counter zeroed");
}

void handleRoot()
{
  server.send_P(200, "text/html", PAGE);
}

void handleMissing()
{
  server.send(404, "text/plain", "no such page on this board");
}

// --------------------------------------------------------------------- setup

void setup()
{
  loadConfig();
  Serial.begin(cfg.baud);
  Serial.setDebugOutput(false);
  armPin();

  // GPIO0 is the FLASH button; it must stay an input even when the coin wire
  // has it, or the board cannot be re-flashed.
  pinMode(0, INPUT_PULLUP);

  server.on("/", handleRoot);
  server.on("/api/status", HTTP_GET, sendStatus);
  server.on("/api/save", HTTP_POST, handleSave);
  server.on("/api/zero", HTTP_POST, handleZero);
  server.onNotFound(handleMissing);
  server.begin();

  openConfigWindow();
}

void loop()
{
  sendPulses();
  server.handleClient();
  watchButton();
  watchWindow();
  delay(1);
}
