# Agent-beállítások a Settings menüben, adathiány-javítások, helyi Cleanup

Forrás: a desktop 0.3.1 helyi nézetének bejárása (Mac + Docker), a collector nyers snapshotja és a kód összevetése (2026-12-21).

## Globális keretek

- Web, desktop-local és desktop paired nézet ugyanazokat a komponenseket használja; a meglévő layout, színek, chartstílus marad.
- Hiányzó adat soha nem nulla: "—" vagy megnevezett ok.
- Fiók- és node-scope izoláció marad; a helyi adat helyben marad.
- Új futásidejű függőség csak külön jóváhagyással (lásd 1.3, D1 döntés).
- Minden feladat fókuszált tesztekkel, kis commitokkal; Rust-változásnál `cargo test` + `cargo clippy`, frontendnél typecheck, lint, unit tesztek, desktop renderer build.

---

## 1. rész — config.toml kulcsok a Settings menüben

### 1.1 Miért érdemes

A UI ma több helyen azt írja, hogy „állítsd be X-et a config.toml-ban” (VPN, observed edges, registry check, audit források, NUT, uptime). Ez desktop-felhasználónak rejtett fájl kézi szerkesztése. A kliens a fájlt kétmásodpercenként újraolvassa (`client/src/policy.rs`, `RELOAD_INTERVAL`), tehát a Settingsből írt változás újraindítás nélkül életbe lép. Ez jó alap egy UI-hoz.

Két dologra figyelni kell:

1. **Két külön state dir, két config.toml.** A helyi collector (`desktop-local`) a `~/Library/Application Support/NodeStats/` mappát használja. A bejelentkezett, párosított collector (`desktop/src/collector.cjs`) fiókonként külön mappát: `userData/collector/<sha256(server,user)>/`. A beállításnak mindkettőre érvényesnek kell lennie, különben a helyi és a fióknézet eltérő adatot mutat.
2. **Az érvénytelen fájl az egész policyt invaliddá teszi** (`deny_unknown_fields`, `reject_reserved`). A UI tehát soha nem írhat olyat, amit a kliens nem fogad el. A sémát a Rust oldal birtokolja, nem duplikáljuk JS-ben.

### 1.2 Mi kerüljön a UI-ba és mi nem

| Csoport         | Kulcs(ok)                                                                                                               | UI-ba?                                                | Megjegyzés                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Hálózat         | `allow_network_inventory`                                                                                               | igen                                                  | Listening ports                                                                                                   |
| Hálózat         | `allow_vpn_inventory`, `[vpn] wireguard / tailscale / tailscale_ping / tailscale_ping_interval_secs`                    | igen                                                  | VPN and mesh panel                                                                                                |
| Hálózat         | `allow_traffic_summary`                                                                                                 | igen                                                  | Service Map observed edges; macOS-en a konténerek attribúciója `unsupported`, ezt a kapcsoló mellett jelezni kell |
| Audit           | `allow_audit_events`                                                                                                    | igen                                                  |                                                                                                                   |
| Audit           | `[audit] include_sources`                                                                                               | igen, adatvédelmi figyelmeztetéssel                   | Felhasználónevek és IP-címek elhagyják a gépet                                                                    |
| Uptime          | `[[uptime.check]]` (name, kind, target, interval_s, timeout_s, expect_status, allow_private, failure_threshold)         | igen, listaszerkesztő                                 | Max. 32 check, a kliens clamp-értékeit mutatni                                                                    |
| Image freshness | `[registry_check] enabled, interval_secs`                                                                               | igen                                                  | Kimenő kérés registry felé; ezt jelezni                                                                           |
| Tápellátás      | `[nut] host, port, ups`                                                                                                 | igen                                                  | UPS                                                                                                               |
| Tárhely         | `enable_smart`                                                                                                          | igen                                                  |                                                                                                                   |
| Mintavétel      | `medium_interval_secs`, `slow_interval_secs`                                                                            | igen, haladó                                          | Kliens-oldali min/max határokkal                                                                                  |
| Vezérlés (írás) | `allow_cleanup`, `allow_benchmark`, `allow_docker_control`, `allow_k8s_control`, `allow_process_kill`, `allow_log_read` | igen, külön „Vezérlés” blokkban, natív megerősítéssel | Írási képességek                                                                                                  |
| Vezérlés        | `allow_task_management`, `allow_workload_management`                                                                    | már van UI (CLI flagként)                             | Egységesíteni kell (lásd 1.5)                                                                                     |
| Vezérlés        | `control_enabled`, `read_only`                                                                                          | igen, haladó                                          | `read_only` minden írást visszavon                                                                                |
| Tiltott         | `allow_remote_exec`                                                                                                     | **nem**                                               | Reserved, a kliens elutasítja                                                                                     |
| Tiltott         | `allow_updater`                                                                                                         | **nem**                                               | A desktopnak saját updatere van                                                                                   |

