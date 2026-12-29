# VELUX ACTIVE — Homey app that can open roof windows

Unofficial community app for **VELUX ACTIVE with NETATMO (KIX 300)** gateways.
It can **open, close, stop and position (0–100 %)** roof windows, blinds and
shutters from Homey — including opening roof windows, which requires signed
commands — and reads the indoor climate sensor (temperature, humidity, CO2,
illuminance, air quality index and battery).

## Why does opening need pairing?

VELUX requires a cryptographic signature (`hash_target_position` +
`sign_key_id`, HMAC-SHA512) for commands that open a roof window
(position > 0). Closing, blinds and shutters need no signature.

This app retrieves the signing keys by **pairing directly with the gateway on
your local network** (the Netcom protocol on TCP port 25050, X25519 +
ChaCha20-Poly1305), the same method as the open-source Home Assistant
integration [Niek/ha-velux-active](https://github.com/Niek/ha-velux-active)
(MIT), from which the protocol code here is ported. See `LICENSE` and
`NOTICE`.

## Safety — read first

- An open roof window can let in **rain** and is a **security risk** when the
  house is empty. Test while you are at home.
- Signed opening commands use the VELUX rain override (`force`), because the
  gateway's reported rain state can be stale. The window's physical rain
  sensor still limits opening in rain, but **do not rely on it alone** — add
  weather/rain conditions to your Flows before automating opening.
- Your VELUX password, OAuth tokens and signing keys are stored in the app
  settings on your Homey (normal for Homey apps) and are never logged.

## Setup

1. Install the app and open **Apps → VELUX ACTIVE → Configure**.
2. Log in with your VELUX ACTIVE account e-mail and password.
3. To open roof windows: stand next to the gateway, press **Pair gateway**,
   briefly press the gateway button when its LED blinks **green**, and wait
   for the slow **white** pulse. Homey and the gateway must be on the same
   local network; if auto-discovery fails, enter the gateway's IP address.
   With several gateways/homes, pair each gateway separately.
4. Add devices via **Devices → + → VELUX ACTIVE** and choose roof window,
   blind/shutter or indoor climate sensor. Blinds, shutters and the climate
   sensor work without gateway pairing.

Positions update by polling (about once a minute, faster right after a
command), so the position shown in Homey can lag briefly.

## Support and limitations

- Roof windows verified on Homey Pro (2026) with a KIX 300 gateway. The
  indoor climate sensor driver is included and being verified on the same
  setup. Blinds/shutters, the KIG 300 (VELUX App Control) gateway and
  multi-gateway accounts follow the same protocol as the reference
  integration but are not yet verified on real hardware — reports welcome.
- The app uses the unofficial VELUX cloud API (the same one the official app
  uses). VELUX can change it, and rate limits are shared with other
  integrations on the same account; the app backs off when rate-limited.
- Unofficial community app, not affiliated with or endorsed by VELUX,
  Netatmo or Athom. VELUX and VELUX ACTIVE are trademarks of their owners.

## Development

- `npm test` — unit tests (signing vectors, pairing protocol against a fake
  gateway, cloud client with mocked fetch, signing-key migration).
- `npx homey app validate --level publish` — App Store validation.

---

# VELUX ACTIVE — Homey-app, der kan åbne ovenlysvinduer (dansk)

Uofficiel community-app til **VELUX ACTIVE with NETATMO (KIX 300)**. Den kan
**åbne, lukke, stoppe og indstille position (0–100 %)** på ovenlysvinduer,
gardiner og skodder fra Homey — også åbning af ovenlysvinduer, som kræver
signerede kommandoer — og aflæser den indendørs klimasensor (temperatur,
luftfugtighed, CO2, lysstyrke, luftkvalitetsindeks og batteri).

VELUX kræver en kryptografisk signatur for at åbne et vindue. Appen henter
signeringsnøglerne ved at parre direkte med gatewayen på dit lokale netværk,
samme metode som den åbne Home Assistant-integration
[Niek/ha-velux-active](https://github.com/Niek/ha-velux-active) (MIT), som
protokolkoden er porteret fra. Se `LICENSE` og `NOTICE`.

**Sikkerhed:** Et åbent ovenlysvindue kan give regn ind og er en
sikkerhedsrisiko, hvis huset er tomt. Test, mens du er hjemme, og lav flows
med regnbetingelser, før du automatiserer åbning. Din VELUX-adgangskode,
tokens og signeringsnøgler gemmes i appens indstillinger på din Homey og
logges aldrig.

**Opsætning:** Installer appen, åbn **Apps → VELUX ACTIVE → Konfigurer**, log
ind med din VELUX-konto, og par gatewayen (stå ved boksen, tryk på
**Par gateway**, tryk kort på gateway-knappen ved grønt LED-blink, vent på
langsom hvid puls). Tilføj derefter enheder under **Enheder → + →
VELUX ACTIVE**. Gardiner og skodder virker uden gateway-parring. Har du flere
gateways, parres de én ad gangen.

Ovenlysvinduer er verificeret på Homey Pro (2026) med KIX 300.
Klimasensor-driveren er med og verificeres på samme setup. Gardiner/skodder,
KIG 300 og konti med flere gateways følger samme protokol som
referenceintegrationen, men er endnu ikke verificeret på rigtig hardware.
Appen bruger VELUX' uofficielle cloud-API, som VELUX kan ændre. Uofficiel
community-app, ikke tilknyttet VELUX, Netatmo eller Athom.
