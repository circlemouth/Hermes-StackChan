
## Build

### Fetch Dependencies

```bash
python3 ./fetch_repos.py
```

### Tool Chains

[ESP-IDF v5.5.4](https://docs.espressif.com/projects/esp-idf/en/v5.5.4/esp32s3/index.html)

### Build

```bash
idf.py build
```

### Host-side tests

The motion coordinate helpers can be tested without ESP-IDF hardware:

```bash
cmake -S tests -B build-host-tests
cmake --build build-host-tests
ctest --test-dir build-host-tests --output-on-failure
```

### Selected upstream changes

BLE Wi-Fi setup keeps the existing app protocol. Missing or oversized credentials fail without being saved; an empty password is accepted for open networks. Configuration writes log their byte count, not their contents. On networks with multiple APs sharing an SSID, setup scans all channels and prefers the strongest signal. These changes adapt M5Stack/StackChan commits `d2e9548`, `febcfdb`, `94856a7`, and `0808a47` to ESP-IDF 5.5.4.

The two embedded notification and shutter sounds use the mono Opus assets from `0808a47` (8,847 fewer embedded bytes). No audio driver or board initialization changes are required.

The ILI9342E initialization from `8743e2b` is only selected on matching boards. See the [CoreS3 LCD/SD checks](../docs/hermes-refactor/09-cores3-shared-spi-safety.md#verification) before deploying to a new lot. Power-on still opens the Launcher by default; select HERMES to enter the runtime.

Pitch stall protection is adapted from `893ee38`. It relies on valid servo feedback; a write-only servo cannot detect an obstruction. Before deployment, check that ordinary nods do not trigger a stop, that retreat from a detected limit remains possible, and that loss of readback does not write new calibration values. Host tests do not substitute for these hardware checks.

### Flash

```bash
idf.py flash
```