### 1.3 Architektúra

**Döntés D1 — hova írjon a UI.** Javaslat: **külön, az app által birtokolt overlay fájl**, `desktop-settings.toml`, ugyanazzal a sémával. A kézzel szerkesztett `config.toml` érintetlen marad.

- Előny: nem kell comment-megőrző TOML szerkesztő (`toml_edit` új függőség lenne), a felhasználó kézi beállításai nem sérülnek, és az app mindig teljes fájlt ír atomikusan (temp + rename, 0600).
- Precedencia: `desktop-settings.toml` < `config.toml` < env < flag. Ami a `config.toml`-ban kézzel szerepel, az nyer, a UI pedig zárolva mutatja: „config.toml-ban rögzítve, ott szerkeszthető”.
- Alternatíva: közvetlenül a `config.toml` szerkesztése `toml_edit`-tel. Egy fájl, de új függőség, és ütközhet kézi szerkesztéssel. Nem javaslom.

**Rust (kliens):**

1. `config.rs`: az overlay betöltése a `config.toml` előtti rétegként, ugyanazzal a `FileConfig` sémával és `MAX_CONFIG_BYTES` korláttal. Érvénytelen overlay esetén csak az overlay esik ki, naplózott okkal; a `config.toml` policyja nem válik invaliddá.
2. Új alparancs: `nodestats config show --state-dir <dir> --json`. Visszaadja rétegenként a kulcsokat (overlay / file / env / flag), az effektív értéket, a forrását és az esetleges érvénytelenségi okot. Ez a UI egyetlen igazságforrása.
3. Új alparancs: `nodestats config apply --state-dir <dir>`. Stdin-en JSON patchet kap, a `FileConfig`-gal validál (beleértve a `reject_reserved` szabályt és a clampelést), és csak siker esetén írja az overlayt atomikusan. Hibánál mezőszintű okot ad vissza.
4. Ellenőrizni minden kulcsnál, hogy tényleg hot-reloadol-e. A Service Map szövege szerint az `allow_traffic_summary` után újraindítás kell. Ha egy kulcs nem reloadol, vagy javítani kell, vagy a `config show` jelölje `restartRequired: true`-val, és a desktop indítsa újra a collectort.

**Electron main (`desktop/src`):**

1. Új modul: `agent-settings.cjs`, `read()` és `apply(patch)` függvénnyel. A csomagolt collector binárist hívja `config show/apply` módban, **mindkét state dirre**: a helyire és az aktuális fiók párosított collectorának mappájára, ha létezik. Eltérés esetén a helyi az irányadó, és a párosítottat szinkronizálja.
2. IPC: `desktop:agent-settings-read` és `desktop:agent-settings-apply`, a meglévő `authorize(event)` mintával. Írási képesség bekapcsolásakor a main process **natív `dialog.showMessageBox` megerősítést** kér, így egy kompromittált renderer nem tud csendben jogot emelni.
3. Bejelentkezéskor és fiókváltáskor az overlay átmásolódik az új párosított state dirbe.
4. `preload.cjs`: `agentSettings.read()`, `agentSettings.apply()`.

**Frontend:**

1. `frontend/src/components/desktop/AgentSettings.tsx` új szekció a `DesktopSettings.tsx` „This machine” blokkja alatt, csoportokkal: Hálózat és VPN, Audit, Uptime-checkek, Image freshness, UPS, Tárhely, Mintavétel (haladó), Vezérlés (haladó).
2. Minden kapcsoló az effektív értéket és a forrást mutatja. Zárolt állapot, ha a `config.toml`, az env vagy egy flag rögzíti.
3. Mentés után a panel addig mutat „alkalmazás folyamatban” állapotot, amíg a következő `capabilities` szekció `policyRevision` mezője nem változik. Így a felhasználó látja, hogy az agent tényleg átvette.
4. A panelek mostani „Set X = true in config.toml” szövegei mellé (VPN, Service Map, Image freshness, Audit, UPS, Uptime) desktopon **„Bekapcsolás a Beállításokban”** gomb kerül, ami deep linkkel a megfelelő csoportra ugrik. Weben (távoli node) marad a mostani szöveg.
5. Validációs hibák mezőszinten, a Rust válaszából.

