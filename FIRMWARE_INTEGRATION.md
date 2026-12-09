# VoltGuard firmware integration (API v1)

The device only ever talks to `https://<API_HOST>/api/device/v1`. Make `API_HOST` a build-time or
NVS setting so dev and production use the same firmware. The full contract is `openapi.json`.

## 1. Stored on the device (NVS)

| Key | Notes |
|---|---|
| `api_base` | e.g. `https://device-api.voltguard.example/api/device/v1` |
| `serial` | factory-written |
| `device_key` | from `/provision`; encrypt NVS (flash encryption) |
| `seq` | monotonic reading counter, persisted **before** a reading is stored; never reset |
| `loc_list`, `loc_etag`, `loc_ver` | cached location list |
| `cur_loc` | location chosen with the encoder; persists until changed |

## 2. First boot: provisioning

1. Admin adds the device in the dashboard and clicks **Issue claim code** (12 characters, `XXXX-XXXX-XXXX`).
2. Operator enters it with the encoder (or over USB serial during setup).
3. `GET /time` → set RTC.
4. `POST /provision` `{ serial, claimCode, firmwareVersion, hardwareVersion }` → `201 { deviceKey, config }`.
   Save `deviceKey` immediately. It is never shown again.
5. Errors: `invalid_claim` (wrong code/serial), `claim_code_expired`, `claim_locked` → show on OLED, ask for a new code.

## 3. Every request

```
X-Device-Serial: VG24-00017
Authorization: Bearer vgk_xxxxxxxxxxxx_yyyyyyyy...
Content-Type: application/json
```

| Status / code | Device action |
|---|---|
| 200 / 201 / 304 | success |
| 400 `invalid_request` | firmware bug; log, don't retry unchanged |
| 401 `unauthorized` | key revoked or wrong → show "Re-provision needed" and wait for a new claim code |
| 403 `device_disabled` | stop syncing, show "Disabled by admin", retry hourly |
| 409 `device_record_missing` | keep readings, retry later |
| 413 | halve the batch size |
| 429 | wait `Retry-After` seconds |
| 5xx / network | exponential backoff with jitter (5 s → 30 min) |

## 4. Locations

- `GET /locations` with `If-None-Match: <loc_etag>`. `304` → keep cache. `200` → replace `loc_list`, `loc_etag`, `loc_ver = version`.
- Show `selectable:true` entries on the OLED; use `parentCode` to build the menu (Division → Line → Pole). `selectable:false` entries are headings only.
- Refresh on boot, when `/sync` returns `locationsUpdated:true`, and at most hourly otherwise.
- Works offline: readings carry the code chosen from the cached list plus `locListVer`. If the code was removed later, the reading is still stored and appears in the dashboard's *Unmatched Location* list.

## 5. Recording and syncing

Each reading:

```json
{ "seq": 101, "timestamp": "2026-12-08T09:14:03Z", "baseline": 12, "raw": 281, "adjusted": 269,
  "peak": 291, "mode": "Standard", "samples": 32, "unstable": false, "timeUncertain": false,
  "locCode": "L1-001", "locListVer": 12, "extra": { "tempC": 31.5 } }
```

- `timeUncertain: true` if the RTC was not synced since boot.
- New sensor fields: put them in `extra` (or as new top-level fields — both are kept). No server change needed.

`POST /sync` (every `config.syncIntervalSec`, or when the operator presses Sync), up to 100 records:

```json
{ "device": { "firmwareVersion": "1.4.3", "hardwareVersion": "B", "battery": 81, "storage": 12,
              "deviceStatus": "ok", "timestamp": "2026-12-08T11:59:58Z",
              "clock": { "synced": true, "source": "ntp" }, "locListVer": 12, "pendingRecords": 240 },
  "records": [ ... ] }
```

Response handling:

- delete every seq in `ack` from local storage (includes `duplicates`);
- `rejected` → log; delete or quarantine (never resend unchanged);
- `flagged` → informational (stored, location unmatched);
- `locationsUpdated` → `GET /locations`;
- `keyRotationRequired` → `POST /key/rotate`;
- repeat until the queue is empty.

**Idempotency:** `(serial, seq)` identifies a reading. If the response is lost, just resend: already-stored
readings come back in `ack`/`duplicates`, never twice in the database. Reusing a seq for a different
reading returns `seq_conflict`, which is why `seq` must be persisted and never reset.

## 6. Logs

`POST /logs` `{ "entries": [ { "event": "reboot", "level": "info", "message": "watchdog", "data": { "resetReason": 4 } } ] }`
Events to send: `reboot`, `sensor_fault`, `sync_failed`, `low_battery`, `storage_full`, `hardware_error`.
`error`/`fatal` entries raise a device-health alert in the dashboard.

## 7. Firmware updates

1. `GET /firmware?current=1.4.2` on boot and daily.
2. If `updateAvailable` (and battery > 40%): download `download.url` over HTTPS (TLS certificate validated) into the OTA partition.
3. Verify SHA-256 == `download.sha256`.
4. Verify `download.signature` (Ed25519, base64, over the 32-byte SHA-256 digest) using the public key embedded in the running firmware, chosen by `keyId`. Reject on any failure.
5. Set boot partition, reboot, report the new `firmwareVersion` in the next `/sync`. Use the ESP-IDF rollback feature so a bad image reverts.
`required: true` means the admin or a minimum-version rule demands the update.

## 8. Key rotation

`POST /key/rotate` `{}` → `{ deviceKey }`. Save it to NVS **before** using it. The previous key works for
24 h, so a lost response can be retried with the old key once; after that, only the new key works.