### 1.4 Uptime-check szerkesztő

Táblázat: név, típus (HTTP/TCP), cél, intervallum, timeout, várt státusz, privát hálózat, hibaküszöb. Hozzáadás, szerkesztés, törlés; a `config apply` válaszában szereplő `rejected` okokat soronként mutatja. A kliens oldali korlátokat (max. 32 check, clamp-tartományok) a `config show` adja vissza, nem kódoljuk be a frontendbe.

### 1.5 A meglévő task/workload management kapcsolók egységesítése

Ma ezek CLI flagként mennek a párosított collectornak (`--allow-task-management`, `--allow-workload-management`), a helyinek IPC-n. A flag a legerősebb réteg, ezért az overlay ezt nem tudja felülírni. Javaslat: a meglévő checkboxok maradnak, de a `config show` ezeket is forrással mutassa, hogy ne legyen két, egymásnak ellentmondó igazság. Teljes átköltöztetés az overlayre csak külön döntéssel (D2), mert az a távoli fiók jogosultsági modelljét érinti.

### 1.6 Tesztek

- Rust: overlay-precedencia, érvénytelen overlay izolálása, reserved kulcs elutasítása, clamp, atomikus írás, `config show` JSON golden.
- Electron: IPC authorize, mindkét state dir írása, natív megerősítés írási képességnél (mock dialog), fiókváltás.
- Frontend: zárolt állapot, policyRevision-alapú „alkalmazva” állapot, deep link a panel-notice-okból.

---

## 2. rész — Adathiány-hibák javítása

Prioritás: P1 = rossz vagy félrevezető adat, P2 = hiányzó, de gyűjtött adat, P3 = kozmetika vagy új gyűjtés.

### A. Frontend-hibák

**A1 (P1) — Workload deep detail: Docker runtime és compose projekt szinten „Containers 0”.**

- Ok: `frontend/src/components/monitor/workload-hierarchy.ts`, `summary()`: `reported ?? {…members}`. Ha az agent riportolja a projekt- vagy runtime-sort, a visszaadott objektumban nincs `members`, így a `containersOf()` (`workload-deep/deep-model.ts`) csak a projekt nevére egyeztet.
- Fix: `reported ? { ...reported, members } : {…}`. Ugyanez a Kubernetes namespace és cluster ágon is.
- Teszt: runtime, projekt és service szinten a konténerek száma egyezik a riporttal.

**A2 (P1) — „Kubernetes is not running” banner Docker-oldalakon.**

- Ok: `workload-deep/engine-notes.ts` `engineNotes()` minden motorra ad megjegyzést.
- Fix: workload-nézetben csak a kiválasztott workload `kind`-jának motorjára; host-szintű nézetben maradhat mind.

**A3 (P1) — Top Resource Consumers: elcsúszott feliratok.**

- Ok: `WorkloadCharts.tsx:810`. Legfeljebb 12 sor kerül egy fix 240 px magas chartba, a Recharts YAxis automatikusan elhagy minden második feliratot. A 0 értékű sorok nem esnek ki (csak `null` szűrés), az X tengely `toFixed(0)`.
- Fix:
    - `YAxis interval={0}`;
    - magasság a sorok számából (pl. `rows * 24 + 40`);
    - a 0 értékű sorok kiszűrése, üres állapot, ha nincs fogyasztó;
    - az X tengely pontossága a domainhez igazodjon (lásd A5).

**A4 (P1) — Levágott Y-tengely feliratok (pl. Storage: „4 MiB/s” = 362.4 MiB/s).**

- Ok: `Timeline.tsx:431` fix `width={56}`.
- Fix: a szélesség a formázott tickek leghosszabbjából számolódjon (monospace karakterszélesség × hossz + margó), alsó és felső korláttal. Ugyanez az összes `YAxis`-ra, ahol fix szélesség van (`WorkloadCharts`, Investigate).

**A5 (P2) — „0 cores”, „0%” kis értékeknél.**

- Ok: `components/monitor/data.ts:127` `maximumFractionDigits: 1`.
- Fix: 1 alatti abszolút értékre `maximumSignificantDigits: 2` (pl. 0.0061 cores, 0.016%). A tengelytickekhez külön formázó, amely a tick-lépésközből számolja a tizedesjegyeket, így nem lesz „0 cores / 0 cores / 0 cores”.

**A6 (P2) — Service Map: „network · \_” és rossz kezdeti nézet.**

- Ok 1: a kliens `NO_NAMESPACE = "_"` sentinelt küld (`client/src/engine_access.rs:26`). A `map-model.ts:150` és a `ServiceMapDrawer.tsx:88` ezt szó szerint kiírja.
- Fix 1: a `map-sections.ts` parse-olásnál a `"_"` legyen `undefined`. Ekkor a felirat a motor nevét mutatja („network · docker”), a drawer pedig „—”-t.
- Ok 2: `ServiceMapGraph.tsx:203` `initialViewport(content, VIEW, …)` egy konstans `VIEW` méretből indul, nem a tényleges konténerméretből. 123 csomópontnál az olvasható méretű „focus” nézet a jobb alsó részre esik.
- Fix 2: mért konténerméret (ResizeObserver, a `use-element-width.ts` mintájára), és a kezdőpont az első oszlop teteje legyen.

**A7 (P1) — Memory breakdown: „Containers: not reported… workload management capability”, miközben a policy engedi.**

- Ok: a kliens csak Linuxon (cgroup) ad konténer-memóriát (`client/src/host/memory_breakdown/drilldown.rs:296`). A frontend (`memory-model.ts:247`) minden hiányt a policyra fog.
- Fix (Rust + shared + frontend): a payload kapjon `containersStatus: "ok" | "denied" | "unsupported"` mezőt (`processesStatus` ugyanígy). A frontend okonként fogalmaz: macOS/Windows esetén „A konténerek a Docker VM-ben futnak, a host memóriájában nem bonthatók konténerre”. Régi agent esetén (nincs mező) a platformból következtet.

**A8 (P2) — Uptime and TLS: „Never reported”.**

- Ok: a kliens csak akkor küldi az `uptimeChecks` szekciót, ha van check (`client/src/uptime_checks.rs:219`), így a frontend „No checks configured” ága elérhetetlen.
- Fix: a kliens üres `checks: []`-szel is küldje (ok státusszal). A frontend „No checks configured” üzenete desktopon a Beállítások uptime szerkesztőjére linkeljen (1.4).

**A9 (P2) — GPU details: „Shared (system memory): 1.1 GiB of —”, plusz a folyamatlistáról szóló mondat lista nélkül.**

- Ok: Apple Siliconon `shared_total_bytes: None` (`hardware/gpu_details/macos_registry.rs:84`). A frontend nem kezeli a hiányzó összeget. A `partial()` fixen `true` (`hardware/gpu_details.rs:100`), és macOS-en nincs folyamatforrás.
- Fix:
    - Frontend: összeg nélkül „1.1 GiB használatban (egységes memória)”, sáv nélkül vagy a fizikai memóriához viszonyítva, jelölve.
    - Rust: a `partial` csak akkor legyen `true`, ha a folyamatlista tényleg korlátos. A payload kapjon `processSource: "unsupported"` mezőt, és ilyenkor a frontend ne írja ki a folyamatlistás mondatot.

**A10 (P2) — Leállt konténerek: chartokban 0 B / 0.00%, a konténer oldalán „—” és „Unavailable”.**

- Fix:
    - A children chartokban a nem futó workloadok sorozata `null` (rés) legyen, a legendában „leállítva” jelöléssel, a végén rendezve.
    - A konténer státuszbadge a `workloadDeep` állapotából jöjjön („Exited (1)”, „Exited”, „Created”), ne „Unavailable”.

**A11 (P3) — Listening ports: „Partial list”, miközben „Owner not visible 0”.**

- Fix: a szöveg mondja ki, hogy a nem vizsgálható (pl. root) folyamatok socketjei _kimaradnak_ a listából, nem tulajdonos nélkül jelennek meg. Ha a kliens tudja, adja meg a nem vizsgálható folyamatok számát (`uninspectable: n`).

**A12 (P3) — Két eltérő „Memory used” érték (31.9 GiB vs. 18.9 GiB).**

- Fix: a sensor-lista címkéje vagy tooltipje nevezze meg a definíciót („App + wired + compressed”, az Activity Monitor „Memory Used” értéke), a breakdown „Used” tile-ja pedig „App + wired”. Ellenőrizni, hogy a sysinfo `used_memory` macOS-en pontosan mit ad, és ha nem egyezik egyik definícióval sem, a breakdown alapján számolni.

### B. Collector-oldali hiányok (Rust)

**B1 (P1) — Magonkénti órajel fixen 4,608 MHz macOS-en.**

- Ok: a sysinfo `cpu.frequency()` Apple Siliconon a névleges értéket adja (`client/src/metrics.rs:224`).
- Fix: macOS-en ne küldjük a `cpu.frequency.*` metrikát, amíg nincs valós forrás. Kutatási feladat: IOReport „CPU Stats / CPU Core Performance States” DVFS-rezidenciából számolt effektív frekvencia root nélkül. Ha működik M5-ön, akkor ezt implementálni.

**B2 (P2) — Apple Silicon CPU/DRAM/ANE energia „Permission missing”.**

- Kutatás: az IOReport „Energy Model” csatornák root nélkül olvashatók-e M5-ön (más eszközök M1–M4-en root nélkül olvassák). Ha igen, a mostani „counter does not advance” logika felülvizsgálata. Ha nem, a UI szövege maradhat, de adjon konkrét útmutatót (pl. emelt jogú helper indítása).

**B3 (P2) — Docker: nincs konténerenkénti hálózati forgalom.**

- Fix: a Docker stats API `networks` mezőiből `workload.docker.<id>.network.rx` és `.tx` (B/s), két minta különbségéből, reset-kezeléssel. Projekt- és runtime-összesítés. Frontend: Network kártya és chart a konténer- és projektoldalon, valamint a Workloads children chartokban.

**B4 (P3) — Konténer „Storage 0 B”: csak az írható réteget méri.**

- Fix: a felirat mondja ki („Írható réteg”). Opcionálisan slow tierben a csatolt volume-ok mérete projektenként, a `cleanupInventory` volume-adataiból (ott már van `estimatedBytes`), külön sorban.

**B5 (P3) — File descriptors macOS-en „unsupported”.**

- Fix: macOS implementáció `proc_pidinfo(PROC_PIDLISTFDS)` alapon, a Linuxos scan budgettel. A rendszerszintű limit a `kern.maxfiles` és `kern.num_files` sysctl-ből.

**B6 (P3) — Ventilátor-adat hiányzik.**

- Kutatás: SMC kulcsok (`F0Ac`, `F0Mx` stb.) root nélkül olvashatók-e Apple Siliconon. Ha igen, `fan.<n>.rpm` metrika; ha nem, a Thermals csoport jelezze, hogy nincs ventilátoradat.

**B7 (P3) — Külső meghajtó (/Volumes/Games): se latencia, se SMART.**

- Kutatás: ellenőrizni, hogy az IOKit blokkstatisztika USB/Thunderbolt hídon elérhető-e, és mit ad a `smartctl -d sat` a hídon. Ha nincs, a Storage tab az adott kötetnél írja ki, miért nincs latencia vagy SMART.

### C. Szándékos viselkedés, átgondolandó

- **C1 — Ping rejtve helyi nézetben** (`Dashboard.tsx:458`). Bejelentkezett állapotban a szerver felé mért ping hasznos lenne helyben is; javaslat: megjeleníteni, ha van párosított fiók.
- **C2 — Rejtett ablakban „Waiting for the first sample”.** Szándékos (`desktop:workspace-visible`), de a háttérbe tett ablak a tray-ből előhozva másodpercekig üres. Javaslat: megjelenítéskor azonnal a history utolsó mintáját mutatni.

---

## 3. rész — Helyi Cleanup

### 3.1 Miért nem működik most

1. A Cleanup panel `requiresServer: true` (`frontend/src/components/monitor/cleanup/cleanup-panel.ts`). Helyi nézetben a `SectionPanels.tsx:90` kapuja azonnal „Not available, requires a connected server” állapotot mutat. Ez akkor is így van, ha az adat megvan: a helyi snapshot `cleanupInventory` szekciója most is tele van törölhető image-ekkel, volume-okkal és build cache-sel, több GB-tal.
2. A teljes folyamat szerveroldali (`docs/spec/cleanup.md`): a backend tárolja az inventoryt, a dry run, a jóváhagyás és a job a szerveren jön létre, és a vezérlőcsatornán megy az agenthez. A wizard is `apiFetch('/monitor/...')`-et hív (`cleanup-client.ts`).
3. A helyi collector (`desktop-local`) stdin parancscsatornáján nincs cleanup parancs; a `LocalCommand` csak `Processes`, `ForceQuit`, `WorkloadAction` és `SetInterval` változatot ismer (`client/src/main.rs:1157`).
4. Bejelentkezve a panel a párosított szerver-node-ot olvasná (`paired-host.ts`). Ez most az app kijelentkezett állapota miatt sem jelenik meg.

A képesség maga engedélyezve van: `allow_cleanup = true`, és a `dockerControl` is igaz. Tehát nem policy-, hanem architektúraprobléma.

### 3.2 Terv

**Rust:**

1. Új `LocalCommand::Cleanup { id, dry_run, items }`. A meglévő `control/executors/cleanup.rs` `Cleanup` executort és a `DockerCleaner`-t hívja, ugyanazzal a gate-tel (a `cleanup` és `dockerControl` képesség, `read_only`), és ugyanazzal a tételenkénti újravalidálással (még létezik, ugyanaz az objektum, nincs használatban).
2. Hosszú futásnál a `WorkloadAction` mintájára háttérszálon fusson, egyszerre legfeljebb egy job. A válasz a meglévő `CleanupReport` típus.
3. Tesztek: dry run nem módosít; elmozdult kiválasztás elutasítva; read_only elutasítva; tételenkénti eredmény.

**Electron:**

1. `local-collector.cjs`: `cleanup(dryRun, items)` a `request('cleanup', …)` mintával, 5 perces timeouttal (`CLEANUP_EXECUTION_TIMEOUT_MS`).
2. IPC: `desktop:local-cleanup-dry-run` és `desktop:local-cleanup-execute`. A main process tárolja a legutóbbi sikeres dry run kiválasztását és idejét (15 perces jóváhagyási ablak). Végrehajtás csak ennek egyezése esetén, natív megerősítő dialógussal, amely felsorolja a törlendő tételeket és a becsült méretet.

**Frontend:**

1. `cleanup-client.ts` mögé transport-absztrakció: szerver (mostani) és helyi (IPC). A wizard (`CleanupWizard.tsx`) változatlan folyamatot lát: kiválasztás → dry run → jóváhagyás → tételenkénti eredmény.
2. `cleanupPanel`: a `requiresServer` helyett `transport: 'server' | 'local'`. Helyi nézetben, ha van helyi transport, a helyi adatot és végrehajtást használja. Bejelentkezve a helyi gépre is a helyi transport legyen az alapértelmezett, mert közvetlenebb és nem függ a szervertől.
3. A jobelőzmény helyben a meglévő local history SQLite-ban, korlátozva (`CLEANUP_JOBS_PER_NODE = 50`).

**A Benchmark** ugyanígy helyivé tehető (`LocalCommand::Benchmark`), külön feladatként, ugyanezzel a mintával.

---

## Döntések (jóváhagyva 2026-12-21: mind a javasolt változat)

- **D1:** overlay fájl (`desktop-settings.toml`, javasolt) vagy a `config.toml` közvetlen szerkesztése `toml_edit`-tel (új függőség).
- **D2:** a task/workload management kapcsolók maradjanak CLI flagek (javasolt), vagy költözzenek az overlayre.
- **D3:** a helyi Cleanup legyen-e alapértelmezett bejelentkezett állapotban is a helyi gépre (javasolt: igen).
- **D4:** a B1/B2/B6 kutatási feladatokra mehet-e idő; az eredménytől függően külön implementációs feladat lesz belőlük.

## Javasolt sorrend

1. A1, A2, A3, A4, A5, A7 frontend-rész (gyors, nagy hatású javítások).
2.  3. rész: helyi Cleanup.
3.  1. rész: Settings, a Rust `config show/apply` alparancsokkal kezdve.
4. A6, A8, A9, A10, A11, A12.
5. B1–B7 (kutatással kezdve), C1–C2.

## Ellenőrzés

Minden lépés után: érintett unit tesztek, typecheck, lint, desktop renderer build, Rust esetén `cargo test` és `cargo clippy`. A végén a desktop app helyi és bejelentkezett módban, izolált fixture-rel (nem éles fiókkal): a bejárásban talált összes pontot újra ellenőrizni, a nyers snapshottal összevetve.
